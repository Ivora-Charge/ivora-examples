begin;

-- SQD-236: a site host must not see a charger's history from before the charger joined
-- their site. Ivora can move a station to another location of the same tenant, and until
-- now a host user's start for a charger was only the site's cpo_host_sites.assigned_at:
-- a charger moved from host A's site to host B's site showed host B the sessions and
-- commands it had at host A's.
--
-- Additive: one new table, one new function, and the two *_at report functions replaced
-- with the same signature. No existing table or row changes.
--
-- 1. cpo_station_sites records, per operator and charger, the site the kit last saw the
--    charger at and when it first saw it there. The server writes it through
--    cpo_observe_station_sites whenever it reads the station list for a staff page, and
--    uses "the later of first_seen_at and the site's assigned_at" as a host user's
--    start. No row, or a row for another site, means no history (fail closed): after
--    this migration each charger's host history starts when the kit first sees it.
-- 2. A NULL start no longer means "no limit" in cpo_report_checkouts_at and
--    cpo_report_totals_at: a charger whose entry in p_station_since is NULL (or that has
--    no entry) matches no rows. Without p_station_since (operator staff) nothing changes.
--
-- 10-30 rule: RLS on, no privileges for anon or authenticated; the function is for the
-- service role only. `npm run check:migrations` enforces this in CI.

create table if not exists public.cpo_station_sites (
  operator_id uuid not null references public.cpo_operators(id) on delete cascade,
  -- Ivora's station ID.
  station_id bigint not null check (station_id > 0),
  -- The Ivora location the charger was last seen at; null for a charger without a site.
  location_id bigint,
  -- When the kit first saw the charger at that site (not when Ivora moved it: the kit
  -- learns of a move the next time it reads the station). Whole milliseconds, so the
  -- server reads back exactly the time stored here.
  first_seen_at timestamptz not null,
  primary key (operator_id, station_id)
);
alter table public.cpo_station_sites enable row level security;
revoke all on public.cpo_station_sites from public, anon, authenticated;
grant all on public.cpo_station_sites to service_role;

-- Records where the operator's chargers are now (p_location_ids parallel to
-- p_station_ids; a null location is a charger without a site) and returns the rows of
-- the chargers that are recorded at the site given. A charger not recorded yet starts
-- now; one recorded at another site starts again now, also when it moves back to a site
-- it was at before. A charger at the site already recorded keeps its time. The time is
-- the next whole millisecond, so it is never earlier than the moment of the call.
create or replace function public.cpo_observe_station_sites(
  p_operator_id uuid, p_station_ids bigint[], p_location_ids bigint[]
)
returns setof public.cpo_station_sites language plpgsql security definer
set search_path = '' as $$
declare
  v_now timestamptz := date_trunc('milliseconds', clock_timestamp()) + interval '1 millisecond';
begin
  if p_operator_id is null or p_station_ids is null or p_location_ids is null
    or array_ndims(p_station_ids) is distinct from array_ndims(p_location_ids)
    or coalesce(array_ndims(p_station_ids), 1) <> 1
    or cardinality(p_station_ids) is distinct from cardinality(p_location_ids)
    or array_position(p_station_ids, null) is not null then
    raise exception 'cpo_invalid_station_sites' using errcode = 'P0001';
  end if;
  return query
  with seen as (
    select distinct on (u.station_id) u.station_id, u.location_id
    from unnest(p_station_ids, p_location_ids) as u(station_id, location_id)
    order by u.station_id, u.location_id
  ), put as (
    insert into public.cpo_station_sites as t (operator_id, station_id, location_id, first_seen_at)
    select p_operator_id, s.station_id, s.location_id, v_now from seen s
    on conflict (operator_id, station_id) do update
      set location_id = excluded.location_id, first_seen_at = excluded.first_seen_at
      where t.location_id is distinct from excluded.location_id
    returning t.*
  )
  select p.* from put p
  union all
  -- Unchanged rows (the statement's snapshot is from before `put`, so a row `put`
  -- changed still shows its old site here and is left out).
  select t.* from public.cpo_station_sites t
  join seen s on s.station_id = t.station_id
  where t.operator_id = p_operator_id
    and t.location_id is not distinct from s.location_id
    and not exists (select 1 from put p where p.station_id = t.station_id);
end;
$$;
revoke execute on function public.cpo_observe_station_sites(uuid, bigint[], bigint[]) from public, anon, authenticated;
grant execute on function public.cpo_observe_station_sites(uuid, bigint[], bigint[]) to service_role;

-- The report functions as in 202612150001, with one change each: a NULL (or missing)
-- start is 'infinity', so that charger matches no rows, instead of '-infinity'.

create or replace function public.cpo_report_checkouts_at(
  p_operator_id uuid, p_station_ids bigint[], p_from timestamptz, p_to timestamptz,
  p_station_id bigint, p_status text, p_limit integer, p_offset integer,
  p_after_created_at timestamptz, p_after_id uuid,
  p_station_since timestamptz[] default null
)
returns setof public.cpo_checkouts language plpgsql stable security definer
set search_path = '' as $$
begin
  perform public.cpo_check_station_since(p_station_ids, p_station_since);
  return query
  select c.* from public.cpo_checkouts c
  where c.operator_id = p_operator_id
    and c.station_id = any(coalesce(p_station_ids, '{}'))
    and (p_station_since is null
      or coalesce(c.session_started_at, c.created_at) >= coalesce(
        p_station_since[array_position(p_station_ids, c.station_id)], 'infinity'))
    and c.created_at >= p_from and c.created_at < p_to
    and (p_station_id is null or c.station_id = p_station_id)
    and (p_status = 'all'
      or (p_status = 'refunded' and c.refunded_minor > 0)
      or public.cpo_report_status(c) = p_status)
    and (p_after_created_at is null
      or (c.created_at, c.id) < (p_after_created_at, p_after_id))
  order by c.created_at desc, c.id desc
  limit least(greatest(coalesce(p_limit, 50), 1), 500)
  offset greatest(coalesce(p_offset, 0), 0);
end;
$$;
revoke execute on function public.cpo_report_checkouts_at(uuid, bigint[], timestamptz, timestamptz, bigint, text, integer, integer, timestamptz, uuid, timestamptz[]) from public, anon, authenticated;
grant execute on function public.cpo_report_checkouts_at(uuid, bigint[], timestamptz, timestamptz, bigint, text, integer, integer, timestamptz, uuid, timestamptz[]) to service_role;

create or replace function public.cpo_report_totals_at(
  p_operator_id uuid, p_station_ids bigint[], p_from timestamptz, p_to timestamptz,
  p_station_id bigint, p_status text,
  p_station_since timestamptz[] default null
)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.cpo_check_station_since(p_station_ids, p_station_since);
  return (
  with c as (
    select c.*, public.cpo_report_status(c) as status
    from public.cpo_checkouts c
    where c.operator_id = p_operator_id
      and c.station_id = any(coalesce(p_station_ids, '{}'))
    and (p_station_since is null
      or coalesce(c.session_started_at, c.created_at) >= coalesce(
        p_station_since[array_position(p_station_ids, c.station_id)], 'infinity'))
      and c.created_at >= p_from and c.created_at < p_to
      and (p_station_id is null or c.station_id = p_station_id)
      and (p_status = 'all'
        or (p_status = 'refunded' and c.refunded_minor > 0)
        or public.cpo_report_status(c) = p_status)
  )
  select jsonb_build_object(
    'checkouts', (select count(*) from c),
    'paid', (select count(*) from c where kind = 'paid'),
    'free', (select count(*) from c where kind = 'free'),
    'with_session', (select count(*) from c where transaction_id is not null),
    'in_progress', (select count(*) from c where status = 'in_progress'),
    'charged', (select count(*) from c where status = 'charged'),
    'no_charge', (select count(*) from c where status = 'no_charge'),
    'attention', (select count(*) from c where status = 'attention'),
    'energy_wh', (select coalesce(sum(energy_wh), 0) from c where detail_at is not null),
    'details_pending', (select count(*) from c
      where transaction_id is not null and detail_at is null),
    'refunds_unchecked', (select count(*) from c
      where status = 'charged' and refund_checked_at is null),
    'currencies', coalesce((
      select jsonb_agg(jsonb_build_object(
          'currency', currency,
          'charged', charged,
          'billed_minor', billed_minor,
          'captured_minor', captured_minor,
          'refunded_minor', refunded_minor
        ) order by currency)
      from (
        select currency,
          count(*) filter (where status = 'charged') as charged,
          coalesce(sum(final_minor), 0) as billed_minor,
          coalesce(sum(captured_minor), 0) as captured_minor,
          coalesce(sum(refunded_minor), 0) as refunded_minor
        from c where kind = 'paid' and phase in ('settled', 'attention')
        group by currency
      ) m
    ), '[]'::jsonb)
  )
  );
end;
$$;
revoke execute on function public.cpo_report_totals_at(uuid, bigint[], timestamptz, timestamptz, bigint, text, timestamptz[]) from public, anon, authenticated;
grant execute on function public.cpo_report_totals_at(uuid, bigint[], timestamptz, timestamptz, bigint, text, timestamptz[]) to service_role;

commit;
