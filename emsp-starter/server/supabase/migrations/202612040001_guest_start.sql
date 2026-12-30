-- Guest charging, the start and the card step (design/guest-charging/README.md, "The
-- card step" and "Limits, blocks and abuse"). Additive and service-only (10-30 rule):
-- the new table has row level security on and is granted to service_role only; every
-- new function is revoked from public, anon and authenticated.
--
-- Nothing here switches guest charging on: GUEST_CHARGING stays unset by default.
--
-- The counts that protect money are read here, in the database, so they hold across
-- server instances: card steps per guest, per client, per connector and in total, the
-- steps that ended declined or abandoned, and declines across all guests (the circuit
-- breaker). Automatic card blocks (decision 12) are written here, once per card.
begin;

-- 1. Declines at the card step, for the circuit breaker ---------------------------------

-- One row per decline Stripe reported (payment_intent.payment_failed) or the demo card
-- step gave. Rows older than a day are removed as new ones come: the breaker looks back
-- 15 minutes. Nothing personal: the charge's ID and when.
create table public.emsp_guest_declines (
  id bigint generated always as identity primary key,
  command_id uuid not null references public.emsp_guest_charges (command_id) on delete cascade,
  at timestamptz not null default now()
);

create index emsp_guest_declines_at_idx on public.emsp_guest_declines (at);

alter table public.emsp_guest_declines enable row level security;
revoke all on table public.emsp_guest_declines from public, anon, authenticated, service_role;
grant select, insert, delete on table public.emsp_guest_declines to service_role;

-- Records one decline of a charge's card step: raises the charge's count and logs it
-- for the breaker, in one transaction. Returns the charge's declines so far; no row
-- for an unknown charge.
create function public.emsp_guest_record_decline(
  p_command_id uuid,
  p_now timestamptz
) returns table (declines integer)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_n integer;
begin
  update public.emsp_guest_charges as gc
  set declines = gc.declines + 1, updated_at = p_now
  where gc.command_id = p_command_id
  returning gc.declines into v_n;
  if not found then
    return;
  end if;
  insert into public.emsp_guest_declines (command_id, at) values (p_command_id, p_now);
  delete from public.emsp_guest_declines as d where d.at < p_now - interval '1 day';
  return query select v_n;
end;
$$;
revoke execute on function public.emsp_guest_record_decline(uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.emsp_guest_record_decline(uuid, timestamptz) to service_role;

-- 2. The counts a guest start is checked against ----------------------------------------

-- Card steps (one per guest charge) made in the last hour and day: by this guest, by
-- this client (its keyed address hash; none without one), at this connector that ended
-- unpaid (the start ended `hold_failed`) in the last hour, and in total in the last
-- hour; the guest's and the client's steps that ended declined or abandoned in the last
-- day; and declines across all guests in the last 15 minutes. Read in one statement.
create function public.emsp_guest_start_counts(
  p_now timestamptz,
  p_guest_id uuid,
  p_client_hash text,
  p_peer_id uuid,
  p_location_id text,
  p_evse_uid text,
  p_connector_id text
) returns table (
  guest_hour integer,
  guest_day integer,
  client_hour integer,
  client_day integer,
  connector_unpaid_hour integer,
  total_hour integer,
  guest_failed_day integer,
  client_failed_day integer,
  declines_recent integer
)
language sql
stable
security invoker
set search_path = ''
as $$
  select
    count(*) filter (where gc.guest_id = p_guest_id
      and gc.created_at >= p_now - interval '1 hour')::integer,
    count(*) filter (where gc.guest_id = p_guest_id)::integer,
    count(*) filter (where p_client_hash is not null and gc.client_hash = p_client_hash
      and gc.created_at >= p_now - interval '1 hour')::integer,
    count(*) filter (where p_client_hash is not null and gc.client_hash = p_client_hash)::integer,
    count(*) filter (where c.peer_id = p_peer_id
      and c.location_id = p_location_id
      and c.evse_uid is not distinct from p_evse_uid
      and c.connector_id is not distinct from p_connector_id
      and c.status = 'hold_failed'
      and gc.created_at >= p_now - interval '1 hour')::integer,
    count(*) filter (where gc.created_at >= p_now - interval '1 hour')::integer,
    count(*) filter (where gc.guest_id = p_guest_id
      and gc.end_reason in ('card_declined', 'card_step_expired'))::integer,
    count(*) filter (where p_client_hash is not null and gc.client_hash = p_client_hash
      and gc.end_reason in ('card_declined', 'card_step_expired'))::integer,
    (select count(*)::integer from public.emsp_guest_declines as d
      where d.at >= p_now - interval '15 minutes')
  from public.emsp_guest_charges as gc
  join public.emsp_commands as c on c.id = gc.command_id
  where gc.created_at >= p_now - interval '1 day';
$$;
revoke execute on function public.emsp_guest_start_counts(timestamptz, uuid, text, uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.emsp_guest_start_counts(timestamptz, uuid, text, uuid, text, text, text) to service_role;

-- 3. Blocks ---------------------------------------------------------------------------

-- Blocks a subject from guest charging unless a block is in force for it already (one
-- per subject, emsp_guest_blocks_active_idx). True when this call made the block.
create function public.emsp_guest_block(
  p_kind text,
  p_subject text,
  p_reason text,
  p_payment_id uuid,
  p_actor text
) returns table (created boolean)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_n integer;
begin
  insert into public.emsp_guest_blocks (kind, subject, reason, payment_id, actor)
  values (p_kind, p_subject, p_reason, p_payment_id, p_actor)
  on conflict (kind, subject) where lifted_at is null do nothing;
  get diagnostics v_n = row_count;
  return query select v_n > 0;
end;
$$;
revoke execute on function public.emsp_guest_block(text, text, text, uuid, text) from public, anon, authenticated;
grant execute on function public.emsp_guest_block(text, text, text, uuid, text) to service_role;

-- 4. Guest tokens still active whose charge is final -------------------------------------

-- For the minute sweep (Amendment 1a, section 2): a guest charge whose payment is final
-- (failed, captured, released, expired), or that has no payment and whose start ended,
-- and whose token is still active. Covers a token whose end was missed: the server
-- stopped in between, or the end gave up after three compare-and-swap misses. Oldest
-- first.
create function public.emsp_guest_tokens_to_end(p_limit integer)
returns table (command_id uuid)
language sql
stable
security invoker
set search_path = ''
as $$
  select gc.command_id
  from public.emsp_guest_charges as gc
  join public.emsp_tokens as t on t.id = gc.token_id and t.status = 'active'
  join public.emsp_commands as c on c.id = gc.command_id
  left join public.emsp_payments as p on p.command_id = gc.command_id
  where (p.id is not null and p.status in ('failed', 'captured', 'released', 'expired'))
     or (p.id is null and c.status in ('succeeded', 'failed', 'not_supported', 'timed_out', 'hold_failed'))
  order by gc.created_at
  limit greatest(1, least(p_limit, 500));
$$;
revoke execute on function public.emsp_guest_tokens_to_end(integer) from public, anon, authenticated;
grant execute on function public.emsp_guest_tokens_to_end(integer) to service_role;

commit;
