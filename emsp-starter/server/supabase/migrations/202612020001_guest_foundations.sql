-- Guest charging, foundations (design: design/guest-charging/README.md and
-- AMENDMENT-1.md, section 12 "The migration"). Additive and service-only (10-30 rule):
-- every new table has row level security on and is granted to service_role only;
-- every new or replaced function is revoked from public, anon and authenticated.
-- Nothing here switches guest charging on: GUEST_CHARGING stays unset by default, and a
-- settlement mode must be saved before any guest start (a later build).
--
-- A guest is a server-made principal, not an account: its driver reference is
-- 'guest:<uuid>' (never a row in emsp_drivers), it has a hashed secret, and each of its
-- charges gets one OCPI token of its own (AD_HOC_USER, or APP_USER where a roaming hub
-- refuses that type), whitelist NEVER, never queued for the push to every peer.
--
-- Amounts are bigint minor units, as in emsp_payments.
begin;

-- 1. Guests ------------------------------------------------------------------------

create table public.emsp_guests (
  id uuid primary key default gen_random_uuid(),
  -- SHA-256 of the guest's 256-bit secret, base64url. The secret itself stays on the
  -- device. Cleared (null) 30 days after the guest's last charge settled: the guest
  -- can then no longer sign in, and the bare ID stays so the records still join.
  secret_hash text unique check (secret_hash ~ '^[A-Za-z0-9_-]{43}$'),
  -- Keyed hash of the client address that made it (never the address). 30 days.
  client_hash text check (client_hash ~ '^[A-Za-z0-9_-]{16,64}$'),
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  secret_cleared_at timestamptz,
  check ((secret_hash is null) = (secret_cleared_at is not null))
);

-- New guests per client and in total in the last hour (the creation limits).
create index emsp_guests_created_idx on public.emsp_guests (created_at);
create index emsp_guests_client_idx on public.emsp_guests (client_hash, created_at)
  where client_hash is not null;

alter table public.emsp_guests enable row level security;
revoke all on table public.emsp_guests from public, anon, authenticated, service_role;
-- Deleted only by the retention pass, for a guest that never had a hold.
grant select, insert, update, delete on table public.emsp_guests to service_role;

-- 2. Guest charges: one per guest START_SESSION -------------------------------------

create table public.emsp_guest_charges (
  -- The start. Its driver_ref is 'guest:' || guest_id.
  command_id uuid primary key references public.emsp_commands (id),
  guest_id uuid not null references public.emsp_guests (id),
  -- The charge's own OCPI token, made with the charge (the guest start's first step),
  -- and the type it was issued with: AD_HOC_USER, or APP_USER at a roaming hub that
  -- refuses AD_HOC_USER (the peer's guest_token_type).
  token_id uuid not null unique references public.emsp_tokens (id),
  token_type text not null check (token_type in ('AD_HOC_USER', 'APP_USER')),
  -- Whether the token is pushed to the start's peer before START_SESSION (Amendment 1a):
  -- fixed at the first step from the peer's setting; a later change of the setting
  -- applies to later charges only.
  token_push_required boolean not null,
  -- How the push is addressed, fixed with it: 'direct' (the CPO's own party), 'hub'
  -- (the roaming hub's own party) or 'per_party' (the start's CPO party behind a hub).
  -- Every later push of this token (the invalid one at the end, and its retries) goes
  -- to the start's peer alone, the same way. Null when no push is made.
  token_push_route text check (token_push_route in ('direct', 'hub', 'per_party')),
  -- Set before the first attempt of the push before the start. From then on every
  -- change of the token is owed to the start's peer (emsp_tokens_owe_push), also when
  -- that push got no answer: we do not guess what the peer kept.
  token_push_at timestamptz,
  -- When a push before the start was accepted, if one was.
  token_pushed_at timestamptz,
  -- Optional, unverified, typed by the guest. Cleared by the retention pass.
  email text check (char_length(email) between 3 and 254),
  email_sends integer not null default 0 check (email_sends >= 0),
  -- Raised by "Turn the link off": every link of an older version stops working.
  link_version integer not null default 1 check (link_version >= 1),
  -- What the guest was shown before the card step: the price, the hold, the currency.
  price_shown jsonb check (jsonb_typeof(price_shown) = 'object'),
  consent_at timestamptz,
  -- The Checkout Session (cs_...) or PaymentIntent (pi_...) of the card step.
  card_step_id text check (card_step_id ~ '^(cs|pi)_[A-Za-z0-9_]+$'),
  card_step_ended_at timestamptz,
  declines integer not null default 0 check (declines >= 0),
  -- Keyed hashes, never the card or the address. Fingerprint 180 days, client 30 days.
  fingerprint_hash text check (fingerprint_hash ~ '^[A-Za-z0-9_-]{16,64}$'),
  client_hash text check (client_hash ~ '^[A-Za-z0-9_-]{16,64}$'),
  -- Why the card step or the charge ended, for example 'card_step_expired'.
  end_reason text check (end_reason ~ '^[a-z][a-z_]{0,39}$'),
  -- Charge the rest (Amendment 1, section 4): all three or none.
  agreement_version text check (agreement_version ~ '^[a-z0-9-]{1,40}$'),
  agreed_at timestamptz,
  agreed_max_rest bigint check (agreed_max_rest > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (
    (agreement_version is null) = (agreed_at is null)
    and (agreed_at is null) = (agreed_max_rest is null)
  ),
  check ((token_push_route is not null) = token_push_required),
  check (token_push_at is null or token_push_required),
  check (token_pushed_at is null or token_push_at is not null)
);

create index emsp_guest_charges_guest_idx
  on public.emsp_guest_charges (guest_id, created_at desc);

alter table public.emsp_guest_charges enable row level security;
revoke all on table public.emsp_guest_charges from public, anon, authenticated, service_role;
-- Deleted only by the retention pass, with a guest that never had a hold.
grant select, insert, update, delete on table public.emsp_guest_charges to service_role;

-- 3. Blocks from guest charging (accounts are never affected) ------------------------

create table public.emsp_guest_blocks (
  id uuid primary key default gen_random_uuid(),
  -- 'card': a card fingerprint hash. 'client': a client address hash. 'guest': a guest ID.
  kind text not null check (kind in ('card', 'client', 'guest')),
  subject text not null check (subject ~ '^[A-Za-z0-9_-]{16,64}$'),
  -- 'admin', or the automatic reason (decision 12, Amendment 1 section 7).
  reason text not null check (reason in ('admin', 'above_hold', 'rest_refused', 'dispute')),
  payment_id uuid references public.emsp_payments (id),
  actor text not null check (char_length(actor) between 1 and 100),
  created_at timestamptz not null default now(),
  -- Lifted by an admin; a block is reviewed after 12 months, never lifted by itself.
  lifted_at timestamptz,
  lifted_by text check (char_length(lifted_by) between 1 and 100),
  check ((lifted_at is null) = (lifted_by is null))
);

-- One block in force per subject.
create unique index emsp_guest_blocks_active_idx
  on public.emsp_guest_blocks (kind, subject) where lifted_at is null;

alter table public.emsp_guest_blocks enable row level security;
revoke all on table public.emsp_guest_blocks from public, anon, authenticated, service_role;
-- Lifted, never deleted.
grant select, insert, update on table public.emsp_guest_blocks to service_role;

-- 4. The guest charging setting (Amendment 1, section 9) ------------------------------

create table public.emsp_guest_settings (
  -- One row only.
  id boolean primary key default true check (id),
  -- Null until an admin saves one: guest charging is not on until then.
  settlement_mode text check (settlement_mode in ('stop_at_hold', 'charge_rest', 'cover_rest')),
  limit_multiple integer not null default 3 check (limit_multiple between 2 and 5),
  -- Raised by every save: the compare-and-set token.
  rev bigint not null default 0,
  saved_at timestamptz,
  saved_by text check (char_length(saved_by) between 1 and 100),
  -- When the retention pass last ran (emsp_guest_retention): it runs once a day, however
  -- often the cron job calls it.
  retention_ran_at timestamptz,
  check ((saved_at is null) = (saved_by is null))
);

insert into public.emsp_guest_settings (id) values (true);

alter table public.emsp_guest_settings enable row level security;
revoke all on table public.emsp_guest_settings from public, anon, authenticated, service_role;
grant select, insert, update on table public.emsp_guest_settings to service_role;

-- Saves the setting if its revision is still p_rev (compare-and-set) and writes the
-- audit row with the old and new values in the same transaction. Returns the saved row;
-- no row when the revision has moved (another admin saved first).
create function public.emsp_guest_settings_save(
  p_rev bigint,
  p_mode text,
  p_multiple integer,
  p_actor text
) returns table (setting jsonb)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  old_row public.emsp_guest_settings;
  new_row public.emsp_guest_settings;
begin
  select * into old_row from public.emsp_guest_settings where id for update;
  if not found or old_row.rev <> p_rev then
    return;
  end if;
  update public.emsp_guest_settings
  set settlement_mode = p_mode,
      limit_multiple = p_multiple,
      rev = old_row.rev + 1,
      saved_at = now(),
      saved_by = p_actor
  where id
  returning * into new_row;
  insert into public.emsp_audit_log (actor, action, subject_type, subject_id, details)
  values (
    p_actor, 'guest.settings_saved', 'guest_settings', 'guest_settings',
    jsonb_build_object(
      'from', jsonb_build_object('settlement_mode', old_row.settlement_mode, 'limit_multiple', old_row.limit_multiple),
      'to', jsonb_build_object('settlement_mode', new_row.settlement_mode, 'limit_multiple', new_row.limit_multiple),
      'rev', new_row.rev
    )
  );
  return query select to_jsonb(new_row);
end;
$$;
revoke execute on function public.emsp_guest_settings_save(bigint, text, integer, text) from public, anon, authenticated;
grant execute on function public.emsp_guest_settings_save(bigint, text, integer, text) to service_role;

-- 5. Payments: settlement modes, all null for account payments (Amendment 1, section 12)

alter table public.emsp_payments
  add column settlement_mode text
    check (settlement_mode in ('stop_at_hold', 'charge_rest', 'cover_rest')),
  add column limit_amount bigint check (limit_amount > hold_amount),
  add column shortfall_reason text check (shortfall_reason in (
    'above_hold', 'above_hold_unreported', 'covered', 'rest_refused',
    'rest_needs_customer', 'rest_too_late', 'rest_below_minimum', 'above_limit',
    'hold_expired'
  )),
  add column stripe_customer_id text check (stripe_customer_id ~ '^cus_[A-Za-z0-9_]+$'),
  add column rest_deadline timestamptz,
  add column card_deleted_at timestamptz,
  add column hold_disputed_at timestamptz;

alter table public.emsp_payments
  add constraint emsp_payments_guest_mode_pair_check
    check ((settlement_mode is null) = (limit_amount is null)),
  add constraint emsp_payments_shortfall_reason_amount_check
    check (shortfall_reason is null or shortfall_amount is not null),
  add constraint emsp_payments_guest_customer_check
    check (stripe_customer_id is null or settlement_mode = 'charge_rest'),
  add constraint emsp_payments_guest_deadline_check
    check (rest_deadline is null or settlement_mode = 'charge_rest');

-- The review check gains 'rest_not_charged' (as 202611130001 and 202612010001 did).
alter table public.emsp_payments drop constraint emsp_payments_review_check;
alter table public.emsp_payments add constraint emsp_payments_review_check
  check (review in (
    'cdr_above_hold', 'hold_expired', 'currency_mismatch', 'vat_unknown',
    'increment_declined', 'credit_cdr', 'hold_unknown', 'dispute', 'refund_outside',
    'second_cdr', 'capture_refused', 'sweep_released', 'sweep_hold_unknown',
    'rest_not_charged'
  ));

-- Saved cards still to delete, for the payment sweep and the daily pass.
create index emsp_payments_rest_deadline_idx on public.emsp_payments (rest_deadline)
  where stripe_customer_id is not null and card_deleted_at is null;

-- 6. The second charge of Charge the rest (built later, SQD-182): one per payment ----

create table public.emsp_payment_rest_charges (
  id uuid primary key default gen_random_uuid(),
  payment_id uuid not null unique references public.emsp_payments (id),
  amount bigint not null check (amount > 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  status text not null default 'pending' check (status in ('pending', 'succeeded', 'failed')),
  payment_intent_id text unique check (payment_intent_id ~ '^pi_[A-Za-z0-9_]+$'),
  -- Stripe's code or our own word, never card data.
  failure_code text check (char_length(failure_code) <= 100),
  canceled_at timestamptz,
  refunded_amount bigint not null default 0 check (refunded_amount between 0 and amount),
  disputed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.emsp_payment_rest_charges enable row level security;
revoke all on table public.emsp_payment_rest_charges from public, anon, authenticated, service_role;
-- A record of money: never deleted.
grant select, insert, update on table public.emsp_payment_rest_charges to service_role;

-- 7. Refunds by charge (Amendment 1 N1) ------------------------------------------------

-- Which of a payment's two charges a refund is against. Every existing row refunds the
-- hold. One admin request may make one row per charge.
alter table public.emsp_payment_refunds
  add column charge text not null default 'hold' check (charge in ('hold', 'rest'));
alter table public.emsp_payment_refunds
  drop constraint emsp_payment_refunds_payment_id_request_id_key;
alter table public.emsp_payment_refunds
  add constraint emsp_payment_refunds_payment_request_charge_key
    unique (payment_id, request_id, charge);

-- Replaced with a p_charge argument (default 'hold', so today's calls are unchanged).
-- Reserves a refund under a lock on the payment. Refunds are reserved and summed per
-- charge: those of the hold against emsp_payments.captured_amount, those of the second
-- charge against its succeeded amount. The same request ID and charge again returns its
-- refund ('replayed'); too much is 'exceeds'; else 'created'.
drop function public.emsp_payment_reserve_refund(uuid, text, bigint, text, text);
create function public.emsp_payment_reserve_refund(
  p_payment_id uuid,
  p_request_id text,
  p_amount bigint,
  p_reason text,
  p_actor text,
  p_charge text default 'hold'
) returns table (outcome text, refund jsonb)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  pay public.emsp_payments;
  rest public.emsp_payment_rest_charges;
  held public.emsp_payment_refunds;
  reserved bigint;
  refundable bigint;
  v_charge text;
begin
  -- A null charge is the hold's, like an absent one.
  v_charge := coalesce(p_charge, 'hold');
  if v_charge not in ('hold', 'rest') then
    raise exception 'charge must be hold or rest';
  end if;
  select * into pay from public.emsp_payments where id = p_payment_id for update;
  if not found then
    return query select 'not_found'::text, null::jsonb;
    return;
  end if;
  select * into held from public.emsp_payment_refunds
  where payment_id = p_payment_id and request_id = p_request_id and charge = v_charge;
  if found then
    return query select 'replayed'::text, to_jsonb(held);
    return;
  end if;
  if v_charge = 'hold' then
    refundable := case when pay.status = 'captured' then pay.captured_amount else 0 end;
  else
    select * into rest from public.emsp_payment_rest_charges where payment_id = p_payment_id;
    refundable := case when found and rest.status = 'succeeded' then rest.amount else 0 end;
  end if;
  select coalesce(sum(amount), 0) into reserved from public.emsp_payment_refunds
  where payment_id = p_payment_id and charge = v_charge and status <> 'failed';
  if refundable <= 0 or reserved + p_amount > refundable then
    return query select 'exceeds'::text, null::jsonb;
    return;
  end if;
  insert into public.emsp_payment_refunds (payment_id, request_id, amount, reason, actor, charge)
  values (p_payment_id, p_request_id, p_amount, p_reason, p_actor, v_charge)
  returning * into held;
  return query select 'created'::text, to_jsonb(held);
end;
$$;
revoke execute on function public.emsp_payment_reserve_refund(uuid, text, bigint, text, text, text) from public, anon, authenticated;
grant execute on function public.emsp_payment_reserve_refund(uuid, text, bigint, text, text, text) to service_role;

-- Same signature as before. Records a refund's status, and keeps the refunded amount of
-- the refund's own charge the sum of that charge's succeeded refunds, under the same
-- lock: emsp_payments.refunded_amount for the hold, emsp_payment_rest_charges for the
-- second charge. So refunds of one charge never count against the other.
create or replace function public.emsp_payment_settle_refund(
  p_refund_id uuid,
  p_status text,
  p_stripe_refund_id text
) returns table (refund jsonb)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  r public.emsp_payment_refunds;
begin
  select * into r from public.emsp_payment_refunds where id = p_refund_id;
  if not found then
    return;
  end if;
  perform 1 from public.emsp_payments where id = r.payment_id for update;
  update public.emsp_payment_refunds
  set status = p_status,
      stripe_refund_id = coalesce(p_stripe_refund_id, stripe_refund_id),
      updated_at = now()
  where id = p_refund_id
    and (status in ('pending', 'requires_action') or (status = 'succeeded' and p_status = 'failed'))
  returning * into r;
  if not found then
    select * into r from public.emsp_payment_refunds where id = p_refund_id;
    return query select to_jsonb(r);
    return;
  end if;
  if r.charge = 'hold' then
    update public.emsp_payments
    set refunded_amount = (
          select coalesce(sum(amount), 0) from public.emsp_payment_refunds
          where payment_id = r.payment_id and charge = 'hold' and status = 'succeeded'
        ),
        updated_at = now()
    where id = r.payment_id;
  else
    update public.emsp_payment_rest_charges
    set refunded_amount = (
          select coalesce(sum(amount), 0) from public.emsp_payment_refunds
          where payment_id = r.payment_id and charge = 'rest' and status = 'succeeded'
        ),
        updated_at = now()
    where payment_id = r.payment_id;
  end if;
  return query select to_jsonb(r);
end;
$$;
revoke execute on function public.emsp_payment_settle_refund(uuid, text, text) from public, anon, authenticated;
grant execute on function public.emsp_payment_settle_refund(uuid, text, text) to service_role;

-- 8. Sessions: whether a session reported its cost before it ended (Amendment 1, section 8)

-- Set once, when a write that arrives while the session is not yet ended first carries
-- total_cost; never cleared. A session "reported its cost" when this is set.
alter table public.emsp_sessions add column cost_first_seen_at timestamptz;

create function public.emsp_sessions_cost_seen() returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' then
    if old.cost_first_seen_at is not null then
      new.cost_first_seen_at := old.cost_first_seen_at;
      return new;
    end if;
    -- An update that ends the session, or arrives after it ended, is a bill, not a report.
    if old.completed_at is not null or old.status in ('COMPLETED', 'INVALID') then
      new.cost_first_seen_at := null;
      return new;
    end if;
  end if;
  if new.cost_first_seen_at is null
    and new.completed_at is null
    and new.status not in ('COMPLETED', 'INVALID')
    and jsonb_typeof(new.data -> 'total_cost') = 'object' then
    new.cost_first_seen_at := now();
  elsif tg_op = 'INSERT' and new.cost_first_seen_at is not null
    and (new.completed_at is not null or new.status in ('COMPLETED', 'INVALID')) then
    new.cost_first_seen_at := null;
  end if;
  return new;
end;
$$;
revoke execute on function public.emsp_sessions_cost_seen() from public, anon, authenticated;

create trigger emsp_sessions_cost_seen
  before insert or update on public.emsp_sessions
  for each row execute function public.emsp_sessions_cost_seen();

-- The last 30 days by operator.
create index emsp_sessions_operator_start_idx
  on public.emsp_sessions (country_code, party_id, start_date_time);

-- 9. Tokens: the guest token ---------------------------------------------------------

alter table public.emsp_tokens drop constraint emsp_tokens_type_check;
alter table public.emsp_tokens add constraint emsp_tokens_type_check
  check (type in ('APP_USER', 'RFID', 'AD_HOC_USER'));

-- AD_HOC_USER is a guest's only, and every guest token is whitelist NEVER: a CPO always
-- asks us, and we answer NOT_ALLOWED except during that token's own held start.
-- NOT VALID: enforced for every row written from now on, without checking the rows
-- already there (none is a guest's), so the migration cannot fail on old data.
alter table public.emsp_tokens add constraint emsp_tokens_guest_check
  check (
    (type <> 'AD_HOC_USER' or driver_ref like 'guest:%')
    and (driver_ref not like 'guest:%' or (whitelist = 'NEVER' and type in ('AD_HOC_USER', 'APP_USER')))
  ) not valid;

-- One APP_USER token per account, and per contract. A guest has one token per charge,
-- of the type its peer takes (APP_USER at a hub that refuses AD_HOC_USER), each with a
-- new random contract ID, so guests are left out of both (Amendment 1a, section 6).
drop index public.emsp_tokens_app_user_driver_idx;
create unique index emsp_tokens_app_user_driver_idx
  on public.emsp_tokens (driver_ref) where type = 'APP_USER' and driver_ref not like 'guest:%';
drop index public.emsp_tokens_app_user_contract_idx;
create unique index emsp_tokens_app_user_contract_idx
  on public.emsp_tokens (contract_id) where type = 'APP_USER' and driver_ref not like 'guest:%';

-- Guest tokens are never owed to every peer. A guest token whose charge made (or began)
-- the push before the start (token_push_at set) is owed to that charge's own peer only,
-- on every change: the push of the token as no longer valid when the charge ends is
-- retried until it lands (Amendment 1a, section 2). The retry job sends it the way the
-- charge stored (token_push_route), whatever the peer's push mode is by then. A guest
-- token never pushed is owed to nobody: it only ever travels inside START_SESSION.
create or replace function public.emsp_tokens_owe_push() returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if new.driver_ref like 'guest:%' then
    insert into public.emsp_token_pushes as q (
      peer_id, token_id, token_last_updated, attempts, last_error, next_attempt_at, updated_at, push_gen
    )
    select p.id, new.id, new.last_updated, 0, '', new.last_updated + interval '1 minute', now(), p.push_gen
    from public.emsp_guest_charges as gc
    join public.emsp_commands as c on c.id = gc.command_id
    join public.emsp_ocpi_peers as p on p.id = c.peer_id
    where gc.token_id = new.id
      and gc.token_push_at is not null
    for share of p
    on conflict (peer_id, token_id) do update set
      token_last_updated = greatest(q.token_last_updated, excluded.token_last_updated),
      next_attempt_at = least(q.next_attempt_at, excluded.next_attempt_at),
      updated_at = excluded.updated_at;
    return null;
  end if;
  insert into public.emsp_token_pushes as q (
    peer_id, token_id, token_last_updated, attempts, last_error, next_attempt_at, updated_at, push_gen
  )
  select p.id, new.id, new.last_updated, 0, '', new.last_updated + interval '1 minute', now(), p.push_gen
  from public.emsp_ocpi_peers as p
  where p.status = 'registered'
    and p.token_ciphertext is not null
    and p.endpoints @> '[{"identifier": "tokens", "role": "RECEIVER"}]'::jsonb
  for share of p
  on conflict (peer_id, token_id) do update set
    token_last_updated = greatest(q.token_last_updated, excluded.token_last_updated),
    next_attempt_at = least(q.next_attempt_at, excluded.next_attempt_at),
    push_gen = greatest(q.push_gen, excluded.push_gen),
    updated_at = excluded.updated_at;
  return null;
end;
$$;
revoke execute on function public.emsp_tokens_owe_push() from public, anon, authenticated;

-- The older catch-up, kept for a deployment that still calls it: skips guest tokens.
create or replace function public.emsp_token_owe_active(
  p_peer_id uuid,
  p_now timestamptz
) returns table (owed integer)
language sql
security invoker
set search_path = ''
as $$
  with done as (
    insert into public.emsp_token_pushes as q (
      peer_id, token_id, token_last_updated, attempts, last_error, next_attempt_at, updated_at
    )
    select p_peer_id, t.id, t.last_updated, 0, '', p_now, p_now
    from public.emsp_tokens as t
    where t.status = 'active' and t.driver_ref not like 'guest:%'
    on conflict (peer_id, token_id) do update set
      token_last_updated = greatest(q.token_last_updated, excluded.token_last_updated),
      next_attempt_at = least(q.next_attempt_at, excluded.next_attempt_at),
      updated_at = excluded.updated_at
    returning 1
  )
  select count(*)::integer from done;
$$;
revoke execute on function public.emsp_token_owe_active(uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.emsp_token_owe_active(uuid, timestamptz) to service_role;

-- The hub push-mode switch, as 202611250001 made it, except that its catch-up skips
-- guest tokens.
create or replace function public.emsp_ocpi_hub_set_push_mode(
  p_peer_id uuid,
  p_mode text,
  p_expected_rev bigint,
  p_now timestamptz,
  p_actor text
) returns table (peer_row jsonb, from_mode text, owed integer)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_from text;
  v_roles jsonb;
  v_peer public.emsp_ocpi_peers;
  v_owed integer := 0;
begin
  if p_mode not in ('hub', 'per_party') then
    raise exception 'push mode must be hub or per_party';
  end if;
  select p.hub_push_mode, p.roles into v_from, v_roles
  from public.emsp_ocpi_peers as p
  where p.id = p_peer_id and p.status = 'registered' and p.rev = p_expected_rev
  for no key update;
  if not found or v_from = p_mode then
    return;
  end if;
  if not coalesce(v_roles @> '[{"role": "HUB"}]'::jsonb, false) then
    raise exception 'peer % is not a roaming hub', p_peer_id;
  end if;

  update public.emsp_ocpi_peers as p
  set hub_push_mode = p_mode, push_gen = p.push_gen + 1, updated_at = p_now
  where p.id = p_peer_id
  returning p.* into v_peer;

  update public.emsp_token_pushes as q
  set push_gen = v_peer.push_gen
  where q.peer_id = p_peer_id;

  if p_mode = 'hub'
    and v_peer.token_ciphertext is not null
    and v_peer.endpoints @> '[{"identifier": "tokens", "role": "RECEIVER"}]'::jsonb then
    with done as (
      insert into public.emsp_token_pushes as q (
        peer_id, token_id, token_last_updated, attempts, last_error, next_attempt_at, updated_at, push_gen
      )
      select p_peer_id, t.id, t.last_updated, 0, '', p_now, p_now, v_peer.push_gen
      from public.emsp_tokens as t
      where t.driver_ref not like 'guest:%'
      on conflict (peer_id, token_id) do update set
        token_last_updated = greatest(q.token_last_updated, excluded.token_last_updated),
        next_attempt_at = least(q.next_attempt_at, excluded.next_attempt_at),
        push_gen = greatest(q.push_gen, excluded.push_gen),
        updated_at = excluded.updated_at
      returning 1
    )
    select count(*)::integer into v_owed from done;
  end if;

  insert into public.emsp_audit_log (actor, action, subject_type, subject_id, details)
  values (
    p_actor, 'ocpi.hub.push_mode_set', 'ocpi_peer', p_peer_id::text,
    jsonb_build_object('mode', p_mode, 'from', v_from, 'owed', v_owed)
  );

  return query select to_jsonb(v_peer), v_from, v_owed;
end;
$$;
revoke execute on function public.emsp_ocpi_hub_set_push_mode(uuid, text, bigint, timestamptz, text) from public, anon, authenticated;
grant execute on function public.emsp_ocpi_hub_set_push_mode(uuid, text, bigint, timestamptz, text) to service_role;

-- The Tokens Sender lists no guest token: its count leaves them out too.
create or replace function public.emsp_tokens_count(
  p_date_from timestamptz,
  p_date_to timestamptz
) returns table (total bigint)
language sql
stable
security invoker
set search_path = ''
as $$
  select count(*) from public.emsp_tokens as t
  where t.driver_ref not like 'guest:%'
    and (p_date_from is null or t.last_updated >= p_date_from)
    and (p_date_to is null or t.last_updated < p_date_to);
$$;
revoke execute on function public.emsp_tokens_count(timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.emsp_tokens_count(timestamptz, timestamptz) to service_role;

-- 10. Peers: how a guest token reaches each peer ------------------------------------

-- Push the guest token to the peer before START_SESSION and wait for it to land. Null:
-- by the peer's role (on for a roaming hub, which may refuse a token it was not given;
-- off for a direct CPO). True or false: an admin's choice for this peer.
alter table public.emsp_ocpi_peers add column guest_token_push boolean;
-- The type of a guest token at this peer: AD_HOC_USER, or APP_USER where a hub refuses
-- AD_HOC_USER. The type used is recorded on each guest charge.
alter table public.emsp_ocpi_peers add column guest_token_type text not null
  default 'AD_HOC_USER' check (guest_token_type in ('AD_HOC_USER', 'APP_USER'));

-- Saves a peer's two guest token settings if the peer's revision is still
-- p_expected_rev (compare-and-set; the peer's rev trigger raises it), and audits the old
-- and new values in the same transaction (Amendment 1a, section 4). p_push null:
-- follow the kind of peer. Returns the saved peer; no row when the peer changed or is
-- not found.
create function public.emsp_ocpi_peer_set_guest_token(
  p_peer_id uuid,
  p_expected_rev bigint,
  p_push boolean,
  p_type text,
  p_actor text
) returns table (peer_row jsonb)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_old public.emsp_ocpi_peers;
  v_new public.emsp_ocpi_peers;
begin
  if p_type is null or p_type not in ('AD_HOC_USER', 'APP_USER') then
    raise exception 'guest token type must be AD_HOC_USER or APP_USER';
  end if;
  select * into v_old from public.emsp_ocpi_peers as p
  where p.id = p_peer_id and p.rev = p_expected_rev
  for no key update;
  if not found then
    return;
  end if;
  update public.emsp_ocpi_peers as p
  set guest_token_push = p_push, guest_token_type = p_type, updated_at = now()
  where p.id = p_peer_id
  returning p.* into v_new;
  insert into public.emsp_audit_log (actor, action, subject_type, subject_id, details)
  values (
    p_actor, 'ocpi.peer.guest_token_set', 'ocpi_peer', p_peer_id::text,
    jsonb_build_object(
      'from', jsonb_build_object('guest_token_push', v_old.guest_token_push, 'guest_token_type', v_old.guest_token_type),
      'to', jsonb_build_object('guest_token_push', v_new.guest_token_push, 'guest_token_type', v_new.guest_token_type)
    )
  );
  return query select to_jsonb(v_new);
end;
$$;
revoke execute on function public.emsp_ocpi_peer_set_guest_token(uuid, bigint, boolean, text, text) from public, anon, authenticated;
grant execute on function public.emsp_ocpi_peer_set_guest_token(uuid, bigint, boolean, text, text) to service_role;

-- 11. Retention (README, Retention), run by the daily pass in the cron job ----------------

-- Once a day: a call within 23 hours of the last run that ran changes nothing and
-- answers ran = false (the cron job calls it on every run). In one transaction:
-- - a guest that never had a hold (every charge's payment absent or failed, no start
--   still open, and no push of a charge's token still owed to a peer) is deleted 7 days
--   after it was made, with its charges;
-- - a guest's secret hash is cleared 30 days after its last charge settled;
-- - a charge's email is cleared 30 days after settlement (never while its payment is
--   under review or disputed), or 7 days after a charge that ended with no hold;
-- - client address hashes after 30 days, card fingerprint hashes after 180 days.
-- Payments, commands, sessions, CDRs, tokens and the audit log are kept, as today.
-- "Settled" is the last change of the charge's payment in a final state (of its start,
-- when it has no payment). Returns what it did.
create function public.emsp_guest_retention(p_now timestamptz)
returns table (
  ran boolean,
  guests_deleted integer,
  secrets_cleared integer,
  emails_cleared integer,
  client_hashes_cleared integer,
  fingerprints_cleared integer
)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_guests integer := 0;
  v_secrets integer := 0;
  v_emails integer := 0;
  v_clients integer := 0;
  v_cards integer := 0;
  v_n integer;
  v_ids uuid[];
  v_last timestamptz;
begin
  -- Once a day. The lock also keeps two overlapping cron runs from both running it.
  select s.retention_ran_at into v_last from public.emsp_guest_settings as s
  where s.id for update;
  if not found or (v_last is not null and v_last > p_now - interval '23 hours') then
    return query select false, 0, 0, 0, 0, 0;
    return;
  end if;
  update public.emsp_guest_settings set retention_ran_at = p_now where id;

  -- Guests without money, locked first so no charge is added to one meanwhile.
  select coalesce(array_agg(x.id), '{}') into v_ids from (
    select g.id from public.emsp_guests as g
    where g.created_at < p_now - interval '7 days'
      and not exists (
        select 1 from public.emsp_guest_charges as gc
        join public.emsp_commands as c on c.id = gc.command_id
        left join public.emsp_payments as p on p.command_id = gc.command_id
        where gc.guest_id = g.id
          and (
            (p.id is not null and p.status <> 'failed')
            or c.status in ('claimed', 'sending', 'accepted')
            -- Its route is on the charge: kept until the push lands.
            or exists (
              select 1 from public.emsp_token_pushes as q where q.token_id = gc.token_id
            )
          )
      )
    for update of g
  ) as x;
  -- The same condition again in both deletes: a charge added to one of them in between
  -- (with a hold, an open start or an owed push) keeps that guest and all its charges.
  delete from public.emsp_guest_charges as d
  where d.guest_id = any(v_ids)
    and not exists (
      select 1 from public.emsp_guest_charges as gc
      join public.emsp_commands as c on c.id = gc.command_id
      left join public.emsp_payments as p on p.command_id = gc.command_id
      where gc.guest_id = d.guest_id
        and (
          (p.id is not null and p.status <> 'failed')
          or c.status in ('claimed', 'sending', 'accepted')
          or exists (
            select 1 from public.emsp_token_pushes as q where q.token_id = gc.token_id
          )
        )
    );
  delete from public.emsp_guests as g
  where g.id = any(v_ids)
    -- Kept with any charge left (one added since, or kept by the condition above).
    and not exists (
      select 1 from public.emsp_guest_charges as gc where gc.guest_id = g.id
    );
  get diagnostics v_n = row_count;
  v_guests := v_n;

  -- Secrets of guests whose charges are all settled, the last one 30 days ago.
  update public.emsp_guests as g
  set secret_hash = null, secret_cleared_at = p_now
  where g.secret_hash is not null
    and exists (select 1 from public.emsp_guest_charges as gc where gc.guest_id = g.id)
    and not exists (
      select 1 from public.emsp_guest_charges as gc
      join public.emsp_commands as c on c.id = gc.command_id
      left join public.emsp_payments as p on p.command_id = gc.command_id
      where gc.guest_id = g.id
        and (
          c.status in ('claimed', 'sending', 'accepted')
          or (p.id is not null and p.status in ('pending', 'held'))
          or coalesce(p.updated_at, c.updated_at) >= p_now - interval '30 days'
        )
    );
  get diagnostics v_n = row_count;
  v_secrets := v_n;

  -- Emails.
  update public.emsp_guest_charges as gc
  set email = null
  from public.emsp_commands as c
  left join public.emsp_payments as p on p.command_id = c.id
  where c.id = gc.command_id
    and gc.email is not null
    and c.status not in ('claimed', 'sending', 'accepted')
    and (
      -- Ended with no hold.
      ((p.id is null or p.status = 'failed') and gc.created_at < p_now - interval '7 days')
      -- Settled 30 days ago, and not under review or disputed.
      or (
        p.status in ('captured', 'released', 'expired')
        and p.updated_at < p_now - interval '30 days'
        and (p.review is null or p.reviewed_at is not null)
        and p.hold_disputed_at is null
        and not exists (
          select 1 from public.emsp_payment_rest_charges as r
          where r.payment_id = p.id and r.disputed_at is not null
        )
      )
    );
  get diagnostics v_n = row_count;
  v_emails := v_n;

  -- Client address hashes.
  update public.emsp_guests
  set client_hash = null
  where client_hash is not null and created_at < p_now - interval '30 days';
  get diagnostics v_n = row_count;
  v_clients := v_n;
  update public.emsp_guest_charges
  set client_hash = null
  where client_hash is not null and created_at < p_now - interval '30 days';
  get diagnostics v_n = row_count;
  v_clients := v_clients + v_n;

  -- Card fingerprint hashes.
  update public.emsp_guest_charges
  set fingerprint_hash = null
  where fingerprint_hash is not null and created_at < p_now - interval '180 days';
  get diagnostics v_n = row_count;
  v_cards := v_n;

  return query select true, v_guests, v_secrets, v_emails, v_clients, v_cards;
end;
$$;
revoke execute on function public.emsp_guest_retention(timestamptz) from public, anon, authenticated;
grant execute on function public.emsp_guest_retention(timestamptz) to service_role;

commit;
