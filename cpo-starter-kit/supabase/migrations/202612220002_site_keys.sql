begin;

-- SQD-236, part 2: a site host's rows are attributed by site, not only by time.
--
-- Until now a host user's history on a charger was "everything on that charger since it
-- was theirs" (202612220001). That depends on the kit noticing every move. Ivora copies
-- a location's metadata onto each session and bill when it starts, so the kit now gives
-- each site its own opaque key (cpo_sites.id, a random UUID, never a name or an email),
-- writes it into the Ivora location's metadata as `cpo_site_id`, and shows a host user
-- only sessions and bills whose copy carries the key of one of their sites. The time
-- window stays as a second guard. The kit's own rows follow the same rule:
--
-- - a Live command records the site it was sent at (cpo_live_commands.site_id);
-- - a tracked session records the key Ivora copied onto it (cpo_active_sessions.site_key);
-- - a checkout already records its host and site (cpo_checkout_hosts, 202611170001), and
--   the two new host report functions read it.
--
-- Rows without a site (older commands and tracked sessions, checkouts with no host
-- record) are hidden from host users. Operator staff see everything, as before.
--
-- Additive: one new table, two new nullable columns, six new functions. No existing
-- function, row or constraint changes.
--
-- 10-30 rule: RLS on, no privileges for anon or authenticated; functions are for the
-- service role only. `npm run check:migrations` enforces this in CI.

-- One row per site (an Ivora location) the kit has given a key. The key is written once
-- and kept: unassigning a site or moving it to another host does not change it.
create table if not exists public.cpo_sites (
  -- The site key: the value of `cpo_site_id` in the Ivora location's metadata.
  id uuid primary key default gen_random_uuid(),
  operator_id uuid not null references public.cpo_operators(id) on delete cascade,
  -- Ivora's location ID.
  location_id bigint not null check (location_id > 0),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (operator_id, location_id)
);
alter table public.cpo_sites enable row level security;
revoke all on public.cpo_sites from public, anon, authenticated;
grant all on public.cpo_sites to service_role;

-- The site's key, made on first use. Owners and managers only, checked here with the
-- actor's row locked (cpo_lock_host_admin), in the same statement as the write. The
-- server checks the location is one of the operator's.
create or replace function public.cpo_ensure_site(
  p_operator_id uuid, p_actor_id uuid, p_location_id bigint
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  perform public.cpo_lock_host_admin(p_operator_id, p_actor_id);
  if p_location_id is null or p_location_id <= 0 then
    raise exception 'cpo_invalid' using errcode = 'P0001';
  end if;
  insert into public.cpo_sites (operator_id, location_id, created_by)
    values (p_operator_id, p_location_id, p_actor_id)
    on conflict (operator_id, location_id) do nothing;
  select id into v_id from public.cpo_sites
    where operator_id = p_operator_id and location_id = p_location_id;
  return v_id;
end;
$$;
revoke execute on function public.cpo_ensure_site(uuid, uuid, bigint) from public, anon, authenticated;
grant execute on function public.cpo_ensure_site(uuid, uuid, bigint) to service_role;

-- The site a Live command was sent at. Null for commands from before this migration and
-- for a charger at a site without a key: a host user sees neither.
alter table public.cpo_live_commands add column if not exists site_id uuid;
create index if not exists cpo_live_commands_site
  on public.cpo_live_commands(operator_id, site_id, requested_at desc)
  where site_id is not null;

-- Records the site of a command just claimed: the key of p_location_id, the charger's
-- site as the server read it from Ivora for this command. Written once; a site without
-- a key leaves it null. Returns the site recorded.
create or replace function public.cpo_record_command_site(
  p_operator_id uuid, p_command_id uuid, p_location_id bigint
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_site uuid;
begin
  update public.cpo_live_commands c set site_id = s.id
    from public.cpo_sites s
    where c.operator_id = p_operator_id and c.id = p_command_id and c.site_id is null
      and s.operator_id = p_operator_id and s.location_id = p_location_id;
  select site_id into v_site from public.cpo_live_commands
    where operator_id = p_operator_id and id = p_command_id;
  return v_site;
end;
$$;
revoke execute on function public.cpo_record_command_site(uuid, uuid, bigint) from public, anon, authenticated;
grant execute on function public.cpo_record_command_site(uuid, uuid, bigint) to service_role;

-- The `cpo_site_id` Ivora copied onto the session when it started (its
-- location_metadata). Null when the session carries none, and for rows from before this
-- migration: a host user sees neither.
alter table public.cpo_active_sessions add column if not exists site_key text
  check (char_length(site_key) <= 500);

-- cpo_track_session, and then the session's site key, recorded once (Ivora never
-- changes the copy a session carries). A key the column can't hold is left out.
create or replace function public.cpo_track_session_at(
  p_transaction_id bigint, p_station_id bigint, p_connector_id bigint,
  p_connector_number integer, p_id_token text, p_started_at timestamptz,
  p_ended_at timestamptz, p_energy_wh numeric, p_active boolean, p_site_key text
)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform public.cpo_track_session(p_transaction_id, p_station_id, p_connector_id,
    p_connector_number, p_id_token, p_started_at, p_ended_at, p_energy_wh, p_active);
  if p_site_key is not null and p_site_key <> '' and char_length(p_site_key) <= 500 then
    update public.cpo_active_sessions set site_key = p_site_key
      where transaction_id = p_transaction_id and site_key is null;
  end if;
end;
$$;
revoke execute on function public.cpo_track_session_at(bigint, bigint, bigint, integer, text, timestamptz, timestamptz, numeric, boolean, text) from public, anon, authenticated;
grant execute on function public.cpo_track_session_at(bigint, bigint, bigint, integer, text, timestamptz, timestamptz, numeric, boolean, text) to service_role;

-- A host's checkouts for reports: those whose own record (cpo_checkout_hosts, written
-- when the checkout started) names this host and one of p_location_ids, the host's
-- sites the server found in order. The charger must also be one of p_station_ids, and
-- the session must have started at or after that charger's entry in p_station_since
-- (parallel to p_station_ids; a null entry matches nothing). Every argument that limits
-- the rows is required: a null one is refused, never read as "no limit". Not callable
-- on its own: the two functions below use it.
create or replace function public.cpo_host_checkouts(
  p_operator_id uuid, p_host_id uuid, p_location_ids bigint[], p_station_ids bigint[],
  p_station_since timestamptz[], p_from timestamptz, p_to timestamptz,
  p_station_id bigint, p_status text
)
returns setof public.cpo_checkouts language plpgsql stable security definer
set search_path = '' as $$
begin
  if p_operator_id is null or p_host_id is null or p_location_ids is null
    or p_station_ids is null or p_station_since is null then
    raise exception 'cpo_invalid_host_report' using errcode = 'P0001';
  end if;
  perform public.cpo_check_station_since(p_station_ids, p_station_since);
  return query
  select c.* from public.cpo_checkouts c
  join public.cpo_checkout_hosts ch on ch.checkout_id = c.id
  where c.operator_id = p_operator_id
    and ch.operator_id = p_operator_id
    and ch.host_id = p_host_id
    and ch.location_id = any(p_location_ids)
    and c.station_id = any(p_station_ids)
    and coalesce(c.session_started_at, c.created_at) >= coalesce(
      p_station_since[array_position(p_station_ids, c.station_id)], 'infinity')
    and c.created_at >= p_from and c.created_at < p_to
    and (p_station_id is null or c.station_id = p_station_id)
    and (p_status = 'all'
      or (p_status = 'refunded' and c.refunded_minor > 0)
      or public.cpo_report_status(c) = p_status);
end;
$$;
revoke execute on function public.cpo_host_checkouts(uuid, uuid, bigint[], bigint[], timestamptz[], timestamptz, timestamptz, bigint, text) from public, anon, authenticated;

-- A page of a host's checkouts, newest first: cpo_report_checkouts_at for a host user.
create or replace function public.cpo_host_report_checkouts(
  p_operator_id uuid, p_host_id uuid, p_location_ids bigint[], p_station_ids bigint[],
  p_station_since timestamptz[], p_from timestamptz, p_to timestamptz,
  p_station_id bigint, p_status text, p_limit integer, p_offset integer,
  p_after_created_at timestamptz, p_after_id uuid
)
returns setof public.cpo_checkouts language sql stable security definer
set search_path = '' as $$
  select c.* from public.cpo_host_checkouts(p_operator_id, p_host_id, p_location_ids,
    p_station_ids, p_station_since, p_from, p_to, p_station_id, p_status) c
  where (p_after_created_at is null
    or (c.created_at, c.id) < (p_after_created_at, p_after_id))
  order by c.created_at desc, c.id desc
  limit least(greatest(coalesce(p_limit, 50), 1), 500)
  offset greatest(coalesce(p_offset, 0), 0)
$$;
revoke execute on function public.cpo_host_report_checkouts(uuid, uuid, bigint[], bigint[], timestamptz[], timestamptz, timestamptz, bigint, text, integer, integer, timestamptz, uuid) from public, anon, authenticated;
grant execute on function public.cpo_host_report_checkouts(uuid, uuid, bigint[], bigint[], timestamptz[], timestamptz, timestamptz, bigint, text, integer, integer, timestamptz, uuid) to service_role;

-- The totals of the same checkouts: cpo_report_totals_at for a host user, with the same
-- figures and the same money sums over the rows cpo_host_checkouts returns.
create or replace function public.cpo_host_report_totals(
  p_operator_id uuid, p_host_id uuid, p_location_ids bigint[], p_station_ids bigint[],
  p_station_since timestamptz[], p_from timestamptz, p_to timestamptz,
  p_station_id bigint, p_status text
)
returns jsonb language sql stable security definer set search_path = '' as $$
  with c as (
    select c.*, public.cpo_report_status(c) as status
    from public.cpo_host_checkouts(p_operator_id, p_host_id, p_location_ids,
      p_station_ids, p_station_since, p_from, p_to, p_station_id, p_status) c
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
$$;
revoke execute on function public.cpo_host_report_totals(uuid, uuid, bigint[], bigint[], timestamptz[], timestamptz, timestamptz, bigint, text) from public, anon, authenticated;
grant execute on function public.cpo_host_report_totals(uuid, uuid, bigint[], bigint[], timestamptz[], timestamptz, timestamptz, bigint, text) to service_role;

commit;
