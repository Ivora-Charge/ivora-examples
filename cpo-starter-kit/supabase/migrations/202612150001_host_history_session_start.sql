begin;

-- SQD-209: a host user's report history starts at the site's assignment, counted by the
-- session's start (as All sessions and Bills already do), not by the driver's tap. A
-- checkout whose session details are not read yet has no session start and counts from
-- its tap until they are. The period filter (p_from, p_to) still uses the tap, so money
-- totals change only by this start date. Functions only: both are replaced with the same
-- signature; no table or data changes.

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
        p_station_since[array_position(p_station_ids, c.station_id)], '-infinity'))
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
        p_station_since[array_position(p_station_ids, c.station_id)], '-infinity'))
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
