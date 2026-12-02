# eMSP Starter: availability and price history, design brief and mockups

The server keeps what its CPO and hub peers already send about charger status and tariffs **over time**, and uses it for three hints its own drivers see: when the price changed, when a charger is usually busy, and which nearby chargers are likely to be free.

**Status: design only, waiting for the owner.** Nothing here is part of the shipped app: no page, route, migration or test uses these files, and none of what is described is built. It adds a migration and a permission setting, so the owner agrees it, and builds are filed only after that. Sample data only; every name, address, price and ID is invented.

The design follows the repository's [neutrality policy](../../../docs/neutrality.md): standard OCPI only, stored in the deployer's own database, used by the deployer's own app. Nothing leaves the deployment.

Open [`index.html`](index.html) in a browser. Each screen is one self-contained file that asks the network for nothing, so it opens offline, from a phone or a file share. Keep the five `.html` files in one folder. The dark strip at the top is the mockup's own control (states, light and dark) and is not part of the design.

Contents: [Summary](#summary) · [Decisions](#decisions-for-the-owner) · [Today](#what-the-server-does-today) · [Data model](#data-model) · [Write path](#write-path) · [Roll-ups and retention](#roll-ups-and-the-retention-job) · [Driver uses](#driver-facing-uses) · [Honest hints](#enough-history-and-honest-hints) · [Guard rails](#data-use-guard-rails) · [For operators](#for-operators-check-your-hub-and-cpo-terms-first) · [Cost and scale](#cost-and-scale) · [Out of scope](#out-of-scope) · [Test data](#test-data-and-environments) · [Builds](#proposed-builds) · [Open questions](#open-questions) · [Screens](#screens)

## Summary

1. **A history store beside the cache.** Today the server holds only the latest copy of each location and tariff. The store adds every EVSE status change and every tariff version, each with its source peer and party, how it arrived (push or pull) and when we received it.
2. **Written by the database, in the same statement as the cache.** A trigger on the two cache tables records the difference, so pushes, pulls and admin actions are all covered by one rule and no TypeScript path can forget it.
3. **Three driver-facing uses, in this order:** price changes and price history; typical busy hours on the charger page; "Likely free first" in search. Price ships first because it is exact, small and useful from the first recorded change. The other two are statistics and need weeks of history.
4. **A hint is shown only when it can be defended.** At least 4 observed weeks of the last 8 for that weekday and hour, wording that says "usually", and two labels whose thresholds hold without assuming chargers fill up independently. In between, the app says nothing.
5. **Restrictive by default.** Recording is off until an admin turns it on. Each peer's permitted use is **Drivers only** unless a named admin marks otherwise. No export, no admin view, no download and no API of the history exists beyond the three driver reads, which need a signed-in driver.
6. **Deleted with the relationship.** Unregistering a peer, removing a hub's party, setting a peer to **No history** or an admin's request deletes that source's history; hints for it stop at once.
7. **About 23 KB per EVSE** at the default retention, and two small row writes for each status change. A per-peer **pull frequency** replaces today's "every peer on every run", which also shortens the per-minute sweep.
8. **Nothing that identifies a driver** is stored. "Your last visit" is remembered on the driver's own device.

## Decisions for the owner

Each has a recommendation; the mockups show the recommended answer.

| #   | Decision                          | Recommendation                                                                                                                                  | Alternative, and its cost                                                                                                               |
| --- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Recording after an upgrade        | **Off** until an admin turns it on, after reading the terms notice                                                                              | On for everyone: hints sooner, but a deployment would start storing peer data nobody decided to store.                                  |
| 2   | Values of a peer's permitted use  | `drivers_only` (the default), `none`, `wider`                                                                                                   | Two values, without `none`: an operator whose agreement forbids keeping history could then only leave the whole feature off.            |
| 3   | What `wider` unlocks              | **Nothing in this version.** The mark, who set it and when are recorded, and one guard reads it; no export or download is built                 | Build an admin download for `wider` peers now ([build 6](#proposed-builds)): more code that can leak, for a need nobody has stated.     |
| 4   | Who gets the history-based reads  | **Signed-in drivers only**                                                                                                                      | Everyone, as the location search is today: the public API would then hand typical occupancy to anyone who asks, which is publishing it. |
| 5   | What ships first                  | Price changes and price history, then typical busy hours, then search order                                                                     | Busy hours first: the more visible feature, but nothing can be shown for the first 4 weeks.                                             |
| 6   | Where "your last visit" is kept   | On the driver's device                                                                                                                          | On the server, per account: follows the driver across devices, but it is a record of where a person looked.                             |
| 7   | How fine the numbers are          | Four levels in the chart and two labels; no percentages, no counts                                                                              | "Typically 2 of 4 free": more useful, and close to handing out the roll-up itself.                                                      |
| 8   | History needed before a hint      | 4 observed weeks of the last 8, per weekday and hour; nothing for a charger's first 28 days                                                     | 2 weeks: hints a fortnight sooner, and one unusual week decides them.                                                                   |
| 9   | Search order                      | A sort the driver chooses ("Likely free first"); the default order does not change                                                              | Make it the default: every search is reordered by a statistic, and places without history are judged against places with it.            |
| 10  | Retention defaults                | Status changes 7 days, roll-ups 8 weeks, price versions 24 months                                                                               | Longer raw history (up to 90 days): up to six times the storage, for no driver feature.                                                 |
| 11  | Pull frequency of a new peer      | Statuses and locations every 15 minutes, tariffs every 60; peers registered before the change keep today's "every run" until an admin sets them | Leave every peer on "every run": no admin work, and a hub with many parties keeps getting hundreds of requests a minute.                |
| 12  | The cache of an unregistered peer | Out of this design: its history is deleted; its last locations and tariffs stay stored and unshown, as today ([open question](#open-questions)) | Delete the cache too: tidier, but it changes what unregistering does today.                                                             |

## What the server does today

| Fact                                                                                                                                                             | Where (`server/`)                                             | What it means here                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| One row per location (its EVSEs and connectors inside one JSON object) and one per tariff, per peer and party. A change overwrites the row                       | `supabase/migrations/202610210003_ocpi_locations_tariffs.sql` | There is no history at all: the previous status and the previous price are gone                       |
| Pushes: `PUT` and `PATCH` of a location, EVSE or connector, `PUT`, `PATCH` and `DELETE` of a tariff, each a compare-and-swap write of the row                    | `lib/locations/receiver.ts`                                   | A status push already rewrites the whole location row                                                 |
| Pulls: pages of 100 stored by `emsp_ocpi_save_locations` and `emsp_ocpi_save_tariffs`; a completed full pull removes what it did not see                         | `lib/locations/sync.ts`                                       | A pull sees the status at the time of the pull, not each change                                       |
| Every run of the scheduled job pulls **every** registered peer, and behind a hub every trusted party, for tariffs, locations, sessions and CDRs                  | `app/api/cron/ocpi-sync/route.ts`, `syncAllPeers`             | With the every-minute schedule that live payments need, that is four requests a minute for each party |
| The scheduled job runs tokens, command timeouts, the pulls and then the payment sweep, one after another, inside one request of at most 300 seconds              | `app/api/cron/ocpi-sync/route.ts`                             | Anything slow before the payment sweep delays it; holds are refused when it is 5 minutes late         |
| The location search and the location read are public: any origin may read them, 120 a minute per client                                                          | `lib/locations/api.ts`                                        | Whatever is added to those answers is published                                                       |
| Search results are ordered nearest first; an unflagged search must answer byte for byte as before (a golden test)                                                | `lib/locations/search.ts`                                     | A new order has to be asked for                                                                       |
| Unregistering marks the peer `unregistered` and revokes its tokens. Its cached rows stay, unshown. Removing a hub's party deletes that party's cached rows       | `lib/ocpi/handshake.ts`, `app/admin/peers/actions.ts`         | Deleting history on unregister is new behaviour                                                       |
| Admin changes that must not half-happen are one database function with the audit entry inside it (`emsp_ocpi_hub_set_push_mode`); admins are `admin` or `viewer` | `supabase/migrations/202611250001_hub_push_switch.sql`        | The permitted-use setting follows the same pattern                                                    |

## Data model

Ten tables, all `emsp_history_*`, all service-only under the [10-30 rule](../../../docs/conventions.md#supabase-and-the-10-30-rule): row level security on, nothing granted to `anon` or `authenticated`. An outline for the build, not a contract.

| Table                 | One row per                                     | Holds                                                                                                                                                                                            |
| --------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `…_settings`          | deployment (a single row)                       | `enabled` (false), the three retention numbers, who last changed them and when, the job's lease and its last error                                                                               |
| `…_use`               | peer and party (an empty party: the peer)       | `permitted_use` (`none`, `drivers_only`, `wider`), `set_by`, `set_at`, and for `wider` the `basis` the admin typed. **No row means `drivers_only`**                                              |
| `…_evses`             | EVSE of a party                                 | A short numeric `id` the other tables point at; `peer_id`, `country_code`, `party_id`, `location_id`, `evse_uid`; the location's time zone; first seen; last recorded status; folded-through day |
| `…_status_changes`    | status change of an EVSE                        | `evse_ref`, `status`, `changed_at`, `source_at` (the EVSE's `last_updated` as sent), `received_at` (our clock), `source` (`push`, `pull`, `baseline`)                                            |
| `…_connector_tariffs` | change of a connector's `tariff_ids`            | `evse_ref`, `connector_id`, `tariff_ids`, `received_at`, `source`, `ended_at`                                                                                                                    |
| `…_tariff_versions`   | version of a tariff                             | `peer_id`, `country_code`, `party_id`, `tariff_id`, `price_hash`, `data` (the validated Tariff), `source_at`, `received_at`, `source`, `ended_at`, `end_reason`                                  |
| `…_coverage`          | stretch of time a party's statuses were current | `peer_id`, `country_code`, `party_id`, `from_at`, `until_at`                                                                                                                                     |
| `…_evse_days`         | EVSE and local day                              | `free_min` and `busy_min`, each 24 numbers (minutes of each clock hour), and whether that day's statuses were fine-grained                                                                       |
| `…_evse_profile`      | EVSE and weekday                                | The same two arrays summed over the roll-up window, and `weeks`: for each hour, how many of those days were observed                                                                             |
| `…_deletions`         | deletion asked for                              | Scope (a peer, or one party of it), reason, who asked and when, when it finished, rows removed                                                                                                   |

**Per location, EVSE and connector.** OCPI 2.2.1 gives a status to the EVSE, not to the connector or the location, so status history is per EVSE; a location's or place's figure is worked out from its EVSEs when it is read. Tariffs hang on connectors through `tariff_ids`, so price history is per connector: the versions of its tariffs, and the changes of which tariffs it names.

**Three times, never mixed.** `source_at` is the sender's clock and is kept as sent. `received_at` is ours. `changed_at`, the one the roll-ups use, is `source_at` held between the EVSE's previous change and `received_at`, so a sender's wrong clock can neither reorder changes nor place one in the future.

**Status groups.** Free: `AVAILABLE`. Busy: `CHARGING`, `RESERVED`, `BLOCKED`. Everything else (`INOPERATIVE`, `OUTOFORDER`, `PLANNED`, `REMOVED`, `UNKNOWN`) is neither: time out of service is left out of the figures, never counted as free or as busy.

**What counts as a price change.** `price_hash` is a hash of the tariff's price content in a fixed order: currency, type, elements with their restrictions, minimum and maximum price, start and end. `last_updated`, texts and links are not in it. A tariff sent again with the same prices makes no new version.

**No driver.** No table has a driver, token, session, CDR or client address column, and nothing joins the history to one.

## Write path

**One writer: triggers on the cache tables.** `emsp_ocpi_locations` and `emsp_ocpi_tariffs` each get an `after insert or update or delete` row trigger. Every way data arrives already ends in a write to one of those rows, so one rule covers them all, in the same transaction as the cache write:

| Arrives by                                    | Cache write today                                    | What the trigger records                                                                               |
| --------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Push of a location, EVSE or connector         | Compare-and-swap update of the location row          | A status change for each EVSE whose status differs; a row for each connector whose `tariff_ids` differ |
| Push of a tariff (`PUT`, `PATCH`)             | Compare-and-swap update of the tariff row            | A new version when `price_hash` differs; the open version is closed                                    |
| Push of a tariff `DELETE`                     | Delete of the row                                    | The open version is closed, `end_reason: deleted`                                                      |
| Pull page                                     | `emsp_ocpi_save_locations`, `emsp_ocpi_save_tariffs` | The same differences, `source: pull`                                                                   |
| A completed full pull removing unseen objects | Delete of the rows                                   | EVSEs marked gone; open versions closed, `end_reason: not_listed`                                      |
| Admin removes a hub's party                   | Delete of that party's rows                          | Nothing: the party's history is [deleted](#deletion)                                                   |

- **Fast when nothing changed.** The trigger first compares the old and new `evses` (or price hash); equal means it returns. A pull that re-sends unchanged locations costs one comparison a row.
- **Push or pull.** The two page functions set a transaction-local flag that the trigger reads; everything else is a push. The new migration replaces those two functions with the same body plus that one line.
- **A new EVSE** gets its row in `…_evses` and a first status. An EVSE whose status never changes would otherwise never appear, so turning recording on (and trusting a new party) also queues a **baseline**: one `baseline` row for each EVSE in the cache and a first version of each tariff, written by the job in batches, timed at the moment of writing rather than at the EVSE's `last_updated`, which we did not observe.
- **Only what drivers can see.** A location with `publish: false` is not recorded.
- **Recording never fails a push.** A CPO does not resend a push we acknowledged, so the trigger catches its own errors, notes the last one in `…_settings` and lets the cache write commit. The cost is a savepoint for each cache write.
- **Off means inert.** With `enabled` false, or a peer set to `none`, or a deletion pending for that source, the trigger reads one small row and returns.
- **Demo mode** has no database: the in-memory store gets a generated sample history for the mock CPO's sites, labelled as demo, so the three features can be seen with `npm run dev`. Nothing is pulled.

**A pull sees less than a push.** A status pull every 15 minutes misses a charge that starts and ends between two pulls, and dates what it does see by the EVSE's `last_updated`. That is good enough for an hourly picture and not for more, which is why [a hint needs a minimum resolution](#enough-history-and-honest-hints). Some hubs push neither tariffs nor a notice that one changed: for those peers a price version is first seen at the next tariff pull, and its date means "by this day", not "on this day". The [pull frequency](#pull-frequency-per-peer) sets how late that can be.

## Roll-ups and the retention job

One job, `history`, added to the scheduled route **after** the payment sweep. It takes a lease in `…_settings` (a second run that overlaps does nothing), works in batches and stops after 10 seconds; what is left waits for the next run. Each step is one database function.

1. **Delete** what was [asked for](#deletion), 500 EVSEs (with everything that hangs on them) at a time.
2. **Baseline** new sources, 5,000 EVSEs at a time.
3. **Fold** finished days. An EVSE's local day is folded an hour after it ends in the location's time zone: from the status carried into the day and the day's changes, the minutes of each clock hour spent free and busy, written as one `…_evse_days` row. Then that weekday's `…_evse_profile` row is rebuilt from the day rows still in the window. On a day with a clock change, the repeated hour adds to its slot and the skipped hour stays empty.
4. **Expire** by the retention settings.

**Coverage.** A status is only as good as our last look. When a pull of a party's locations completes, its coverage is extended to two pull intervals after the pull started (at least 10 minutes; where no frequency is set, the time since the previous completed pull stands in for the interval, up to 24 hours); a gap opens when pulls stop. The fold counts only minutes inside coverage, so an outage, a failing peer or a paused schedule leaves an hour **unobserved** rather than filling it with the last status we happened to hold. For a peer that pushes statuses and is pulled once an hour, coverage is continuous and the pushes give the detail; for a peer that only answers pulls, the pull interval is the detail.

**Retention settings**, in the admin ([mockup](settings.html#on)), stored in `…_settings`, changed through one function that writes the audit entry:

| What                                     | Default                          | Range          | Why this default                                                                                         |
| ---------------------------------------- | -------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------- |
| Status changes (raw)                     | 7 days                           | 2 to 90 days   | No driver feature reads them once folded. A week leaves room to fold again after a fault                 |
| Roll-ups by hour and weekday             | 8 weeks                          | 4 to 26 weeks  | The window the chart is drawn from: long enough for 4 observed weeks, short enough to follow a new habit |
| Price versions and connector tariff rows | 24 months                        | 1 to 36 months | Small, and a year-on-year comparison needs more than 12                                                  |
| Versions of one tariff                   | 200                              | fixed          | Bounds a tariff that changes every hour; the oldest go first                                             |
| Coverage rows, finished deletions        | As the roll-up window; 12 months | fixed          | A finished deletion row is the proof it happened; it holds counts only                                   |

An EVSE that is gone keeps its rows until they age out. Shortening a setting deletes down to the new limit on the next runs. Turning recording off stops new rows; what is stored ages out, or goes at once with **Delete all history** beside the switch.

## Driver-facing uses

All three read through one module, need a signed-in driver ([decision 4](#decisions-for-the-owner)) and answer `Cache-Control: private, no-store`.

### 1. Price changes and price history (ships first)

- The public location read gains one field per connector: `price.version`, a short hash of the price it shows now. It says nothing about the past.
- **"Price changed since your last visit"** ([mockup](price.html#changed)) is worked out **on the device**. The app remembers, for up to 300 chargers, the version it last showed, its one-line summary and the day. When the version differs, the page says so and shows the remembered line: "On 3 Nov it was €0.5900 per kWh". The server is told nothing and keeps no visit. It works signed out and offline, and it also catches a tariff the operator announced ahead with a start date, which changes the price without any new push.
- "Was" is shown as a single figure only when both prices are one energy rate in one currency. Otherwise the line says the price has several parts and points to the history ([mockup](price.html#parts)); the app never calls a price "higher" or "lower".
- **Price history** ([mockup](price.html#history)): `GET /api/v1/locations/{id}/price-history?evse_uid=&connector_id=`, for a signed-in driver. At most the last 10 versions within the retention, each with the days it applied from and to and the same display price the app shows today (`lib/locations/pricing.ts`), so history and "price now" can never be formatted differently.
- **Dates are honest about their source**: "first listed" is the day this server first saw the price. For a pulled version the tariff's own `last_updated` is used when it lies between the two pulls, else the day of the pull.
- Rates by time of day are parts of one tariff, not changes. A connector whose price changed more than 8 times in 30 days gets "This price changes often" instead of a "changed" flag that would always be on ([mockup](price.html#often)).

**Why first:** it is exact rather than statistical, it needs one recorded version rather than weeks of roll-ups, it works for peers that only answer pulls, and it costs megabytes. It also proves the store, the guard rails and deletion on the smallest data.

### 2. Typical busy hours on the charger page (second)

- `GET /api/v1/locations/{id}/typical?ids=` for the place's member locations: seven weekdays of 24 **levels**, 0 to 3 or "unknown", and, for the current hour only, at most one label with the hours it holds for.
- The page ([mockup](charger.html#busy)) shows the chart for today, the other weekdays behind seven buttons, and the label above it. The live list of chargers stays above the chart: what is free now is a fact, the chart is a habit.
- The chart's level is the average share of the place's chargers that are free in that hour. The labels are stricter, [below](#enough-history-and-honest-hints).

### 3. "Likely free first" in search (last)

- `sort=likely_free` on the grouped search, for a signed-in driver ([mockup](search.html#likely)). Without the parameter the answer is byte for byte today's.
- **Live status counts before habit, and distance before both.** Places are first put in distance bands (under 1 km, 1 to 2, 2 to 5, 5 to 10, 10 to 20, beyond). Inside a band the order is: free now and not usually busy; free now but usually busy at this hour; none free now but usually free; none free now and nothing known; none free now and usually busy. Then nearest first.
- A place with no history, or from a peer set to `none`, is never ranked below one with history for that reason alone: it is ordered by its live status.
- The rule is the same for every operator and peer. Nothing about who runs a charger enters the order.
- Each moved result shows the label that moved it.

**Why last:** it changes what a driver sees first, on the strength of a statistic, for every place at once. It should follow a few weeks of the charger page showing the same labels where a driver can judge them.

## Enough history and honest hints

| Rule                     | Value                                                                                                                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An observed hour         | At least 45 minutes of that clock hour inside coverage and in service                                                                                                                 |
| A slot that may be drawn | For that EVSE, weekday and hour: at least **4 observed weeks of the last 8**. Otherwise the bar is hatched ([mockup](charger.html#partial))                                           |
| A charger's first hints  | Not before 28 days after its first recorded status                                                                                                                                    |
| The chart                | Shown when at least half the hours of the chosen day can be drawn; otherwise the section is absent ([mockup](charger.html#none))                                                      |
| Resolution               | Roll-up days count only when that party's statuses came by push, or by pulls at most 15 minutes apart. A peer pulled once an hour with no pushes gets price history and no busy hours |
| Freshness                | No hint for an EVSE whose last folded day is more than 3 days old: a stalled job or a silent peer makes hints disappear, not go stale                                                 |
| Out of service           | An EVSE that is out of service now is left out of the place's figure                                                                                                                  |

**Two labels, and silence between them.** For a place, let _p_ be each in-service charger's share of that hour spent free.

- **"Usually busy at this time"** only when every in-service charger has a drawable slot and the shares add up to 0.3 or less. Then the chance that any charger is free is at most 30%, whatever the chargers do together.
- **"Usually free at this time"** only when one charger alone is free at least 80% of that hour. Then the chance that any is free is at least 80%.
- Anything else gets no label ([mockup](charger.html#mixed)).

Both thresholds follow from the per-charger figures alone. The tempting shortcut, multiplying the chargers' busy shares, assumes they fill independently; they do not (a rush hour fills them together), and the shortcut would then call a place free when it is not. The price of being safe is that large sites rarely get "usually busy". The design errs towards saying nothing.

**Other ways a hint could mislead, and the answer:**

| Risk                                        | Answer                                                                                                            |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Read as a promise or a reservation          | Always "usually" or "typical", with "A pattern, not a promise" and the weeks it is based on, on the same screen   |
| Contradicts what is free now                | The live list is above the chart, and in search live status always orders before habit                            |
| A site that changed (chargers added, moved) | A new EVSE has no slots for 4 weeks, so "usually busy" cannot be said for the place until it does                 |
| Public holidays, events, roadworks          | Not modelled. An 8-week window and the word "usually" are the answer; a forecast is [out of scope](#out-of-scope) |
| A week of outage read as "free"             | Out-of-service time and time outside coverage are in neither figure                                               |
| Precision that is not there                 | Four levels and two labels: no percentage, no count of free chargers                                              |
| An operator shown as worse than it is       | No score, rank or "often out of service" is derived, and the order rule ignores who operates a charger            |
| A price "changed" that did not              | Compared by price content, never by `last_updated`; the old price is shown beside the new one                     |

## Data-use guard rails

Roaming agreements commonly limit what an eMSP receives to serving its own drivers. Status history in particular describes every driver who used a charger, not only this network's. So the limits are settings and code paths of their own, and the default is the restrictive one at every step.

### Permitted use, per peer

| Value                    | Recorded | Driver hints | Anything else                                                                                     |
| ------------------------ | -------- | ------------ | ------------------------------------------------------------------------------------------------- |
| `drivers_only` (default) | Yes      | Yes          | No                                                                                                |
| `none`                   | No       | No           | No. Setting it deletes what is stored from that source                                            |
| `wider`                  | Yes      | Yes          | Nothing in this version ([decision 3](#decisions-for-the-owner)); the mark is there to be checked |

- **Default without a row.** A peer or party with no row in `…_use` is `drivers_only`, so a new peer, a failed write and a restored backup all land on the default. A read that cannot determine the use answers no history.
- **Per peer, and per party behind a hub.** A hub's page sets the use for all its trusted parties and may set one party differently ([mockup](settings.html#on)). A party's own row wins over its hub's.
- **Marking `wider`** ([mockup](settings.html#wider)) needs an admin signed in by email with the `admin` role, a typed basis (the document and clause) and a ticked confirmation. The shared admin secret has no name to record, so it can make a peer more restrictive and never less. `emsp_history_set_use` writes the row and the audit entry (`history.use_set`: peer, party, old and new value, basis, actor) in one transaction: `set_by` and `set_at` cannot be missing.
- **The mark does not outlive the relationship.** Unregistering a peer deletes its rows in `…_use`; registered again, it starts at `drivers_only`.

### No export, API or download

- **One door.** `lib/history/` is the only module that reads the tables, and it exports three functions: the price history of a connector, the typical levels of a place, the labels for a search page. There is no general query. A test fails when any file outside that module names a history table or function, or when a route other than the three calls it (the pattern of `tests/self-contained.test.ts`).
- **What the three reads give out** is one place or one page at a time, coarse by design ([decision 7](#decisions-for-the-owner)), to a signed-in driver only, at most 30 history reads a minute and 600 a day for each driver, beside the existing per-client limit.
- **The admin sees counts, not content** ([mockup](settings.html#on)): rows per table, size, the job's last run, a pending deletion. No table, chart, CSV or JSON of the history, raw or rolled up, anywhere in the admin, in reconciliation, in problem reports, in emails or in logs (logs carry counts and IDs of ours).
- **The database** grants the tables to the service role only, so the Data API serves none of them.
- **`wider` is checked in one place** (`historyUse(peer, party)`), which any export a fork adds has to call. This version ships no caller.

### Deletion

| When                                                                                                              | What goes                                                                          |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| A peer is unregistered, by us or by the peer                                                                      | All history of that peer, and its permitted-use rows                               |
| A hub's party is removed from the trusted list                                                                    | All history of that party                                                          |
| A peer or party is set to `none`                                                                                  | All history of that source                                                         |
| An admin presses **Delete this peer's history**, for example at a peer's request ([mockup](settings.html#delete)) | All history of that source; recording carries on unless the admin also sets `none` |
| **Delete all history** beside the switch                                                                          | Everything but `…_settings`, `…_use` and finished deletion rows                    |

- **Asked for in the same statement.** A trigger on `emsp_ocpi_peers` writes the `…_deletions` row when the status becomes `unregistered` or a trusted party leaves `hub_parties`, as the party-claims trigger does today. No code path can unregister a peer and forget its history.
- **Hints stop at once.** From that row on, the three reads skip the source and the write trigger records nothing for it.
- **Removed in steps** by the job, then the deletion row is marked done and the audit log gets `history.deleted` with the scope, the reason, who asked and the row counts ([mockup](settings.html#deleting)). A source cannot be recorded again until its deletion has finished.
- **Backups are the operator's.** A database backup taken before a deletion still holds the rows until it expires. The operator section below says so.

### What a fork should keep

The guard rails are the part of this feature that should survive rebranding: the default, the single door and the deletion triggers are in the database and in tests so that removing one is a visible change, not an accident.

## For operators: check your hub and CPO terms first

This section goes, as written, into `server/README.md` with build 2, and its first two sentences onto the settings page.

> **Before you turn recording on, read your agreements.** The status and tariff data your hub and CPO peers send you is theirs, sent under your roaming agreement with each of them. Such agreements commonly allow it to be used only to serve your own drivers, and some limit how long it may be kept or whether anything may be derived from it.
>
> - **Check each peer**, and for a hub, the hub's terms and any terms of the operators behind it. If an agreement does not allow keeping history, set that peer to **No history**. If you cannot tell, ask the peer, and leave it at **No history** until it answers.
> - **Drivers only is the default** and covers exactly three things: price history, typical busy hours and search order, shown in your app to your signed-in drivers.
> - **Any other use needs the peer's written permission first**: a report, a dashboard, a public page, a file for a partner, an analysis in another system. This server has no export, and a database query run by hand is an export. Mark the peer **Wider use** only when the agreement says so, with the clause; your name and the time are recorded.
> - **When an agreement ends,** unregister the peer: its history is deleted. If a peer asks you to delete what you hold, use **Delete this peer's history**. Backups keep deleted rows until they expire; set their lifetime with that in mind.
> - **You are the one bound by your agreements.** These settings help you keep them; they do not check them.

## Cost and scale

Figures are estimates to plan with. Build 2 measures the real row sizes on Postgres and corrects this table.

### Write volume

A public EVSE has a few sessions a day and two to four status changes for each. Planning figure: **10 changes an EVSE a day**; a busy fast-charging site reaches 40.

| What                              | Rows written                                                            |
| --------------------------------- | ----------------------------------------------------------------------- |
| A status change, pushed or pulled | 1 insert in `…_status_changes`, 1 update of the EVSE's row in `…_evses` |
| A day ending                      | Per EVSE: 1 insert in `…_evse_days`, 1 upsert in `…_evse_profile`       |
| A completed locations pull        | 1 update in `…_coverage` for that party                                 |
| Retention                         | The same number of deletes, a day or a window later                     |
| A tariff changing                 | 1 insert and 1 update in `…_tariff_versions`                            |

It rides on a write that already happens: each status push rewrites its whole location row today. The history adds two rows of about a hundred bytes to that.

### Storage

At the default retention, for each EVSE: 7 days of changes (70 rows of about 130 bytes with their indexes, 9 KB), 56 day rows (about 210 bytes, 12 KB), 7 profile rows (2 KB) and its own row: **about 23 KB**. It reaches that after 8 weeks and then stays level.

| Example network               | EVSEs   | Status changes a day | On average    | Stored, steady | With 90 days of raw changes |
| ----------------------------- | ------- | -------------------- | ------------- | -------------- | --------------------------- |
| A town: a few direct CPOs     | 500     | 5,000                | 0.06 a second | 12 MB          | 66 MB                       |
| A region                      | 5,000   | 50,000               | 0.6 a second  | 115 MB         | 660 MB                      |
| A country, through a hub      | 50,000  | 500,000              | 6 a second    | 1.2 GB         | 6.6 GB                      |
| Everything a large hub offers | 300,000 | 3,000,000            | 35 a second   | 7 GB           | 40 GB                       |

- Peaks are several times the average, at commuting hours.
- At 40 changes a day the raw part is four times larger: about 50 KB an EVSE.
- **Price history is small.** A network with 500 tariffs that each change four times a year stores 4,000 versions of about 2 KB in two years: 8 MB. The 200-version cap bounds a tariff that changes hourly at about 400 KB.
- The 500 and 5,000 rows fit a small database plan beside the rest of the app; the last two need a paid plan whatever this feature does, because the cache itself is that large.
- The two levers, in order: raw retention, then setting peers whose chargers your drivers never use to `none`.

### The migration and its indexes

One additive file, named like the others (`<YYYYMMDDNNNN>_availability_history.sql`). It creates empty tables, so it takes no time that depends on the size of the deployment; it adds three nullable columns to `emsp_ocpi_peers` (no rewrite) and three triggers (a short lock on each table). It replaces `emsp_ocpi_save_locations` and `emsp_ocpi_save_tariffs` with the same body plus the source flag. Until an admin turns recording on, the triggers return after one read. Code that runs before the migration is applied shows "a migration is pending" on the settings page, as the hub pages do.

| Table                 | Index                                                                                                                  | Used by                                                         |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `…_evses`             | Primary key `id`; unique (`peer_id`, `country_code`, `party_id`, `location_id`, `evse_uid`)                            | The trigger's lookup; a place's read; deletion by peer or party |
| `…_evses`             | (`folded_through`) where not gone                                                                                      | The fold picking the days that are due                          |
| `…_status_changes`    | Primary key `id`; (`evse_ref`, `changed_at`)                                                                           | The fold reading one EVSE's day                                 |
| `…_status_changes`    | BRIN on `received_at`                                                                                                  | Retention: rows arrive in time order, so this index stays tiny  |
| `…_evse_days`         | Primary key (`evse_ref`, `day`); BRIN on `day`                                                                         | The profile rebuild; retention                                  |
| `…_evse_profile`      | Primary key (`evse_ref`, `weekday`)                                                                                    | The typical read and the search labels                          |
| `…_connector_tariffs` | Primary key (`evse_ref`, `connector_id`, `received_at`)                                                                | Price history of a connector                                    |
| `…_tariff_versions`   | Primary key `id`; unique (`peer_id`, `country_code`, `party_id`, `tariff_id`, `received_at`); (`ended_at`) where ended | Price history; closing the open version; retention              |
| `…_coverage`          | Primary key (`peer_id`, `country_code`, `party_id`, `from_at`)                                                         | Extending the open stretch; the fold                            |
| `…_use`               | Primary key (`peer_id`, `country_code`, `party_id`)                                                                    | Every write and every read                                      |
| `…_deletions`         | Primary key `id`; (`asked_at`) where not done                                                                          | The trigger's and the reads' "is a deletion pending"            |

`evse_ref` references `…_evses` with `on delete cascade`, so deleting a source is deleting its EVSE rows in batches. Every function revokes `EXECUTE` from `public`, `anon` and `authenticated`, is granted to `service_role` and sets `search_path`; `npm run check:migrations` must pass.

### The per-minute sweep

- **Nothing new runs before the payment sweep.** The history job is the last step of the scheduled route, in its own `try`, with its 10-second budget; the route's 300-second limit is not approached by it.
- **Its failure is its own.** The job's outcome is in the route's answer under `history` and on the Setup page as its own line ("History: rolled up to yesterday", "3 days behind"). It does not mark the run as failed, so a history fault never looks like a payment fault.
- **Throughput.** A run folds batches of 1,000 EVSE-days until its 10 seconds are used. On the every-minute schedule that is far above any network in the table. On a once-a-day schedule one run has to fold the whole network, which is estimated to hold to about 5,000 EVSEs; a larger network on a daily schedule falls behind, the Setup line says so, and hints stop by the freshness rule.
- **The pulls get shorter**, below.
- **Pull pages** fire the trigger once a row: a comparison for an unchanged location, a few inserts for a changed one. Milliseconds a page.

### Pull frequency, per peer

Today every run pulls every party of every peer. A hub with 50 trusted parties on the every-minute schedule gets 200 requests a minute (tariffs, locations, sessions and CDRs for each), almost all of them answered "nothing changed". That is slow before the payment sweep and may be more than the peer allows.

- **Three settings on the peer** ([mockup](settings.html#peer)): the fastest the peer allows (`pull_floor_s`, from the agreement or the peer's documentation), and how often to pull locations and tariffs (`pull_locations_every_s`, `pull_tariffs_every_s`). A database check keeps each frequency at or above the floor, from 1 minute to 24 hours. An empty value is today's behaviour: every run.
- **The scheduled pull skips** a party and module whose last completed pull started less than its interval ago. A pull that stopped part-way is always resumed. At most 30 pulls start in one run, the longest-waiting first, so a hub's parties spread over the runs instead of arriving together.
- **Pull changes now** in the admin still pulls at once, and says so when that is under the floor.
- **Sessions and CDRs are not touched**: they settle money and stay on every run.
- With the recommended 15 and 60 minutes, the same 50 parties cost 250 location and tariff requests an hour instead of 6,000.
- **The schedule is the ceiling.** Where the job runs once a day, the page says pulls happen about once a day whatever is set.

**What the frequency decides for history:**

| Peer sends                               | Status history                                                                     | Price history                                              |
| ---------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Status and tariff pushes                 | As fine as the pushes; an hourly pull repairs missed ones                          | Dated by the push                                          |
| Status pushes, no tariff pushes          | As above                                                                           | **Depends on the tariff pull**: late by up to its interval |
| Pulls only, 15 minutes or faster allowed | Good for hourly figures                                                            | Late by up to the tariff interval                          |
| Pulls only, slower than 15 minutes       | Recorded, but no busy-hours hints ([resolution](#enough-history-and-honest-hints)) | Late by up to the tariff interval                          |

The peer's page shows which row a peer is in from what has actually arrived ("This peer has sent no tariff push"), so the operator does not have to know in advance.

## Out of scope

Stated so that no build drifts into them:

- **Publishing statistics** in any form: public pages, open data, reports, marketing figures, rankings or reliability scores of operators or sites.
- **Sharing history with any third party or any other product or service**, raw or rolled up, including other systems of the same deployer and other deployments of this template.
- **Anything that identifies a driver**: no visit history on the server, no link from a status change to a session, token, CDR or account, no per-driver profile of where they look or charge.
- An export, download or general query API, including for `wider` peers ([decision 3](#decisions-for-the-owner)).
- Forecasts, machine-learned models, holiday calendars, waiting-time estimates, "tell me when it is free" alerts, reservations.
- Using the history to set the network's own prices or fees.
- Filling the history from any source other than what the peers send this deployment.
- Changing how sessions and CDRs are pulled, or what unregistering does to the location cache.

## Test data and environments

- **No data is pulled from any hub's production environment for this work**: not for the design, not for a build, not for a test, not for a demo, not to size the tables. The volume figures above are planning assumptions, not measurements of anyone's network.
- Builds are tested against the in-process mock CPO and mock hub (`lib/mock-cpo/`), whose tests already push statuses and tariffs (`setEvseStatus`, `putTariff`, `deleteTariff`), plus a generated history. No test needs credentials or the network.
- **The demo stays on QA.** Anything shown with a real hub uses the hub's QA or test environment and test parties, never production, with recording turned on only for those test peers.
- Demo mode needs no peer at all.

## Proposed builds

In order. Build 2 has a migration and a permission setting, so the owner merges it; recording stays off in every deployment until its admin turns it on.

| Build | What                                                                                                                                                                                                                                            | Needs                                 | Proof                                                                                                                                                                                                                                                              |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1     | **Pull frequency per peer**: the three columns, the skip and the cap in the scheduled pull, the peer page. Useful without any history                                                                                                           | Decision 11                           | A party inside its interval is skipped; an unfinished pull resumes; never more than 30 starts a run; a frequency under the floor is refused by the database; sessions and CDRs still pull every run                                                                |
| 2     | **The store and its guard rails**: migration, triggers, baseline, permitted use with its audit entry, deletion, the retention steps of the job, the settings page, the Setup line, the operator section in the README. No driver-visible change | Decisions 1, 2, 3, 10                 | On real Postgres: every row of the [write path](#write-path) table; a failing trigger does not fail a push; off and `none` record nothing; unregistering and removing a party delete; `wider` refused without a named admin; the one-door test; `check:migrations` |
| 3     | **Price changes and price history**: `price.version`, the history route, the device memory, the flag and the page in the app, demo data                                                                                                         | Build 2; decisions 4, 5, 6            | Same prices make no version; pulled versions are dated honestly; a signed-out caller gets 401; another peer's connector is not found; the flag works offline; web e2e in demo mode, phone and desktop, light and dark, accessibility                               |
| 4     | **Roll-ups and typical busy hours**: coverage, fold, profile, the typical route, the section on the charger page                                                                                                                                | Build 2; decisions 7, 8               | Fold across midnight, time zones and both clock changes; a gap in coverage is unobserved; every row of the [rules table](#enough-history-and-honest-hints); the two labels at their thresholds; a job that stops after 10 seconds resumes                          |
| 5     | **Likely free first**: the sort, the labels in results, the control in the app                                                                                                                                                                  | Build 4; decision 9                   | The unflagged golden is unchanged; no place crosses a distance band; live status before habit; a place without history is not demoted; the order ignores operator and peer                                                                                         |
| 6     | _Not proposed._ An admin download for peers marked `wider`, each download audited                                                                                                                                                               | Only if decision 3 goes the other way | Refused for any peer not marked; a download of mixed peers contains only the marked ones                                                                                                                                                                           |

**Before an operator turns it on:** the agreements read and each peer's use set; pull frequencies set within what each peer allows; the scheduled job running often enough for the network's size; the privacy notice checked (the device memory of last visits is the only new thing on the driver's side).

## Open questions

- The [decisions](#decisions-for-the-owner).
- **The cache of an unregistered peer** stays stored today (unshown). This design deletes that peer's history and leaves the cache alone. Whether the cache should go too is a separate change to what unregistering does.
- **Guests.** [Guest charging](../guest-charging/README.md) is designed and not built. A guest is not a signed-in driver, so under decision 4 a guest sees the price-changed flag (it is on the device) and none of the three history reads. Whether a guest counts as one of "the operator's own drivers" for a given agreement is the operator's reading of it.
- **Row sizes** are estimates until build 2 measures them; the retention defaults should be looked at again with real numbers.
- **Rate-limit counts** for the history reads are per server instance, like the app's others; a hard cap across instances is the same follow-up as theirs.
- Whether the three thresholds (4 of 8 weeks, 0.3, 0.8) should be settings. Proposed: constants in one file, so a fork changes them deliberately.

## Screens

Phone (390 wide) and desktop (1280), light and dark. The main states are shown in all four; every other state once on each size, and all states in both themes in the HTML files.

### The driver-facing uses

| Screen                                  | Phone, light                                                                               | Phone, dark                                                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| [Price changed](price.html#changed)     | ![Price changed since the last visit, phone, light](screens/price-changed-phone-light.png) | ![Price changed since the last visit, phone, dark](screens/price-changed-phone-dark.png) |
| [Price history](price.html#history)     | ![Price history of a connector, phone, light](screens/price-history-phone-light.png)       | ![Price history of a connector, phone, dark](screens/price-history-phone-dark.png)       |
| [Usually busy](charger.html#busy)       | ![Typical busy hours, phone, light](screens/charger-busy-phone-light.png)                  | ![Typical busy hours, phone, dark](screens/charger-busy-phone-dark.png)                  |
| [Likely free first](search.html#likely) | ![Search ordered likely free first, phone, light](screens/search-likely-phone-light.png)   | ![Search ordered likely free first, phone, dark](screens/search-likely-phone-dark.png)   |

| Screen                                  | Desktop, light                                                                                 | Desktop, dark                                                                                |
| --------------------------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [Price changed](price.html#changed)     | ![Price changed since the last visit, desktop, light](screens/price-changed-desktop-light.png) | ![Price changed since the last visit, desktop, dark](screens/price-changed-desktop-dark.png) |
| [Price history](price.html#history)     | ![Price history of a connector, desktop, light](screens/price-history-desktop-light.png)       | ![Price history of a connector, desktop, dark](screens/price-history-desktop-dark.png)       |
| [Usually busy](charger.html#busy)       | ![Typical busy hours, desktop, light](screens/charger-busy-desktop-light.png)                  | ![Typical busy hours, desktop, dark](screens/charger-busy-desktop-dark.png)                  |
| [Likely free first](search.html#likely) | ![Search ordered likely free first, desktop, light](screens/search-likely-desktop-light.png)   | ![Search ordered likely free first, desktop, dark](screens/search-likely-desktop-dark.png)   |

### The other states

| Screen                                     | Phone                                                                             | Desktop                                                                              |
| ------------------------------------------ | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| [Changed, several parts](price.html#parts) | ![A changed price with several parts, phone](screens/price-parts-phone-light.png) | ![A changed price with several parts, desktop](screens/price-parts-desktop-dark.png) |
| [No change](price.html#same)               | ![A price that has not changed, phone](screens/price-same-phone-dark.png)         | ![A price that has not changed, desktop](screens/price-same-desktop-light.png)       |
| [Changes often](price.html#often)          | ![A price that changes often, phone](screens/price-often-phone-light.png)         | ![A price that changes often, desktop](screens/price-often-desktop-dark.png)         |
| [Usually free](charger.html#free)          | ![Usually free at this time, phone](screens/charger-free-phone-dark.png)          | ![Usually free at this time, desktop](screens/charger-free-desktop-light.png)        |
| [No line to say](charger.html#mixed)       | ![A chart with no label, phone](screens/charger-mixed-phone-light.png)            | ![A chart with no label, desktop](screens/charger-mixed-desktop-dark.png)            |
| [Some hours unknown](charger.html#partial) | ![Hours without enough history, phone](screens/charger-partial-phone-dark.png)    | ![Hours without enough history, desktop](screens/charger-partial-desktop-light.png)  |
| [Nothing shown](charger.html#none)         | ![A charger without enough history, phone](screens/charger-none-phone-light.png)  | ![A charger without enough history, desktop](screens/charger-none-desktop-dark.png)  |
| [Nearest first](search.html#nearest)       | ![Search ordered nearest first, phone](screens/search-nearest-phone-dark.png)     | ![Search ordered nearest first, desktop](screens/search-nearest-desktop-light.png)   |
| [Signed out](search.html#signedout)        | ![Search when signed out, phone](screens/search-signedout-phone-light.png)        | ![Search when signed out, desktop](screens/search-signedout-desktop-dark.png)        |

### The operator's settings

Drawn with this folder's kit to show the content, the rules and the words. The built screens are places in the admin web and take its layout ([`../admin-redesign`](../admin-redesign/README.md)).

| Screen                                      | Phone                                                                            | Desktop                                                                               |
| ------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| [Off, the default](settings.html#off)       | ![Recording off, phone, light](screens/settings-off-phone-light.png)             | ![Recording off, desktop, light](screens/settings-off-desktop-light.png)              |
| [Off, the default](settings.html#off), dark | ![Recording off, phone, dark](screens/settings-off-phone-dark.png)               | ![Recording off, desktop, dark](screens/settings-off-desktop-dark.png)                |
| [On](settings.html#on)                      | ![Recording on, retention and peers, phone](screens/settings-on-phone-light.png) | ![Recording on, retention and peers, desktop](screens/settings-on-desktop-dark.png)   |
| [A peer](settings.html#peer)                | ![A peer's permitted use and pulls, phone](screens/settings-peer-phone-dark.png) | ![A peer's permitted use and pulls, desktop](screens/settings-peer-desktop-light.png) |
| [Marking wider use](settings.html#wider)    | ![Marking a peer as wider use, phone](screens/settings-wider-phone-light.png)    | ![Marking a peer as wider use, desktop](screens/settings-wider-desktop-dark.png)      |
| [Deleting](settings.html#delete)            | ![Confirming a deletion, phone](screens/settings-delete-phone-dark.png)          | ![Confirming a deletion, desktop](screens/settings-delete-desktop-light.png)          |
| [Being deleted](settings.html#deleting)     | ![A deletion in progress, phone](screens/settings-deleting-phone-light.png)      | ![A deletion in progress, desktop](screens/settings-deleting-desktop-dark.png)        |

## Rebuilding

The HTML files are generated; edit `src/`, never the output.

```sh
node build.mjs     # writes the five .html files from src/ and the brand tokens
node check.mjs     # checks them in a browser, offline (needs `npm ci` in ../../server)
node shoot.mjs     # retakes the pictures above, and removes any other PNG from screens/
```

`build.mjs` refuses a state name that its screen does not have. `check.mjs` opens every state on a phone and at 1280, light and dark, and fails on a WCAG 2.1 A or AA violation found by axe, a state without exactly one `h1`, a button or field under 44px, a state wider than its window, a link or state control that leads nowhere, or any network request.

Requires Node.js 22. The kit (`src/kit.css`, `src/kit.js`, `src/parts.mjs` and the three scripts) is a copy of [`../guest-charging`](../guest-charging/README.md)'s, without the parts only a guest's charge needs; design folders share no code. `build.mjs` reads `../../server/brand/tokens.json` and the fonts in `../../server/brand/fonts/`, so a change of brand restyles the mockups too; the fonts inside each HTML file are under the SIL Open Font License 1.1, whose texts are in that folder. The committed pictures are reduced to 256 colours after capture (for example with `pngquant`, or Pillow's `quantize`) to keep them small.
