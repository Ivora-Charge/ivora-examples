# Guest charging, Amendment 1: the guest token and settlement modes

An amendment to the [guest charging design](README.md). It records one decision the owner has made (the guest token) and proposes the rules for another (how a guest charge that costs more than its hold is settled).

**Status: design only, waiting for the owner.** Nothing here is built: no page, route, migration or test uses these files. It is money code, so the owner accepts this amendment, and the owner merges every build. No build starts before that. Sample data only; every name, price and ID is invented.

Mockups: [what the guest sees](modes.html) and [the admin setting](settings.html), listed with the others in [`index.html`](index.html). Pictures are [at the end](#screens).

Contents: [Summary](#summary) · [Decisions](#decisions-for-the-owner) · [Guest token](#1-the-guest-token) · [The three modes](#2-the-three-settlement-modes) · [Session limit](#3-the-session-limit) · [What the guest agrees to](#4-what-the-guest-sees-and-agrees-to) · [Stripe](#5-stripe-objects-and-what-is-stored) · [When things go wrong](#6-when-things-go-wrong) · [Card blocks](#7-automatic-card-blocks-decision-12) · [Running cost](#8-hubs-that-do-not-report-the-running-cost) · [Settings](#9-the-settings-screen) · [Default mode](#10-the-default-mode) · [Changing the mode](#11-changing-the-mode) · [Builds and migration](#12-what-changes-in-the-builds) · [To verify](#13-to-verify-before-the-builds) · [Screens](#screens)

## Summary

1. **Guest token: decided.** Build to OCPI 2.2.1 now: a random one-time `AD_HOC_USER` token for each charge, `whitelist: NEVER`, sent in START_SESSION and not pushed. A "push before start" step is added only if a hub's QA refuses the token. The questions to the roaming hub become things to confirm on a first test charge, not blockers. The fail-closed real-time authorization rule stays.
2. **Decision 6 becomes an operator setting, "Settlement mode"**, with three values:
   - **Stop at the hold**: the accepted design. The guest never pays more than the hold; the server asks the charger to stop as the cost nears it. Works only where the running cost is reported.
   - **Charge the rest**: capture the hold, then charge the amount above it to the same card, once, when the bill arrives. The guest agrees to that and to the card being saved for it. If the second charge fails, the operator bears the difference.
   - **Cover the rest**: never charge more than the hold and never stop near it. The operator bears every amount above the hold.
3. **A session limit in every mode**: a multiple of the hold (default **3**, allowed **2 to 10**). The server asks the charger to stop before a guest session's cost reaches it, and after 24 hours in any case. No guest is charged more than it for one session.
4. **The mode and the limit are fixed when the charge starts**, on the payment row. A change in Settings applies to later charges only.
5. **What the operator bears is recorded** as a shortfall with a reason on the payment, and totalled in the admin.
6. **Recommended default: Charge the rest**, chosen once by the operator before guest charging can be switched on. Reasons and reservations are [below](#10-the-default-mode).

Everything the accepted design says that this amendment does not mention stays as it is: the guest principal, the two-step start, one START_SESSION, capture only from the start's own CDR, the limits, the link, retention, and guest charging off by default.

## Decisions for the owner

| #   | Decision                                         | Recommendation                                                                                                    | Alternative, and its cost                                                                                                       |
| --- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| A1  | Names of the modes                               | Stop at the hold (`stop_at_hold`), Charge the rest (`charge_rest`), Cover the rest (`cover_rest`)                 | Letters or "mode 1 to 3": shorter, but the admin and the audit log then need a legend.                                          |
| A2  | Session limit                                    | 3 times the hold by default; whole numbers 2 to 10; the stop is asked at 90% of it; 24 hours at most              | A lower default (2) loses less on a runaway session and cuts off more full charges of large batteries.                          |
| A3  | Default mode                                     | Charge the rest, preselected, and **saved once by the operator** before guest charging can be on                  | A silent default: one step less, but an operator then bears shortfalls, or saves cards, without having read what the mode does. |
| A4  | Second charge: how many tries                    | One. A refusal, or a bank that wants the customer, ends it: the operator bears the rest                           | Retry later, or email a payment link: collects a little more, and adds a debt-collection flow to a template.                    |
| A5  | A bill that arrives after the hold expired       | As today in every mode: nothing is charged, review `hold_expired`                                                 | In Charge the rest, charge the whole bill off-session: collects more, and goes beyond what the guest agreed to.                 |
| A6  | Refund across two charges                        | The admin gives one amount; the second charge is refunded first, then the captured hold                           | The admin picks the charge: more control, one more way to get it wrong.                                                         |
| A7  | Stop at the hold when only some operators report | Allowed, with a warning that names them; blocked only when no session at all reported a cost                      | Refuse guest starts at those operators' chargers: stricter, and a per-operator rule to build and explain.                       |
| A8  | The second charge as its own build               | Yes: one more pull request after SQD-170, merged before guest charging is switched on                             | Fold it into SQD-170: one ticket fewer, a larger money review.                                                                  |
| A9  | A guest hold different from the account hold     | No change to decision 5 now. Settings shows how many guest charges cost more than the hold; resize with that data | A separate guest list now: fewer second charges from day one, more refused cards, one more setting.                             |

## 1. The guest token

**Decided by the owner on 1 December 2026.** Decision 4 and the [Token type](README.md#token-type) section of the README are updated to match.

- Each guest charge gets its own token: type `AD_HOC_USER`, a random UID (a version 4 UUID, which fits OCPI's 36 characters), `whitelist: NEVER`, valid only while its charge is open.
- Nothing in the token comes from the guest: no email, no device, no card.
- It is sent inside START_SESSION. It is **not pushed** to anyone and **not listed** by the Tokens Sender.
- OCPI 2.2.1 allows this. From the [Commands](https://github.com/ocpi/ocpi/blob/release-2.2.1-bugfixes/mod_commands.asciidoc) module: the eMSP may use tokens that were not pushed through the Tokens module; the token of a START_SESSION must be authorised by the eMSP before it is sent (our hold is that authorisation); and for `AD_HOC_USER` and `APP_USER` the CPO must not ask for real-time authorization.
- **Fail closed, unchanged.** Real-time authorization answers `NOT_ALLOWED` for any guest token, with one exception: while that token's own start is open and its payment is held, it answers `ALLOWED` with that start's `authorization_reference`. An unknown token keeps today's answer.

**Push before start: only if needed.** If a hub's QA refuses an unpushed token, that hub gets a switch, off by default: the token is pushed to the hub's Tokens Receiver with `NEVER`, the start waits for the hub to accept it, and a push that fails ends the start and releases the hold. The token is pushed again as invalid when the charge ends. This step is not built until a hub asks for it.

**Confirmations, not blockers.** The five questions of the README are now checked on the first test charge with each hub. None of them holds up a build.

| What to confirm                                                             | If it is not so                                                                                                                    |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| START_SESSION with an unpushed `AD_HOC_USER` token is accepted              | Build "push before start" and switch it on for that hub.                                                                           |
| Nobody calls real-time authorization for the token during a start           | Nothing to build: the rule above already answers it.                                                                               |
| Sessions and CDRs come back with our `authorization_reference`              | Guest charging stays off for that hub: a guest charge is captured only from a CDR linked to its start.                             |
| Running sessions carry `total_cost`                                         | Stop at the hold is not offered. The server measures this itself: see [Running cost](#8-hubs-that-do-not-report-the-running-cost). |
| The contract has no rule against guest or ad-hoc users, or on token keeping | The deployer's to settle with its hub.                                                                                             |

## 2. The three settlement modes

In all three, the card step places the same hold as before, the charge is settled from the start's own CDR, and a bill at or under the hold is captured from the hold and the rest released. They differ only when the bill is above the hold.

Amounts are whole minor units of the hold's currency. **H** is the amount the card network authorised, **L** the session limit, **B** the bill (the CDR's total including VAT, as today).

| Rule                          | Stop at the hold                         | Charge the rest                                                  | Cover the rest              |
| ----------------------------- | ---------------------------------------- | ---------------------------------------------------------------- | --------------------------- |
| Stored as                     | `stop_at_hold`                           | `charge_rest`                                                    | `cover_rest`                |
| Stop near the hold            | Yes, at 90% of H, from the reported cost | No                                                               | No                          |
| Stop at the session limit     | Yes                                      | Yes                                                              | Yes                         |
| Card saved                    | No                                       | Yes, until the charge is settled, at most 7 days                 | No                          |
| Bill above the hold: captured | H                                        | H                                                                | H                           |
| Bill above the hold: then     | Nothing more is charged                  | One more charge of **min(B, L) − H** on the saved card           | Nothing more is charged     |
| The most a guest pays         | H                                        | L                                                                | H                           |
| What the operator bears       | B − H                                    | B − L if the bill passes the limit; the rest if the charge fails | B − H                       |
| Admin review                  | `cdr_above_hold`, as today               | Only when the second charge fails: `rest_not_charged`            | None: the operator chose it |
| Needs the running cost        | Yes                                      | No                                                               | No                          |

**Rules of the second charge (Charge the rest).**

1. It is made only after the capture of the hold has succeeded, and only when the bill is in the hold's currency. A payment that is under review for any other reason (currency, a dispute, a refused capture) gets no second charge.
2. Its amount is `min(B, L) − H`. It is never more than `L − H`, the amount the guest agreed to.
3. An amount under Stripe's minimum for the currency (0.50 EUR, 0.50 USD, 0.30 GBP; it depends on the account's settlement currency) cannot be charged. It is recorded as a shortfall and not reviewed.
4. **At most one second charge exists for a payment.** A row is reserved for it before Stripe is called, with a unique key on the payment, so a retry, a second CDR, a correction or a race between the listener and the sweep can never make another. A credit or second CDR goes to review as today.
5. It is tried once. Every Stripe write has an idempotency key from the command ID and the action, as today (`emsp:<command>:rest`).
6. When it ends, either way, the saved card is deleted.

**The shortfall** is the part of a bill that nobody was charged. `emsp_payments.shortfall_amount` already holds it for a bill above the hold. It gains a reason:

| Reason               | Meaning                                                                      | Reviewed      | Blocks the card |
| -------------------- | ---------------------------------------------------------------------------- | ------------- | --------------- |
| `above_hold`         | Stop at the hold: the bill passed the hold                                   | Yes, as today | Yes             |
| `covered`            | Cover the rest: the operator's choice                                        | No            | No              |
| `rest_refused`       | Charge the rest: the bank declined the second charge, or wanted the customer | Yes           | Yes             |
| `rest_below_minimum` | Charge the rest: the rest was too small to charge                            | No            | No              |
| `above_limit`        | Charge the rest: the bill passed the session limit; the part above it        | No            | No              |
| `hold_expired`       | Any mode: the bill came after the hold had gone                              | Yes, as today | No              |

When two apply (a bill above the limit whose second charge is also refused), the amount is the whole uncollected part and the reason is the one that is reviewed.

**In the admin.** Payments shows the shortfall and its reason on the payment, a filter "Borne by you", and a total for the period. Reconciliation's CSV gains the second charge and the shortfall as columns. Settings shows the last 30 days ([mockup](settings.html#current)).

## 3. The session limit

A hard ceiling for stuck and runaway sessions, in every mode.

- **Amount.** The operator sets a multiple of the hold: a whole number from **2 to 10**, default **3**. With a €25.00 hold that is €75.00, which a full charge of a large battery at a usual fast-charger price fits under. The amount is worked out at the start and stored on the payment, so a later change of the hold or the multiple does not move it.
- **Why not 1.** At 1 the limit is the hold, which is what Stop at the hold already does where the cost is reported.
- **When the stop is asked.** When the session's cost reaches **90% of the limit**, for the same reason as the stop near the hold: a charger takes time to stop and the last update is already old.
- **Which cost.** The cost the operator reports in the session, when it reports one. Otherwise an estimate from the session's energy and time at the price the guest was shown, which the charge already stores. The estimate is used only for this limit, never to stop a charge near its hold: it can be wrong where a tariff has parts the server cannot work out, and a wrong estimate should not cut short an ordinary charge.
- **Time.** A guest session is asked to stop **24 hours** after it started, whatever its cost. This is what stops a session that reports nothing at all.
- **A stop is a request.** The server sends STOP_SESSION with the reason `session_limit_reached`. If the session is still active 5 minutes later it asks again, three times in all, and then shows the session on Health as one that did not stop, for a person.
- **Money.** In Charge the rest the guest is charged at most the limit. Whatever a bill is above the limit, in any mode, the operator bears.

The driver sees [the stop](modes.html#limit) on the charge's page.

## 4. What the guest sees and agrees to

All of it is on screen before "Continue to card", in place of the Ceiling, Stop and Card rows of the README's [wording table](README.md#wording-before-the-card). The other rows (price, price time, hold, email, under the button) do not change. Amounts are examples for a €25.00 hold and a limit of 3.

### Stop at the hold

Unchanged from the accepted design ([mockup](start.html#ready)).

| Part    | Words                                                                                         |
| ------- | --------------------------------------------------------------------------------------------- |
| Ceiling | "You pay the operator's bill for this session, never more than €25.00. The rest is released." |
| Stop    | "We ask the charger to stop as the cost nears €25.00, where the operator reports it live."    |
| Card    | "Your card is not saved."                                                                     |

### Charge the rest

[Mockup](modes.html#rest). `{network}` is the deployer's name.

| Part          | Words                                                                                                                                                                                              |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bill          | "You pay the operator's bill for this session. Up to €25.00 it comes from the hold, and the rest of the hold is released."                                                                         |
| Later charge  | "If the bill is higher, we charge the amount above €25.00 to the same card when the bill arrives, usually within minutes. In total you pay never more than €75.00 for this session."               |
| Stop          | "We ask the charger to stop before the cost reaches €75.00."                                                                                                                                       |
| Card          | "Stripe saves your card for this network until this charge is settled, at most 7 days. Then it is deleted. It is used for nothing else."                                                           |
| **Agreement** | A box, not ticked: "I agree that {network} saves this card and may charge it once more, without asking me again, for the part of this session's bill above €25.00: at most €50.00, within 7 days." |
| Button        | "Continue to card" does nothing until the box is ticked; under it, "Tick the box to continue."                                                                                                     |

- The agreement names the four things Stripe's guidance asks a business to state before charging a saved card later: that the customer allows it, when and how often (once, within 7 days), how the amount is worked out (the bill above the hold, with a maximum), and what the card is used for (this session only).
- **Stored with the charge** as evidence: the version of the agreement text, the hold, the maximum later charge and the limit shown, and the time the box was ticked. They are kept with the payment.
- **On Stripe's page** ([mockup](modes.html#cardpage)) the message above the button says: "This places a €25.00 hold. If your session costs more, the amount above €25.00, at most €50.00, is charged to this card when the bill arrives." Stripe adds its own notice that the card is saved. We keep it.
- **On phones** the sheet's button stays "Hold €25.00". The agreement is on our screen before the sheet opens.
- **While charging** ([mockup](modes.html#over)): the cost so far, "€25.00 is held; the rest is charged to your card at the end", and the limit.
- **Receipt**: both charges and their total ([mockup](modes.html#two)), with "Your statement shows two charges for this session".

### Cover the rest

[Mockup](modes.html#cover).

| Part    | Words                                                                                         |
| ------- | --------------------------------------------------------------------------------------------- |
| Ceiling | "You pay the operator's bill for this session, never more than €25.00. The rest is released." |
| Stop    | "The network may stop a session that runs unusually long."                                    |
| Card    | "Your card is not saved."                                                                     |

The limit's amount is not shown here: it is not what the guest pays, and naming it would advertise how much a session can cost beyond the hold. The receipt of a bill above the hold says "You paid the €25.00 held. The network covers the rest" ([mockup](modes.html#covered)).

The deployer's terms and privacy notice must say the same as the mode in use. In Charge the rest that includes the later charge and the saved card. Checking consumer and card-scheme rules for its country is the deployer's job, as in the README.

## 5. Stripe objects and what is stored

**Stop at the hold and Cover the rest** use exactly what the accepted design uses: one manual-capture PaymentIntent for the hold, made on-session through Checkout or the PaymentSheet, with no Customer and no `setup_future_usage`. The two modes differ only on our side.

**Charge the rest** needs a Customer, a saved card and a second PaymentIntent. Checked against Stripe's documentation on 1 December 2026; what could not be read there is in [To verify](#13-to-verify-before-the-builds).

| Step                   | Hosted Checkout (web)                                                                                                                                    | PaymentSheet (phones)                                                                                                                             |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Customer               | `customer_creation: always`. Checkout makes the Customer when the session is confirmed, so an abandoned page leaves none                                 | The server makes a Customer first (key `emsp:<command>:customer`) and puts it on the PaymentIntent. A card step that ends with no hold deletes it |
| Saving the card        | `payment_intent_data[setup_future_usage]: off_session`, with `capture_method: manual` as before                                                          | `setup_future_usage: off_session` and `customer` on the PaymentIntent, `capture_method: manual` as before                                         |
| When it is saved       | Stripe attaches the card to the Customer once the payment is confirmed and the bank's check is done, that is, when the hold exists                       | The same                                                                                                                                          |
| Notice about saving    | Checkout shows its own. It can be hidden (`consent_collection.payment_method_reuse_agreement`), which moves the duty to word it to us: we do not hide it | Stripe's guide does not say what the sheet shows. Our own agreement screen does not depend on it                                                  |
| Our message            | `custom_text[submit]`, up to 1,200 characters                                                                                                            | The words on our screen and the button                                                                                                            |
| Email                  | The page asks for one and Stripe keeps it on the Customer until we delete the Customer. We still copy none                                               | None is collected by the sheet                                                                                                                    |
| Saved cards shown      | None: the Customer is new, and cards saved this way are not offered again by Checkout                                                                    | None: the sheet gets only the PaymentIntent's client secret, no customer session, so it lists no cards and offers no "save" box                   |
| What the confirm reads | The PaymentIntent's `customer` and `payment_method`, with the checks the accepted design lists                                                           | The same                                                                                                                                          |

Without a Customer the card is not attached to anything and cannot be charged later, which is why `customer_creation: always` is needed on the web.

**Saving a card for later charges makes the bank's check more likely at the card step**, because Stripe asks for it where the rules need it for a later charge without the customer. That is one more 3-D Secure screen for some guests in this mode, at a moment when they are present and can pass it.

**The second charge** is a new PaymentIntent: the rest as its amount, the hold's currency, the `customer` and `payment_method` read at the confirm, `off_session: true`, `confirm: true`, automatic capture, the same `payment_id` and `command_id` in its metadata with `kind: rest`, a description that names the place and date, and the idempotency key `emsp:<command>:rest`.

**Afterwards** the card is detached and the Customer deleted. Stripe says a detached card can never be used or attached again, and that deleting a Customer removes its card details. Charges, refunds and disputes of the two PaymentIntents are not affected.

**Stored by us**, all on the payment or beside it: the mode, the limit, the Customer's ID, the PaymentMethod's ID (the column exists), the second charge (amount, status, its PaymentIntent, Stripe's failure code), the shortfall and its reason, when the card was deleted, and the agreement record. Never the card number, its expiry or the email on Stripe's page.

**Webhook.** The listener already takes `payment_intent.*`, refund and dispute events. It must find a payment by the second PaymentIntent as well as by the first. The second charge's result is read from the call itself; `payment_intent.succeeded` and `payment_intent.payment_failed` back it up, so the endpoint's subscription is checked for both.

**Not used:** raising the hold (incremental authorization) stays off for guests, as decision 6's alternative. Stripe limits it to accounts on its interchange-plus pricing unless support enables it, and capturing above an authorisation is not something to build a default on.

## 6. When things go wrong

| Case                                         | Stop at the hold                                                                                                                                                           | Charge the rest                                                                                                                                                                                                                                                                                                                          | Cover the rest                  |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| **Declined at the card step**                | As accepted                                                                                                                                                                | As accepted. A Customer made for a phone's card step is deleted                                                                                                                                                                                                                                                                          | As accepted                     |
| **Second charge declined**                   | No second charge                                                                                                                                                           | It ends there. Shortfall `rest_refused`, review `rest_not_charged`, the card deleted and blocked from guest charging. The receipt says the rest was not charged ([mockup](modes.html#unpaid))                                                                                                                                            | No second charge                |
| **Second charge needs 3-D Secure**           | No second charge                                                                                                                                                           | The same as declined. The guest is not there, so nothing asks them. No email, no payment link, no retry                                                                                                                                                                                                                                  | No second charge                |
| **Stripe does not answer the second charge** | No second charge                                                                                                                                                           | The reserved row stays `pending`; the sweep sends it again with the same key. Once the key may have expired it first lists the Customer's PaymentIntents, which can only be this charge's, and never sends a second one                                                                                                                  | No second charge                |
| **Late CDR, hold still there**               | Settled when it comes, as today                                                                                                                                            | Settled when it comes: capture, then the second charge. The 7 days of the agreement are the life of the hold                                                                                                                                                                                                                             | Settled when it comes           |
| **Late CDR, hold gone**                      | Nothing charged, review `hold_expired`, as today                                                                                                                           | The same. The saved card is not charged for the whole bill: the guest agreed only to the part above the hold. The card was deleted when the hold expired                                                                                                                                                                                 | The same                        |
| **No CDR at all**                            | The hold expires, nothing is charged, as today                                                                                                                             | The same, and the card is deleted then                                                                                                                                                                                                                                                                                                   | The same                        |
| **No session after the start**               | Released after 30 minutes, as today                                                                                                                                        | The same, and the card is deleted then                                                                                                                                                                                                                                                                                                   | The same                        |
| **Hold expiry**                              | Stripe gives each hold's own deadline (`capture_before`), which the server already stores. For a card typed by the customer online it is 7 days on the four large networks | The same deadline also ends the saved card                                                                                                                                                                                                                                                                                               | As Stop at the hold             |
| **Refund**                                   | Against the one charge, as today                                                                                                                                           | The admin gives one amount, up to what both charges took less what was refunded. It is refunded from the second charge first, then from the captured hold: up to two Stripe refunds, each with its own row, key and status, since Stripe refunds a charge only up to its own amount. A request sent again resends only what is unsettled | As Stop at the hold             |
| **Dispute**                                  | Review `dispute`, card blocked, as accepted                                                                                                                                | Either charge can be disputed on its own, each with Stripe's fee. A dispute of either one puts the payment in review and blocks the card. A dispute that comes before the second charge cancels it. The agreement record, the price shown and the CDR are the evidence                                                                   | As Stop at the hold             |
| **Bill above the session limit**             | Shortfall `above_hold`                                                                                                                                                     | The guest pays the limit; the part above it is a shortfall `above_limit`                                                                                                                                                                                                                                                                 | Shortfall `covered`             |
| **A prepaid card with little on it**         | Bounded by the stop                                                                                                                                                        | Its second charge fails: the operator loses up to `L − H` once, and the card is blocked. Deployers who see this can refuse prepaid cards with a Radar rule on the card's funding type                                                                                                                                                    | The operator bears it by choice |

One rule covers the saved card: it is deleted as soon as the payment can take no second charge (settled, released, expired, or the second charge ended), and a daily pass in the existing cron job deletes any that is past its hold's deadline. Health shows a saved card that outlived its charge.

## 7. Automatic card blocks (decision 12)

Decision 12 stays, read per mode: **a card is blocked from guest charging when it leaves unpaid what its mode meant to collect, or when it disputes.**

| Event                                                     | Stop at the hold    | Charge the rest           | Cover the rest               |
| --------------------------------------------------------- | ------------------- | ------------------------- | ---------------------------- |
| A bill above the hold                                     | Blocks, as accepted | No: it is the normal case | No: the operator accepted it |
| The second charge refused, or the bank wants the customer | n/a                 | Blocks                    | n/a                          |
| A rest too small to charge, or a bill above the limit     | n/a                 | No: not the card's doing  | n/a                          |
| A dispute of any charge                                   | Blocks              | Blocks                    | Blocks                       |

Blocks are by the card's fingerprint hash, lifted by an admin, as in the README. Accounts are not affected.

## 8. Hubs that do not report the running cost

OCPI makes a session's `total_cost` optional and sets no rhythm for updates, so whether a guest's cost is known while charging depends on each operator and on the hub in between.

| Mode             | Without the running cost                                                                                                          |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Stop at the hold | **Does not work**: the server cannot tell when a charge nears the hold. This is the accepted design's residual risk, now explicit |
| Charge the rest  | Works. The session limit uses the estimate and the 24 hours                                                                       |
| Cover the rest   | Works. The same                                                                                                                   |

**The server measures it.** For every session, of accounts and guests alike, it records whether an update that came before the end carried a cost. Settings shows the last 30 days by operator ([mockup](settings.html#current)).

**What Settings does with it:**

- **No session in the last 30 days reported a cost**, or there has been no session yet: Stop at the hold cannot be chosen. The option says why ([mockup](settings.html#blocked)): "Not available: no session of the last 30 days reported its cost before the bill. Without it the server cannot tell when a charge nears the hold." A new deployment unlocks it by running one account charge.
- **Some operators report it and some do not:** Stop at the hold can be chosen, with a warning that names the operators that do not and says their guests charge without the stop, up to the session limit.
- **Stop at the hold is in use and the reports stop coming:** Health shows it and Settings warns. The mode is not switched automatically: a change of mode is a person's decision.

Under Stop at the hold, a single session that reports no cost still ends at the session limit, from the estimate, and its bill above the hold is a shortfall `above_hold`.

**On the charge's page**, a session without a reported cost shows energy and time, and the cost as "about €31.41 at the listed price", so nobody takes an estimate for the operator's figure.

## 9. The Settings screen

A new place in the admin, **Settings**, with one section for now: **Guest charging** ([mockup](settings.html#current)). The mockup is drawn with this folder's kit to fix the content and the words; the built screen takes the admin's own layout and sits under More.

- **Settlement mode**: three options, each with what it does for the guest and what the operator bears, in the words of the mockup.
- **Session limit**: the multiple, with the amounts it gives for each hold currency.
- **Running cost**: the evidence of [section 8](#8-hubs-that-do-not-report-the-running-cost).
- **Last 30 days**: guest charges, how many cost more than the hold, what was charged as a rest, and what the operator bore, by reason. This is the figure for sizing the hold.
- **Set elsewhere**: whether guest charging is on and the hold amounts, read-only. `GUEST_CHARGING` and `HOLD_AMOUNTS` stay environment settings, as accepted.

Rules:

- Only an admin whose role may refund may save it. Every save is audited with the old and new values.
- A save is a compare-and-set on the setting's revision, so two admins cannot overwrite each other unseen.
- A change of mode asks once more, in the words of what changes for money ([mockup](settings.html#change)).
- **Guest charging is not on until a mode has been saved once** ([mockup](settings.html#first)), whatever `GUEST_CHARGING` says. Setup's guest charging check says so.
- The setting lives in the database, so it holds across server instances and needs no redeploy.

## 10. The default mode

The proposal put to this design was Charge the rest as the default, with a hold sized so that a second charge is rare. **This design agrees with the default, with one condition and two reservations.**

**Why Charge the rest.**

- It is the only mode that gives a guest a full charge and the operator its money. With a €25.00 hold at the sample price, Stop at the hold ends a charge after about 31 kWh, and the driver must start, and be held for, a second one.
- It does not depend on the running cost, which the standard makes optional. Stop at the hold fails silently where the cost is missing; that was the accepted design's largest open risk.
- Cover the rest loses money on every long charge, to any card. It suits an operator who chooses it knowingly, not a default.

**The condition: no silent default (A3).** The mode is preselected, and an operator saves it once before guest charging can be on. A stranger who deploys this template should not start saving cards, or bearing shortfalls, without having read one screen.

**Reservation 1: it is the largest addition to the accepted design.** The accepted design's promise was "Your card is not saved". This mode saves one, for up to 7 days, and charges it with nobody present. That brings a Customer, a second PaymentIntent, a deletion duty, split refunds, two possible disputes for one session, an agreement whose wording matters, and a second line on the guest's bank statement that some will not recognise. It deserves its own review, hence A8.

**Reservation 2: sizing the hold is not settled by this amendment.** A second charge costs the operator a second card fee and is the likeliest thing a guest disputes, so it should be the exception. But the hold is `HOLD_AMOUNTS`, shared with accounts by decision 5, and a larger hold is refused by more cards. Decision 5 should not be changed on a guess. Settings shows the share of guest charges above the hold; an operator, or a later ticket for a separate guest hold, can act on real numbers (A9).

**Where Stop at the hold is the better choice:** a network whose operators all report the running cost, and that prefers holding no card and no Customer over full charges. It is the mode with the least data and the simplest promise.

## 11. Changing the mode

As proposed: **the mode is fixed at the start, on the payment row.**

- The first step of a guest start (`POST /api/v1/guest/charges`) reads the setting and writes the mode and the limit's amount on the payment it inserts. Everything later (the card step, the stops, settlement, the receipt) reads the payment, never the setting.
- The request carries the mode and the limit the guest was shown. If the setting changed in between, the server refuses with `settings_changed`, creates nothing, and the app shows the screen again. So what a guest agreed to is always what is applied.
- A replay of the same request ID gets the same charge with its original mode.
- A charge whose card page is open, or that is running, or that waits for its bill when the mode changes, finishes under its own mode. The confirm box in Settings says how many are running.
- Account payments have no mode: the column is empty and nothing changes for them.

## 12. What changes in the builds

The README's builds 2 to 5 are taken to be SQD-169 to SQD-172, in that order; build 1 (add a card on the web) is merged and is not affected. If the tickets are cut differently, the items move with their subject.

**SQD-169, guest foundations**

- No longer waits for the hub's answers.
- Token: `AD_HOC_USER` as decided, not pushed, not listed; the fail-closed authorization rule. No "push before start".
- The migration below, in full.
- The settings store: read, and save by compare-and-set with its audit row.
- Recording whether a session reported a cost before its end.
- Retention: deletion of saved cards and Customers in the daily pass.

**SQD-170, guest start and payment**

- The start reads the setting, refuses when none is saved, writes the mode and limit on the payment, and refuses `settings_changed`.
- The agreement record for Charge the rest; a start in that mode without it is refused.
- The card step by mode: Customer and `setup_future_usage` only for Charge the rest; the confirm reads and stores the Customer and the card.
- The stop near the hold only for Stop at the hold. The session limit in every mode: reported cost, estimate, 24 hours, the repeated stop.
- Settlement by mode, without the second charge: capture, shortfall and its reason, review only where the table says.
- Card blocks per [section 7](#7-automatic-card-blocks-decision-12).
- Demo card step: the same three modes.
- Proof: every row of the mode table and of [section 6](#6-when-things-go-wrong) that needs no second charge; a mode change mid-charge changes nothing for that charge; all payment tests.

**New build, after SQD-170 (A8): the second charge**

- The reserved row, the off-session PaymentIntent, its outcomes, the webhook lookup, the unknown-outcome retry, deleting the card.
- Refunds across two charges; disputes of either.
- Proof: one second charge at most under races between listener, sweep and webhook, and under a second CDR; decline, 3-D Secure demand, no answer, below the minimum, above the limit; a refund larger than the second charge; a dispute of each charge. Stripe is mocked in tests; the list in [section 13](#13-to-verify-before-the-builds) is run by hand in test mode.
- If A8 is refused, all of this is part of SQD-170.

**SQD-171, after the start, server side**

- Session and receipt answers carry the mode, the limit, both charges, the shortfall's guest-facing wording, and whether the cost shown is reported or an estimate.
- Stop reason `session_limit_reached`.
- Admin: Settings (the screen and its action), shortfall and second charge on a payment, the "Borne by you" filter and total, reconciliation columns, the split refund, Health entries for a session that did not stop, a saved card that outlived its charge, and Stop at the hold without reports.
- Receipt email: two charges, or the rest not charged.

**SQD-172, driver app**

- The confirm screen by mode, with the agreement box; the reload on `settings_changed`.
- The charge's page above the hold, the estimate label, the stop at the limit.
- The three receipts.
- Strings, docs (the deployer's terms must match the mode), the Setup check "a settlement mode is saved".
- Proof: web e2e in demo mode for each mode, accessibility, phone and desktop, light and dark.

**The migration** (planned for SQD-169; additive, service-only, named like the others). The README's line "`emsp_payments` is unchanged" no longer holds: it gains columns, all empty for account payments.

| Where                                        | What                                                                                                                                                     |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `emsp_guest_settings` (new, one row)         | `settlement_mode` (empty until chosen; one of the three), `limit_multiple` (2 to 10, default 3), `rev`, when and by whom it was saved                    |
| A function to save it                        | Compare-and-set on `rev`, with the audit row in the same transaction                                                                                     |
| `emsp_payments`, new columns                 | `settlement_mode`, `limit_amount`, `shortfall_reason`, `stripe_customer_id`, `card_deleted_at`. `shortfall_amount` and `payment_method_id` exist         |
| `emsp_payment_rest_charges` (new)            | Payment (unique: one per payment), amount, currency, status (`pending`, `succeeded`, `failed`), its PaymentIntent (unique), Stripe's failure code, times |
| Refunds                                      | Which charge a refund is against (`hold` by default, or `rest`)                                                                                          |
| `emsp_guest_charges` (in the same migration) | The mode and limit shown, the agreement's text version and time                                                                                          |
| Review reasons                               | `rest_not_charged` added wherever the list is constrained                                                                                                |
| Sessions                                     | When a cost was first seen in an update before the end                                                                                                   |

## 13. To verify before the builds

In Stripe test mode, by the owner or with the owner's keys, never in tests:

- Checkout in payment mode accepts manual capture together with `setup_future_usage: off_session` and `customer_creation: always`; the card is attached when the hold exists, before any capture.
- The words of Checkout's own notice about saving, next to our message.
- The PaymentSheet with a PaymentIntent that has a Customer and `setup_future_usage` but no customer session: that it lists no saved cards, and what it says about saving.
- An off-session PaymentIntent that is declined, and one whose card demands authentication: the HTTP status, the PaymentIntent's status and the error code. Stripe's pages read for this amendment describe `off_session` but not these answers; they are expected to be a refused request with a code that says authentication is required, and the build must not guess.
- That the endpoint receives `payment_intent.succeeded` and `payment_intent.payment_failed` for the second charge.
- A partial refund of each of the two charges, and a dispute of the second.
- Deleting the Customer after the second charge leaves both charges refundable.

Also, with the roaming hub, the confirmations of [section 1](#1-the-guest-token).

## Screens

Phone (390 wide) and desktop (1280). All states are in both themes in the HTML files.

| Screen                                           | Phone                                                                                             | Desktop                                                                                              |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| [Charge the rest: agree](modes.html#rest), light | ![Agreeing to a later charge, phone, light](screens/modes-rest-phone-light.png)                   | ![Agreeing to a later charge, desktop, light](screens/modes-rest-desktop-light.png)                  |
| [Charge the rest: agree](modes.html#rest), dark  | ![Agreeing to a later charge, phone, dark](screens/modes-rest-phone-dark.png)                     | ![Agreeing to a later charge, desktop, dark](screens/modes-rest-desktop-dark.png)                    |
| [Card page](modes.html#cardpage)                 | ![Drawing of the card page when the card is saved, phone](screens/modes-cardpage-phone-light.png) | ![Drawing of the card page when the card is saved, desktop](screens/modes-cardpage-desktop-dark.png) |
| [Above the hold](modes.html#over)                | ![A charge above its hold, phone](screens/modes-over-phone-dark.png)                              | ![A charge above its hold, desktop](screens/modes-over-desktop-light.png)                            |
| [Stopped at the limit](modes.html#limit)         | ![Stopped at the session limit, phone](screens/modes-limit-phone-light.png)                       | ![Stopped at the session limit, desktop](screens/modes-limit-desktop-dark.png)                       |
| [Receipt: two charges](modes.html#two)           | ![Receipt with two charges, phone](screens/modes-two-phone-dark.png)                              | ![Receipt with two charges, desktop](screens/modes-two-desktop-light.png)                            |
| [Receipt: rest not charged](modes.html#unpaid)   | ![Receipt, the rest not charged, phone](screens/modes-unpaid-phone-light.png)                     | ![Receipt, the rest not charged, desktop](screens/modes-unpaid-desktop-dark.png)                     |
| [Cover the rest: confirm](modes.html#cover)      | ![Confirm and pay, Cover the rest, phone](screens/modes-cover-phone-dark.png)                     | ![Confirm and pay, Cover the rest, desktop](screens/modes-cover-desktop-light.png)                   |
| [Receipt: rest covered](modes.html#covered)      | ![Receipt, the rest covered, phone](screens/modes-covered-phone-light.png)                        | ![Receipt, the rest covered, desktop](screens/modes-covered-desktop-dark.png)                        |
| [Settings](settings.html#current), light         | ![Guest charging settings, phone, light](screens/settings-current-phone-light.png)                | ![Guest charging settings, desktop, light](screens/settings-current-desktop-light.png)               |
| [Settings](settings.html#current), dark          | ![Guest charging settings, phone, dark](screens/settings-current-phone-dark.png)                  | ![Guest charging settings, desktop, dark](screens/settings-current-desktop-dark.png)                 |
| [No running cost](settings.html#blocked)         | ![Stop at the hold not available, phone](screens/settings-blocked-phone-light.png)                | ![Stop at the hold not available, desktop](screens/settings-blocked-desktop-dark.png)                |
| [Changing the mode](settings.html#change)        | ![Confirming a change of mode, phone](screens/settings-change-phone-dark.png)                     | ![Confirming a change of mode, desktop](screens/settings-change-desktop-light.png)                   |
| [Not chosen yet](settings.html#first)            | ![No mode saved yet, phone](screens/settings-first-phone-light.png)                               | ![No mode saved yet, desktop](screens/settings-first-desktop-dark.png)                               |

The mockups are built, checked and photographed as the [README](README.md#rebuilding) says.
