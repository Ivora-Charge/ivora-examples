-- Holds a start left behind. Additive: one nullable column, two more values in the
-- review check, one partial index. No new table or function, so nothing new is exposed
-- (emsp_payments stays service-only, as 202610220007 made it).
--
-- A start that ends without charging releases its card hold at once, or queues it for
-- release (release_after). When that one write is lost (the server stops, or the
-- database does not answer), the payment stays 'held' with no session, no CDR and no
-- release_after, or stays 'pending' with a hold on the card that was never recorded.
-- The payment sweep now takes these, and records why here.
begin;

-- Why the sweep took the hold; null for every payment it did not take.
--   start_ended_no_session: 'held', the start had ended, and no session, CDR or queued
--     release had come 30 minutes after that.
--   hold_not_recorded: still 'pending' that long after the start ended.
alter table public.emsp_payments add column release_reason text
  check (release_reason in ('start_ended_no_session', 'hold_not_recorded'));

-- What the sweep did is shown to an admin: the review check gains two values (as in
-- 202611130001). 'sweep_released': a hold was cancelled. 'sweep_hold_unknown': a
-- payment still 'pending' was ended with no PaymentIntent known to cancel.
alter table public.emsp_payments drop constraint emsp_payments_review_check;
alter table public.emsp_payments add constraint emsp_payments_review_check
  check (review in (
    'cdr_above_hold', 'hold_expired', 'currency_mismatch', 'vat_unknown',
    'increment_declined', 'credit_cdr', 'hold_unknown', 'dispute', 'refund_outside',
    'second_cdr', 'capture_refused', 'sweep_released', 'sweep_hold_unknown'
  ));

-- The sweep reads the payments still 'pending', oldest first.
create index emsp_payments_pending_idx on public.emsp_payments (created_at) where status = 'pending';

commit;
