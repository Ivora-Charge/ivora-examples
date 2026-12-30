-- Guest charging, the second charge of Charge the rest (design/guest-charging/
-- AMENDMENT-1.md, section 12 "The second-charge build", and N2, N3 and N5 of "To be
-- settled in build"). Additive and service-only (10-30 rule): no new table; every new
-- or replaced function is revoked from public, anon and authenticated.
--
-- The tables this build uses (emsp_payment_rest_charges, the columns on emsp_payments
-- and the refund functions that reserve and sum per charge) came with 202612020001.
-- Nothing here switches guest charging on: GUEST_CHARGING stays unset by default.
begin;

-- 1. The words this build adds ---------------------------------------------------------

-- N3: Stripe reported a second charge as paid after this server had ended it as not
-- paid. The money is recorded as received, for a person to look at.
alter table public.emsp_payments drop constraint emsp_payments_review_check;
alter table public.emsp_payments add constraint emsp_payments_review_check
  check (review in (
    'cdr_above_hold', 'hold_expired', 'currency_mismatch', 'vat_unknown',
    'increment_declined', 'credit_cdr', 'hold_unknown', 'dispute', 'refund_outside',
    'second_cdr', 'capture_refused', 'sweep_released', 'sweep_hold_unknown',
    'rest_not_charged', 'rest_late_success'
  ));

-- N5: a dispute before the second charge skips it.
alter table public.emsp_payments drop constraint emsp_payments_shortfall_reason_check;
alter table public.emsp_payments add constraint emsp_payments_shortfall_reason_check
  check (shortfall_reason in (
    'above_hold', 'above_hold_unreported', 'covered', 'rest_refused',
    'rest_needs_customer', 'rest_too_late', 'rest_below_minimum', 'above_limit',
    'hold_expired', 'rest_skipped_dispute'
  ));

-- 2. Second charges with something still to do, for the payment sweep -------------------

-- Pending (sent again with the same key, or ended at the deadline), or failed with a
-- PaymentIntent whose cancel is not confirmed yet (the cancel is retried).
create index emsp_payment_rest_charges_open_idx
  on public.emsp_payment_rest_charges (updated_at)
  where status = 'pending'
    or (status = 'failed' and payment_intent_id is not null and canceled_at is null);

-- 3. Reconciliation ----------------------------------------------------------------------

-- As 202610220008 made it, with one change: a payment's charges are its capture and,
-- where it has one that was paid, its second charge. So a Charge the rest payment whose
-- two charges add up to its CDR's total is not counted as a mismatch. The columns keep
-- their meaning: captured_amount and refunded_amount are the first charge's (the
-- hold's); the second charges are summed by emsp_payment_rest_reconciliation below.
create or replace function public.emsp_payment_reconciliation(
  p_from timestamptz,
  p_to timestamptz,
  p_peer_id uuid
) returns table (
  peer_id uuid,
  day date,
  currency text,
  cdrs_paid integer,
  cdrs_unpaid integer,
  cdrs_unpaid_ids text[],
  cdr_amount bigint,
  captured_amount bigint,
  refunded_amount bigint,
  amount_mismatches integer,
  amount_mismatch_ids text[]
)
language sql
stable
security invoker
set search_path = ''
as $$
  with c as (
    select c.peer_id, (c.start_date_time at time zone 'UTC')::date as day, c.currency,
      c.country_code || '/' || c.party_id || '/' || c.cdr_id as ref,
      c.driver_ref,
      p.id::text as payment_id,
      p.currency = c.currency as same_currency,
      p.cdr_amount, p.captured_amount, p.refunded_amount,
      p.id is not null and (
        p.currency <> c.currency
        or (p.captured_amount + coalesce(r.amount, 0)) is distinct from p.cdr_amount
      ) as mismatch
    from public.emsp_cdrs as c
    left join public.emsp_payments as p on p.cdr_id = c.id
    left join public.emsp_payment_rest_charges as r
      on r.payment_id = p.id and r.status = 'succeeded'
    where not c.credit
      and c.start_date_time >= p_from and c.start_date_time < p_to
      and (p_peer_id is null or c.peer_id = p_peer_id)
  )
  select c.peer_id, c.day, c.currency,
    count(*) filter (where c.payment_id is not null)::integer,
    count(*) filter (where c.payment_id is null and c.driver_ref is not null)::integer,
    coalesce(
      (array_agg(c.ref order by c.ref collate "C")
        filter (where c.payment_id is null and c.driver_ref is not null))[1:100],
      '{}'::text[]
    ),
    coalesce(sum(c.cdr_amount) filter (where c.payment_id is not null), 0)::bigint,
    coalesce(sum(c.captured_amount) filter (where c.same_currency), 0)::bigint,
    coalesce(sum(c.refunded_amount) filter (where c.same_currency), 0)::bigint,
    count(*) filter (where c.mismatch)::integer,
    coalesce(
      (array_agg(c.payment_id order by c.ref collate "C", c.payment_id collate "C")
        filter (where c.mismatch))[1:100],
      '{}'::text[]
    )
  from c
  group by c.peer_id, c.day, c.currency
  order by 1, 2, 3;
$$;
revoke execute on function public.emsp_payment_reconciliation(timestamptz, timestamptz, uuid) from public, anon, authenticated;
grant execute on function public.emsp_payment_reconciliation(timestamptz, timestamptz, uuid) to service_role;

-- The second charges of the payments settled from CDRs (not credit CDRs) that started
-- in [p_from, p_to): per peer, UTC day and the CDR's currency, the grouping of
-- emsp_payment_reconciliation. What was paid (succeeded), and what was refunded from
-- it, in minor units. A payment in another currency than its CDR is not summed.
create function public.emsp_payment_rest_reconciliation(
  p_from timestamptz,
  p_to timestamptz,
  p_peer_id uuid
) returns table (
  peer_id uuid,
  day date,
  currency text,
  rest_amount bigint,
  rest_refunded_amount bigint
)
language sql
stable
security invoker
set search_path = ''
as $$
  select c.peer_id, (c.start_date_time at time zone 'UTC')::date, c.currency,
    coalesce(sum(r.amount) filter (where r.status = 'succeeded'), 0)::bigint,
    coalesce(sum(r.refunded_amount), 0)::bigint
  from public.emsp_cdrs as c
  join public.emsp_payments as p on p.cdr_id = c.id
  join public.emsp_payment_rest_charges as r on r.payment_id = p.id
  where not c.credit
    and c.start_date_time >= p_from and c.start_date_time < p_to
    and (p_peer_id is null or c.peer_id = p_peer_id)
    and p.currency = c.currency
  group by 1, 2, 3
  order by 1, 2, 3;
$$;
revoke execute on function public.emsp_payment_rest_reconciliation(timestamptz, timestamptz, uuid) from public, anon, authenticated;
grant execute on function public.emsp_payment_rest_reconciliation(timestamptz, timestamptz, uuid) to service_role;

commit;
