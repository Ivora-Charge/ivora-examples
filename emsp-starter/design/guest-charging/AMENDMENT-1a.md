# Guest charging, Amendment 1a: the guest token is pushed to a roaming hub before the start

A change to [section 1 of Amendment 1](AMENDMENT-1.md#1-the-guest-token) (decision 4 of the [design](README.md#decisions-for-the-owner)), for peers that are roaming hubs. Everything else in the design and in Amendment 1 stays.

**Status: design only.** The owner decided the change on 1 December 2026; the owner accepts how it is worked out here by merging this page. Nothing described is built.

Contents: [Why](#why) · [Decided](#what-is-decided) · [Data sharing](#what-the-hub-learns) · [The push](#1-the-push-before-the-start) · [The end of a charge](#2-the-end-of-a-charge) · [Authorization](#3-real-time-authorization) · [Per-peer settings](#4-the-per-peer-settings) · [To confirm](#5-to-confirm-on-a-first-test-charge) · [Builds](#6-what-changes-in-the-builds) · [What this replaces](#what-this-replaces)

## Why

Amendment 1 sends the guest's one-time token only inside START_SESSION, which OCPI 2.2.1 allows, and adds a push only if a hub refuses that. A roaming hub's documented behaviour requires every token to be pushed to the hub before use, and answers an unknown token with HTTP 404 and OCPI status `2004`. So for hub peers the push is part of the start from the first build.

## What is decided

| Peer                                   | Guest token before the start                                     |
| -------------------------------------- | ---------------------------------------------------------------- |
| A roaming hub (a peer with role `HUB`) | **Pushed** to the hub just before START_SESSION; the start waits |
| A direct CPO                           | **Not pushed**, as accepted in Amendment 1                       |

- A **per-peer setting** overrides either default.
- The token stays what Amendment 1 made it: random, one for each charge, `whitelist: NEVER`, valid only while its charge is open, nothing in it from the guest, and **not listed** by the Tokens Sender.
- The **token type** is a per-peer setting too: `AD_HOC_USER` by default, `APP_USER` as the fallback if a hub refuses the type. An `APP_USER` guest token is still made new for each charge.
- The **fail-closed real-time authorization rule** applies wherever the hub forwards authorization to us, which is what a `NEVER` token presented at a charger calls for ([section 3](#3-real-time-authorization)).

## What the hub learns

**The guest token reaches the hub before each start.** For every guest charge at a charger behind a hub, with the default setting:

- The hub receives the whole OCPI Token object ahead of START_SESSION: our country code and party ID, the token's `uid`, `type`, `contract_id`, `group_id` and `issuer` (the network's name), `valid`, `whitelist` and `last_updated`.
- It receives it **also when the charge then does not happen**: the charger refuses, the guest cancels during the push, or the push gets no answer.
- With the hub's token push mode "one push to the hub's own party", **the hub decides which of its CPOs receive the token**, not only the one whose charger the guest chose. With "one push per trusted party", we address it to the party of that charger only.
- The hub and those who receive the token from it may **keep it**. OCPI's Tokens module has no delete: we can only push it again as invalid. How long it is kept is the hub's rule.
- It can see **that a guest charge is about to start, when, and through which network**.

It receives **nothing about the person**: no email, device, card, name or guest ID. To keep two charges of one guest from being linked, `uid`, `contract_id` and `group_id` are all new and random for every charge, and the token carries no `visual_number` and no `language`.

Direct CPOs are unchanged: with the default setting they see the token only inside START_SESSION. The deployer's privacy notice has to say that a one-time charging identifier is sent to its roaming hub before a guest charge starts.

## 1. The push before the start

The two-step start of the [card step](README.md#the-card-step) stays. The push sits between the confirmed hold and START_SESSION, for a charge that needs it:

1. **At the first step** (`POST /api/v1/guest/charges`) the server reads the peer's two settings, makes the token with that type, and fixes on the charge whether it is pushed. A change of a setting applies to later charges only. If a push is needed and the peer has no Tokens Receiver endpoint, the start is refused before the card page and nothing is created or held.
2. **At the confirm**, after every check has passed and the payment is `held`, and while the command is still `claimed`, the server records that a push is about to be made, then sends `PUT {tokens receiver}/{country_code}/{party_id}/{token_uid}?type={type}` with `valid: true` and `whitelist: NEVER`. Nothing is pushed before a hold exists, so the card-step limits also limit how many tokens reach a hub.
3. **Only to the charge's own peer**, never to any other. At a hub it is addressed as the hub's token push mode says: to the hub's own party, or to the party of the charger. How it was addressed is kept with the charge.
4. **The start waits.** The push has succeeded when the receiver answers with an OCPI success. It is bounded as an admin's push is today (10 seconds an attempt, one retry).
5. **Then the checks again** (command still `claimed` and inside its deadline, sweep fresh, location published, peer trusted), and only then the compare-and-swap `claimed` → `sending`, whose one winner sends START_SESSION once.
6. **A push that fails ends the start**: refused, no answer or an error. Nothing is sent. The command moves `claimed` → `hold_failed`, only the winner of that compare-and-swap cancels the hold, and the end reason is `token_push_failed`. The guest reads: "We could not prepare this charge, so it was not started. Your hold is being released." The next tap is a new charge with a new token.
7. **The push before the start is never queued for a later retry.** A token that arrives after its start has ended is of no use, and must not arrive as valid.

Two confirms may run at once (webhook, return page, sweep). Both may push, which changes nothing the second time; the compare-and-swap still allows one START_SESSION. If one confirm's push fails first and ends the start, the other's swap fails and it sends nothing: a start is lost, never doubled. A confirm that stopped half way leaves `held` and `claimed`, and the next one pushes again.

The type is **never switched by itself**. A hub that refuses `AD_HOC_USER` fails that start; an admin changes the peer's setting, and later charges use `APP_USER`.

## 2. The end of a charge

When a charge whose token was pushed, or may have been, ends in any way (the start failed, was refused or cancelled; no session came; or the charge is over):

- the token is expired at once, so every answer of ours treats it as ended;
- it is pushed again with `valid: false` to the same peer, addressed the same way. This push **is** queued in the token push outbox and retried until it lands;
- a confirm whose valid push lands after the charge has ended sends the invalid version after it, as every push today re-reads the token and sends a newer version;
- the minute sweep catches an ended charge whose token is still active, for a server that stopped in between;
- it stays owed until it lands, also when the push before the start was refused or unanswered: we do not guess what the peer kept. A peer that refuses a type may therefore leave one owed push for each such charge, visible in the admin.

A guest token is never made valid again, also not by an admin.

## 3. Real-time authorization

The fail-closed rule of Amendment 1 holds for both token types, and now matters in practice: a hub holds the token as `NEVER`, so someone may ask us about it outside our own start (a walk-up). Where the hub forwards that question:

- the answer for any guest token is `NOT_ALLOWED`,
- with one exception: once the token's own START_SESSION has gone, while that start is still open, its payment is `held` and the question comes from the charge's own peer and party, the answer is `ALLOWED` with that start's `authorization_reference`;
- during the push, before START_SESSION has gone, the answer is `NOT_ALLOWED`;
- an `AD_HOC_USER` guest token that we hold is therefore looked up and answered by this rule. An unknown token keeps today's answer.

Where a hub does not forward the question, our rule is never consulted, and what stops a walk-up there is the hub's and the CPO's handling of `NEVER` and `valid: false`. The `uid` is random and shown to nobody, and a guest is only ever charged from the CDR linked to their own start.

## 4. The per-peer settings

| Setting                        | Values                                                     | Default                                     |
| ------------------------------ | ---------------------------------------------------------- | ------------------------------------------- |
| Push guest tokens before start | Follow the kind of peer · Always push · Never push         | Follow the kind of peer: hub yes, direct no |
| Guest token type               | `AD_HOC_USER` · `APP_USER` (if the peer refuses the first) | `AD_HOC_USER`                               |

Both are on the peer's own page in the admin, saved by an admin who may change peers, compare-and-set on the peer's revision, and audited with the old and new values. The page says next to the first: "The peer receives each guest's one-time token before the charge starts."

Demo mode pushes nothing, and its guest start goes on as if the push had landed.

## 5. To confirm on a first test charge

With each hub. These join the confirmations of Amendment 1 and replace its first row ("START_SESSION with an unpushed `AD_HOC_USER` token is accepted"), which now applies to direct CPOs only: if one refuses, set it to Always push.

| What to confirm                                                         | If it is not so                                                                                  |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| The hub accepts a pushed `AD_HOC_USER` token with `NEVER`               | Set that peer's type to `APP_USER`.                                                              |
| A START_SESSION right after an accepted push is not answered as unknown | Guest charging stays off for that hub until the delay is understood. A start is never sent twice |
| The hub accepts the push with `valid: false` afterwards                 | The owed push stays visible in the admin; settle it with the hub.                                |
| Whether the hub forwards real-time authorization, for a walk-up too     | Nothing to build. The deployer knows that its `NOT_ALLOWED` is not asked for there               |
| Sessions and CDRs of an `APP_USER` guest token carry our reference      | Guest charging stays off for that hub, as for any peer without `authorization_reference`         |

## 6. What changes in the builds

Added to, or replacing, the lists of [Amendment 1, section 12](AMENDMENT-1.md#12-what-changes-in-the-builds).

**SQD-169, guest foundations**

- Replaces "not pushed" and "No push before start": the token takes the peer's type, and this build makes the push functions of sections [1](#1-the-push-before-the-start) and [2](#2-the-end-of-a-charge).
- The migration, in addition to Amendment 1's (column names are proposals):
  - `emsp_ocpi_peers.guest_token_push`: `text check (guest_token_push in ('push', 'no_push'))`, null meaning "follow the kind of peer".
  - `emsp_ocpi_peers.guest_token_type`: `text not null default 'AD_HOC_USER' check (guest_token_type in ('AD_HOC_USER', 'APP_USER'))`.
  - `emsp_guest_charges`: `token_id uuid not null references public.emsp_tokens (id)`; `token_push_required boolean not null`; `token_push_route text check (token_push_route in ('direct', 'hub', 'per_party'))`; `token_push_at timestamptz`, set before the first attempt; `token_pushed_at timestamptz`, set when one is accepted.
  - The two unique indexes that allow one `APP_USER` token per driver, and per contract, are made again to leave out guest tokens (`driver_ref like 'guest:%'`). Without this a guest's second charge could not make its `APP_USER` token. Accounts keep the rule.
- Guest tokens are told apart **by their driver reference, no longer by type**. The README's "the two functions that queue token pushes skip it" becomes: every database function that owes token pushes skips guest tokens (`emsp_tokens_owe_push`, `emsp_token_owe_active` and the catch-up inside `emsp_ocpi_hub_set_push_mode`).
- The general push to every peer refuses a guest token, so the expiry sweep or an admin's block cannot send one elsewhere. A change to a pushed guest token, and each retry of it, goes only to the charge's peer, by the stored route.
- The Tokens Sender leaves out guest tokens of both types. The lookups for accounts' `APP_USER` tokens never pick up a guest's; the in-memory token store follows the same index rule.
- Real-time authorization and the session's token match know both guest types, with the rule of [section 3](#3-real-time-authorization).
- The two peer settings in the store: read, and save by compare-and-set with the audit row.
- Proof: a guest token of either type reaches no peer by the trigger, the catch-ups, the mode switch, the expiry sweep or an admin action, and is not listed; it is pushed to the charge's peer alone, in both hub push modes; two `APP_USER` tokens for one guest; the authorization answers, including during the push, from another peer, and after the end.

**SQD-170, guest start and payment**

- The first step reads the peer's settings, fixes them on the charge, and refuses before the card page when a push is needed and the peer has no Tokens Receiver.
- The confirm pushes and waits as in [section 1](#1-the-push-before-the-start); the end reason `token_push_failed` and its words. The app's string follows with the others in SQD-172.
- Every end of a charge invalidates a pushed token as in [section 2](#2-the-end-of-a-charge), and the minute sweep covers what was missed.
- The two settings on the peer's page in the admin, with the sentence about what the peer receives.
- Proof:
  - hub peer by default: no START_SESSION before an accepted push; direct CPO by default: no push; both overrides;
  - a push refused, unanswered or failing sends no START_SESSION, releases the hold and owes the invalid push;
  - a cancel, a deadline or a second confirm during a slow push: at most one START_SESSION, and the token ends invalid at the peer;
  - a setting changed mid-charge changes nothing for that charge;
  - with `APP_USER` set, the push and START_SESSION carry `APP_USER`, and there is no automatic change of type;
  - nothing is pushed without a hold, and nothing in demo mode;
  - all payment tests.

## What this replaces

In Amendment 1: for hub peers, "not pushed" in summary point 1 and section 1, and the paragraph "Push before start: only if needed", including its switch that is off by default; the first row of its confirmations table; and the token bullet of SQD-169. In the design: for hub peers, "not pushed" in decision 4 and [Token type](README.md#token-type), and the sentence of [Server changes](README.md#what-changes-on-the-server) about the functions that skip a type. Where this page differs from either, this page governs.
