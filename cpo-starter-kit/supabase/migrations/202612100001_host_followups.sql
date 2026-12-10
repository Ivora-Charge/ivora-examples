begin;

-- SQD-98: follow-ups from the SQD-96 review. Functions only: five are replaced (two of
-- them with one more optional argument, one with one more required argument); no table
-- or data changes.
--
-- 1. Report history on site reassignment. The *_at report functions take an optional
--    p_station_since, parallel to p_station_ids: for the charger at position n, only
--    checkouts created at or after that time count (null entry: no limit). The server
--    passes each site's assigned_at for host users, so a new host does not see sessions
--    from before the site was theirs. Without it nothing changes. An array whose length
--    differs from p_station_ids is refused (cpo_invalid_station_since), not read as
--    "no limit".
-- 2. cpo_assign_site keeps assigned_at (and assigned_by) when the site's host does not
--    change, so saving the same assignment again does not cut that host's history.
-- 3. cpo_host_fault_recipients takes the operator, so it stays right if a deployment
--    ever serves more than one.
-- 4. cpo_create_host_invite trims the email as well as lowercasing it.

drop function if exists public.cpo_report_checkouts_at(uuid, bigint[], timestamptz, timestamptz, bigint, text, integer, integer, timestamptz, uuid);
drop function if exists public.cpo_report_totals_at(uuid, bigint[], timestamptz, timestamptz, bigint, text);

-- Refuses a p_station_since that is not parallel to p_station_ids (fail closed: a
-- caller's mistake must not show a host user every session).
create or replace function public.cpo_check_station_since(
  p_station_ids bigint[], p_station_since timestamptz[]
)
returns void language plpgsql immutable set search_path = '' as $$
begin
  if p_station_since is not null
    and (array_ndims(p_station_since) is distinct from array_ndims(p_station_ids)
      or cardinality(p_station_since) is distinct from cardinality(p_station_ids)) then
    raise exception 'cpo_invalid_station_since' using errcode = 'P0001';
  end if;
end;
$$;
revoke execute on function public.cpo_check_station_since(bigint[], timestamptz[]) from public, anon, authenticated;
grant execute on function public.cpo_check_station_since(bigint[], timestamptz[]) to service_role;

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
      or c.created_at >= coalesce(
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
      or c.created_at >= coalesce(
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

create or replace function public.cpo_create_host_invite(
  p_operator_id uuid, p_actor_id uuid, p_host_id uuid, p_email text, p_token_hash text,
  p_expires_at timestamptz
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_invite uuid;
  v_host uuid;
begin
  perform 1 from public.cpo_staff
    where operator_id = p_operator_id and user_id = p_actor_id
      and role in ('owner', 'manager');
  if found then
    perform public.cpo_lock_host_admin(p_operator_id, p_actor_id);
    perform 1 from public.cpo_hosts
      where operator_id = p_operator_id and id = p_host_id and archived_at is null
      for share;
    if not found then
      raise exception 'cpo_host_not_found' using errcode = 'P0001';
    end if;
  else
    v_host := public.cpo_lock_host_actor(p_operator_id, p_actor_id, 'invite', null);
    if v_host is distinct from p_host_id then
      raise exception 'cpo_not_allowed' using errcode = 'P0001';
    end if;
    -- A host user may not touch, or learn about, anyone outside their own host: an
    -- email on the team or with a live invite elsewhere gets one generic refusal.
    if exists (
      select 1 from public.cpo_staff
        where operator_id = p_operator_id and email = lower(btrim(p_email))
          and host_id is distinct from v_host
    ) or exists (
      select 1 from public.cpo_invites
        where operator_id = p_operator_id and email = lower(btrim(p_email))
          and accepted_at is null and revoked_at is null and expires_at > now()
          and host_id is distinct from v_host
    ) then
      raise exception 'cpo_invite_refused' using errcode = 'P0001';
    end if;
  end if;
  if exists (
    select 1 from public.cpo_staff where operator_id = p_operator_id and email = lower(btrim(p_email))
  ) then
    raise exception 'cpo_already_staff' using errcode = 'P0001';
  end if;
  -- Replaces a pending invite for the same email. For a host user only their own
  -- host's (any other left is expired, and only clears the way for the new one).
  update public.cpo_invites set revoked_at = now()
    where operator_id = p_operator_id and email = lower(btrim(p_email))
      and accepted_at is null and revoked_at is null
      and (v_host is null or host_id = v_host or expires_at <= now());
  insert into public.cpo_invites(operator_id, email, role, host_id, token_hash, invited_by, expires_at)
    values (p_operator_id, lower(btrim(p_email)), 'host', p_host_id, p_token_hash, p_actor_id, p_expires_at)
    returning id into v_invite;
  return v_invite;
end;
$$;
revoke all on function public.cpo_create_host_invite(uuid, uuid, uuid, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.cpo_create_host_invite(uuid, uuid, uuid, text, text, timestamptz) to service_role;

-- Same as 202611160001_hosts.sql, except that saving the host a site already has keeps
-- its assignment time (and who assigned it): only a change of host starts a new one.
create or replace function public.cpo_assign_site(
  p_operator_id uuid, p_actor_id uuid, p_location_id bigint, p_host_id uuid
)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform public.cpo_lock_host_admin(p_operator_id, p_actor_id);
  if p_host_id is null then
    delete from public.cpo_host_sites
      where operator_id = p_operator_id and location_id = p_location_id;
    return;
  end if;
  perform 1 from public.cpo_hosts
    where operator_id = p_operator_id and id = p_host_id and archived_at is null
    for share;
  if not found then
    raise exception 'cpo_host_not_found' using errcode = 'P0001';
  end if;
  insert into public.cpo_host_sites (operator_id, location_id, host_id, assigned_by)
    values (p_operator_id, p_location_id, p_host_id, p_actor_id)
  on conflict (operator_id, location_id) do update set
    host_id = excluded.host_id, assigned_by = excluded.assigned_by, assigned_at = now()
    where public.cpo_host_sites.host_id is distinct from excluded.host_id;
end;
$$;
revoke all on function public.cpo_assign_site(uuid, uuid, bigint, uuid) from public, anon, authenticated;
grant execute on function public.cpo_assign_site(uuid, uuid, bigint, uuid) to service_role;

drop function if exists public.cpo_host_fault_recipients(bigint);
create or replace function public.cpo_host_fault_recipients(p_operator_id uuid, p_location_id bigint)
returns table (operator_id uuid, host_id uuid, host_name text, user_id uuid, email text)
language sql stable security definer set search_path = '' as $$
  select h.operator_id, h.id, h.name, s.user_id, s.email
  from public.cpo_host_sites hs
  join public.cpo_hosts h on h.operator_id = hs.operator_id and h.id = hs.host_id
  join public.cpo_staff s on s.operator_id = h.operator_id and s.host_id = h.id
  where hs.operator_id = p_operator_id and hs.location_id = p_location_id
    and h.archived_at is null and h.fault_emails
  order by s.email
$$;
revoke execute on function public.cpo_host_fault_recipients(uuid, bigint) from public, anon, authenticated;
grant execute on function public.cpo_host_fault_recipients(uuid, bigint) to service_role;

commit;
