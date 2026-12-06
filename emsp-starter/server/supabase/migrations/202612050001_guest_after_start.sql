-- Guest charging, after the start (design/guest-charging/README.md, "The session page
-- and finding it again", "Limits, blocks and abuse" and "Retention"; Amendment 1,
-- sections 2, 8 and 9). Additive and service-only (10-30 rule): the new table has row
-- level security on and is granted to service_role only; every new or replaced function
-- is revoked from public, anon and authenticated.
--
-- Nothing here switches guest charging on: GUEST_CHARGING stays unset by default.
begin;

-- 1. When a payment settled ------------------------------------------------------------

-- updated_at moves with every write (the sweep touches a payment under a hold_unknown
-- review every hour for up to 31 days), so retention and a charge link's lifetime count
-- from this instead: the time the payment entered its final status. Null while it is
-- pending or held. Set by the trigger below and by nothing else.
alter table public.emsp_payments add column settled_at timestamptz;

-- Payments that are final already: their last change is the best time there is.
update public.emsp_payments
set settled_at = updated_at
where status in ('failed', 'captured', 'released', 'expired');

create function public.emsp_payments_settled_at() returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if new.status not in ('failed', 'captured', 'released', 'expired') then
    new.settled_at := null;
  elsif tg_op = 'INSERT' or old.status is distinct from new.status then
    new.settled_at := new.updated_at;
  else
    new.settled_at := coalesce(old.settled_at, old.updated_at);
  end if;
  return new;
end;
$$;
revoke execute on function public.emsp_payments_settled_at() from public, anon, authenticated;

create trigger emsp_payments_settled_at
  before insert or update on public.emsp_payments
  for each row execute function public.emsp_payments_settled_at();

-- The guest payments of a period, for the admin's Settings and "Borne by you".
create index emsp_payments_guest_created_idx on public.emsp_payments (created_at desc)
  where settlement_mode is not null;

-- 2. The charge's link and its problem reports ------------------------------------------

alter table public.emsp_guest_charges
  -- "Turn the link off": no link works, and no email carries one, until the guest asks
  -- for a new one.
  add column link_off boolean not null default false,
  -- Problems reported from this charge (decision 14): at most 3.
  add column problem_reports integer not null default 0 check (problem_reports >= 0);

-- Guest charges made on a day, for support's lookup.
create index emsp_guest_charges_created_idx on public.emsp_guest_charges (created_at desc);

-- The charge a guest's problem report is about; null for an account's report.
alter table public.emsp_problem_reports
  add column command_id uuid references public.emsp_commands (id);

-- Counts one problem report against a charge, if it has had fewer than p_max.
create function public.emsp_guest_claim_report(
  p_command_id uuid,
  p_max integer,
  p_now timestamptz
) returns table (claimed boolean)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_n integer;
begin
  update public.emsp_guest_charges as gc
  set problem_reports = gc.problem_reports + 1, updated_at = p_now
  where gc.command_id = p_command_id and gc.problem_reports < p_max;
  get diagnostics v_n = row_count;
  return query select v_n > 0;
end;
$$;
revoke execute on function public.emsp_guest_claim_report(uuid, integer, timestamptz) from public, anon, authenticated;
grant execute on function public.emsp_guest_claim_report(uuid, integer, timestamptz) to service_role;

-- 3. Email caps ------------------------------------------------------------------------

-- One row per email asked for: a link email ('link'), a copy of the receipt asked for
-- by the guest or a link holder ('copy'), or one an admin sent ('support'). The address
-- is a keyed hash only. Rows older than a day are removed; a charge's link emails are
-- counted for good in emsp_guest_charges.email_sends.
create table public.emsp_guest_emails (
  id bigint generated always as identity primary key,
  command_id uuid not null references public.emsp_guest_charges (command_id) on delete cascade,
  kind text not null check (kind in ('link', 'copy', 'support')),
  address_hash text not null check (address_hash ~ '^[A-Za-z0-9_-]{16,64}$'),
  at timestamptz not null default now()
);

create index emsp_guest_emails_kind_at_idx on public.emsp_guest_emails (kind, at);
create index emsp_guest_emails_charge_idx on public.emsp_guest_emails (command_id);

alter table public.emsp_guest_emails enable row level security;
revoke all on table public.emsp_guest_emails from public, anon, authenticated, service_role;
grant select, insert, delete on table public.emsp_guest_emails to service_role;

-- Claims one email before it is sent, so the caps hold across server instances: per
-- charge (for 'link' over the charge's life, else in the last day), per address in the
-- last day and in total in the last hour, each counted within its kind. One claim at a
-- time (an advisory lock), so two requests cannot both take the last one. Outcome: 'ok'
-- (claimed), 'charge', 'address', 'total' or 'not_found'.
create function public.emsp_guest_claim_email(
  p_command_id uuid,
  p_kind text,
  p_address_hash text,
  p_now timestamptz,
  p_per_charge integer,
  p_per_address integer,
  p_total integer
) returns table (outcome text)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_sends integer;
begin
  perform pg_advisory_xact_lock(hashtext('emsp_guest_claim_email'));
  select gc.email_sends into v_sends from public.emsp_guest_charges as gc
  where gc.command_id = p_command_id for update;
  if not found then
    return query select 'not_found'::text;
    return;
  end if;
  delete from public.emsp_guest_emails as e where e.at < p_now - interval '1 day';
  if (p_kind = 'link' and v_sends >= p_per_charge)
    or (p_kind <> 'link' and (
      select count(*) from public.emsp_guest_emails as e
      where e.command_id = p_command_id and e.kind = p_kind
    ) >= p_per_charge) then
    return query select 'charge'::text;
    return;
  end if;
  if (select count(*) from public.emsp_guest_emails as e
      where e.kind = p_kind and e.address_hash = p_address_hash) >= p_per_address then
    return query select 'address'::text;
    return;
  end if;
  if (select count(*) from public.emsp_guest_emails as e
      where e.kind = p_kind and e.at >= p_now - interval '1 hour') >= p_total then
    return query select 'total'::text;
    return;
  end if;
  insert into public.emsp_guest_emails (command_id, kind, address_hash, at)
  values (p_command_id, p_kind, p_address_hash, p_now);
  if p_kind = 'link' then
    update public.emsp_guest_charges as gc
    set email_sends = gc.email_sends + 1, updated_at = p_now
    where gc.command_id = p_command_id;
  end if;
  return query select 'ok'::text;
end;
$$;
revoke execute on function public.emsp_guest_claim_email(uuid, text, text, timestamptz, integer, integer, integer) from public, anon, authenticated;
grant execute on function public.emsp_guest_claim_email(uuid, text, text, timestamptz, integer, integer, integer) to service_role;

-- 4. Admin reads -----------------------------------------------------------------------

-- What the operator bore of guest bills (the shortfall of a guest payment), for CDRs
-- (not credit CDRs) that started in [p_from, p_to): per peer, UTC day and the CDR's
-- currency, the grouping of emsp_payment_reconciliation. A shortfall is in its CDR's
-- currency.
create function public.emsp_guest_shortfalls(
  p_from timestamptz,
  p_to timestamptz,
  p_peer_id uuid
) returns table (peer_id uuid, day date, currency text, shortfall_amount bigint)
language sql
stable
security invoker
set search_path = ''
as $$
  select c.peer_id, (c.start_date_time at time zone 'UTC')::date, c.currency,
    sum(p.shortfall_amount)::bigint
  from public.emsp_cdrs as c
  join public.emsp_payments as p on p.cdr_id = c.id
  where not c.credit
    and c.start_date_time >= p_from and c.start_date_time < p_to
    and (p_peer_id is null or c.peer_id = p_peer_id)
    and p.shortfall_reason is not null
  group by 1, 2, 3
  order by 1, 2, 3;
$$;
revoke execute on function public.emsp_guest_shortfalls(timestamptz, timestamptz, uuid) from public, anon, authenticated;
grant execute on function public.emsp_guest_shortfalls(timestamptz, timestamptz, uuid) to service_role;

-- Sessions that started since p_since (INVALID ones left out), by operator: how many,
-- and how many carried a cost before they ended (cost_first_seen_at).
create function public.emsp_session_cost_reports(p_since timestamptz)
returns table (peer_id uuid, country_code text, party_id text, sessions integer, reported integer)
language sql
stable
security invoker
set search_path = ''
as $$
  select s.peer_id, s.country_code::text, s.party_id::text,
    count(*)::integer,
    count(s.cost_first_seen_at)::integer
  from public.emsp_sessions as s
  where s.start_date_time >= p_since and s.status <> 'INVALID'
  group by s.peer_id, s.country_code, s.party_id
  order by 2, 3, 1;
$$;
revoke execute on function public.emsp_session_cost_reports(timestamptz) from public, anon, authenticated;
grant execute on function public.emsp_session_cost_reports(timestamptz) to service_role;

-- 5. Retention ---------------------------------------------------------------------------

-- As 202612020001 made it, except that "settled" is the payment's settled_at, and the
-- email log is pruned.
create or replace function public.emsp_guest_retention(p_now timestamptz)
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
          or coalesce(p.settled_at, p.updated_at, c.updated_at) >= p_now - interval '30 days'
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
        and coalesce(p.settled_at, p.updated_at) < p_now - interval '30 days'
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

  -- The email log only counts the last day.
  delete from public.emsp_guest_emails as e where e.at < p_now - interval '1 day';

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
