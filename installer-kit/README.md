# Lugline (installer kit)

For installers and hardware sellers: connect a site's OCPP 1.6J charger to Ivora, prove it works, and hand the site QR stickers and a one-page commissioning report, in minutes and with no new hardware.

1. **Site:** pick an existing Ivora location or create one (name and address).
2. **Add charger:** registers the station with its charger ID on your project address, sets its connection password, and shows the address to enter (for a charger that adds its own ID), the full connection URL, the charge point ID and the password, with copy buttons and QR codes to scan from your phone. Password only is fine on the project address. The password is shown **once**: afterwards the app only has a mask, and you can set a new password but never see the old one. Setup notes are an editable Markdown list per brand, starting with generic OCPP 1.6J steps (saved in your browser).
3. **Wait for connection:** live status from webhooks (`station.connected`, `station.booted`, `station.disconnected`) and polling every 2 seconds. Shows vendor, model, firmware and connectors once the charger boots, with troubleshooting hints for a wrong URL, a wrong password or no network.
4. **Test:** remote start and stop of a short session on a chosen connector, with energy delivered (kWh). Reads the heartbeat and meter value intervals back from the charger, and can change either and read it back again.
5. **Price (optional):** a per-kWh price, typed in dollars (or the major unit of the currency shown next to the field: the site's, else USD) and stored as integer minor units, with a quote preview, recorded on the report.
6. **Hand-over:** a printable QR sticker PDF per connector and a commissioning report PDF (charger details, test result, configuration, date, in-service time, with times in the browser's time zone). **Mark in service** records the time on the charger; after that the kit refuses to start a test on it (`409 in_service`).

This template collects no payments. For paid charging, see [forecourt-checkout](../forecourt-checkout) and [Squid](https://github.com/Ivora-Charge/squid).

| Light                                                                                    | Dark                                                                                   |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| ![Lugline demo after hand-over, desktop, light](docs/screens/handover-desktop-light.png) | ![Lugline demo after hand-over, desktop, dark](docs/screens/handover-desktop-dark.png) |

More in [docs/screens](docs/screens): landing, site, connect, test and hand-over at 1440 px and 390 px, light and dark. Regenerate them with `npm run build && npm run screenshots`.

The landing page is at `/` (copy in `brand/brand.ts`, `landing`); the wizard is at `/commission`. Accessibility is checked with axe in `e2e/a11y.spec.ts`.

## Make it yours in 5 minutes

The whole brand lives in [`brand/`](brand); components use only its tokens.

1. **Name and copy:** `brand/brand.ts` (product name, tagline, lead, support line, connect hint). A rename is the one `name` line.
2. **Colours, type scale, radius, spacing:** `brand/tokens.css`. Each colour is `light-dark(<light>, <dark>)`. Run `npm test`: `tests/contrast.test.ts` fails if a text pair drops below WCAG AA (4.5:1) in either mode.
3. **Logo:** `brand/logo.svg` (standalone file) and `brand/Logo.tsx` (the same paths inline, so it follows `currentColor` and `--accent`). Keep both in step.
   The browser tab icon is `src/app/icon.svg` (the mark on a dark tile, colours written out) and `src/app/favicon.ico` (16, 32 and 48 px renders of it); replace both with your mark.
4. **Fonts:** put woff2 files in `brand/fonts/` and point `brand/fonts.ts` at them. Use open-licensed fonts and keep their license files next to them.

Light and dark follow the system setting; the header button switches and remembers the choice in the browser.

### Fonts and icons

- [Barlow and Barlow Condensed](https://github.com/jpt/barlow), Copyright 2017 The Barlow Project Authors, SIL Open Font License 1.1 (`brand/fonts/OFL-Barlow.txt`).
- [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono), Copyright 2020 The JetBrains Mono Project Authors, SIL Open Font License 1.1 (`brand/fonts/OFL-JetBrainsMono.txt`).
- The Lugline mark and the theme icon are original SVGs, Apache-2.0 with this template.

## Run locally

```bash
npm ci
npm run dev
```

Open http://localhost:3000. With no credentials the app runs in **demo mode**: it works offline, a simulated charger connects about two seconds after "Add charger", boots two seconds later and passes the test. Demo never sends charger commands, payments or any other request; everything is answered by `src/lib/server/demo-backend.ts`, and a unit test fails if demo mode calls `fetch`. Demo stickers use the current address and are marked "DEMO - NOT FOR PRINTING".

Checks (the same as CI):

```bash
npm run format:check && npm run typecheck && npm test && npm run build
npm run test:e2e   # drives the demo in Chromium; run after build
```

## Connect real services

Copy `.env.example` to `.env.local` and fill it in. Use a separate Ivora project (and API key) for each deployment, and a test project for previews and local work.

| Variable               | Required for live | Purpose                                                                                                                     |
| ---------------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `IVORA_API_KEY`        | Yes               | API key of this deployment's project. Server-side only; empty means demo mode.                                              |
| `IVORA_TENANT_ID`      | Yes               | Your numeric tenant ID. Server-side only.                                                                                   |
| `OPERATOR_PASSWORD`    | Yes               | At least 12 characters. Live mode refuses to run without it.                                                                |
| `QR_BASE_URL`          | For stickers      | Your own stable HTTPS origin, for example `https://charge.example.com`. Live mode prints no stickers until it is set.       |
| `IVORA_WEBHOOK_SECRET` | Recommended       | Signing secret of the webhook endpoint `https://<your domain>/api/webhooks/ivora`. Without it the wizard relies on polling. |
| `IVORA_API_URL`        | No                | Defaults to `https://api.ivoracharge.com`.                                                                                  |
| `DEMO_MODE`            | No                | `true`, `1`, `yes` or `on` forces demo mode.                                                                                |
| `DEMO_STRIP_URL`       | No                | Leave unset. Hosted demo only: an `https:` or `mailto:` link that shows a sample-app strip on every page. Read at build.    |

### Operator access

Live mode can register stations, set charger passwords and start and stop charging, so the whole app sits behind an operator password:

- `OPERATOR_PASSWORD` is compared in constant time; sign-in sets a signed, httpOnly, `SameSite=Strict` cookie valid for 12 hours. Changing the password signs everyone out.
- Every write must come from the app's own origin (the `Origin` header is checked), so other sites cannot drive it with an operator's cookie.
- Sign-in failures are limited to five a minute per instance.
- If live credentials are set but `OPERATOR_PASSWORD` is missing or shorter than 12 characters, the app shows a setup message and every API route answers `503 operator_password_missing`.

This is one shared password for a small team. For named accounts, put the app behind your own sign-in (for example your identity provider) and keep the operator password as a second gate.

### Webhooks

Register `https://<your domain>/api/webhooks/ivora` in your Ivora project for `station.connected`, `station.booted` and `station.disconnected`, and set `IVORA_WEBHOOK_SECRET` to the signing secret. The route verifies `Ivora-Signature: t=<unix>,v1=<hex>` (HMAC-SHA256 of `<t>.<raw body>`) in constant time, rejects timestamps more than five minutes away, checks the tenant, and processes each event ID once. Events only nudge the status sooner; the wizard still reads the station from the API.

## Deploy

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FIvora-Charge%2Fivora-examples&root-directory=installer-kit&project-name=installer-kit&repository-name=installer-kit&env=OPERATOR_PASSWORD,QR_BASE_URL,IVORA_API_KEY,IVORA_TENANT_ID,IVORA_WEBHOOK_SECRET&envDescription=Operator%20password%2C%20the%20https%20address%20printed%20in%20QR%20codes%2C%20your%20Ivora%20API%20key%20and%20tenant%20ID%2C%20and%20the%20webhook%20signing%20secret.&envLink=https%3A%2F%2Fgithub.com%2FIvora-Charge%2Fivora-examples%2Ftree%2Fmain%2Finstaller-kit%23deploy)

The button asks for `OPERATOR_PASSWORD`, `QR_BASE_URL` (your own domain, `https://`), `IVORA_API_KEY`, `IVORA_TENANT_ID` and `IVORA_WEBHOOK_SECRET`. Never paste a real key into the button's URL.

**Runs serverless, with one limit.** Ivora holds the charger connections; the kit calls the Ivora API and receives webhooks. Webhooks are deduplicated by event ID and every write sends an `Idempotency-Key`. Unlike the other templates, **this kit has no database yet**: sites, chargers, sticker codes and event IDs are in memory (see [Limits](#limits-and-next-steps)), so dedupe holds only within one instance and the data is lost on a restart. It declares no cron, because nothing here needs a reconciliation: the wizard reads each station from the API. Move `src/lib/server/store.ts` to a database before printing real stickers. Ivora's developer docs page on building serverless apps will be linked here once it is published.

Then point your own domain at the deployment and set `QR_BASE_URL` to it. Do not use the `*.vercel.app` address for stickers: it changes if you rename or move the project, and the app refuses it.

## Why QR codes use your own domain

Stickers point to `QR_BASE_URL/s/<code>`, where `<code>` is a random eight-character code this app assigns per connector. It is not a station ID or any Ivora ID. A sticker stays on a wall for years. Because the URL is on your domain and the code is yours, you decide where it leads: you can change hosting, move the site to another charging platform or re-map a replaced charger without reprinting anything. The app therefore refuses to print codes on:

- Ivora domains (`ivoracharge.com`, `ivoracharge.co` and any subdomain),
- hosting providers' default domains such as `*.vercel.app`, and link shorteners,
- `http://`, localhost and IP addresses.

`/s/<code>` is a placeholder landing page; connect it to your charging or payment flow.

## What it uses from the Ivora API

All calls go from the server to `https://api.ivoracharge.com` ([OpenAPI](https://api.ivoracharge.com/openapi.json), [guides](https://ivoracharge.com/developers/guides)), under `/v1/tenants/{tenant_id}/`:

| Step        | Endpoint                                                                                                                        | Scope                              |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| Site        | `GET locations`, `POST locations`                                                                                               | `stations:read/write`              |
| Add charger | `POST stations` with `charger_id`, `PUT stations/{id}/credentials` (while the new station is offline)                           | `stations:write`                   |
| Move        | `PATCH stations/{id}` with `charger_id`, only before the first connection                                                       | `stations:write`                   |
| Connection  | `GET stations/{id}`, webhooks                                                                                                   | `stations:read`                    |
| Test        | `POST stations/{id}/commands` (`start`, `stop`), `GET transactions?station_id=`, `GET transactions/{id}`, `GET operations/{id}` | `stations:control`, `billing:read` |
| Config      | `POST stations/{id}/configuration/refresh`, `GET stations/{id}/configuration?key=`, `POST stations/{id}/configuration`          | `stations:control`                 |

- Every write sends an `Idempotency-Key` derived from this app's record and action (for example `<charger>:test:2:start`). Retries after `429`, `5xx`, a lost response, `request_in_progress` or `outcome_unknown` reuse the same key; other `4xx` errors are not retried. `429` waits for `Retry-After` when it is 10 seconds or less, otherwise the error goes back to the operator.
- Locations and stations carry an `external_reference`, so an uncertain create is adopted instead of duplicated.
- **Project address:** a new station is registered with `charger_id`, never `name`, so it gets the project address. Ivora returns `connection_base_url` (the address to enter on a charger that appends its own ID), the full `connection_url` with the ID appended, and `username` (the charger ID). Ivora allows at most 36 characters for the charger ID together with the `p<project_id>-` prefix it adds, so 36 minus that prefix (for example 32 for a two-digit project ID, `p42-`), and refuses a longer one with its own error, which the wizard shows. Ivora's own name for such a station is `p<project_id>-<charger_id>`; the kit shows the charger ID instead (the wizard, the stickers and the commissioning report), and the name only for a station registered by name. Password only is fine on this address; the legacy global address needs the username as well, which many chargers can't send. Only when Ivora answers with its own code `409 project_urls_disabled` (project addresses off for the project) does the kit register by `name` instead, with its own key (`<charger>:station-by-name`), and the wizard says so. Any other refusal or an uncertain outcome is never a reason to fall back.
- **Move to the project address:** a charger registered by name that has never connected shows a **Move to the project address** button with the reason. It sends `PATCH stations/{id}` with `charger_id` (key `<charger>:address:<n>`); the password set earlier moves with it. The kit reads the station first and does not offer or send it after the first connection (Ivora would answer `409 station_connected`).
- Errors show the API's code, message and request ID with a link to [Errors and statuses](https://ivoracharge.com/developers/guides/reference/errors).
- **Station passwords** are 40 hex characters (20 random bytes, hex-encoded, `src/lib/credentials.ts`). That one format is valid whether Ivora stores the password for the charger's first connection (pattern `^[a-zA-Z0-9*\-_=:+|@.]{16,40}$`) or pushes it live to a connected OCPP 1.6 charger (even-length hex, 32-40 characters), so the kit never has to predict which applies. Creating a station always stores the password; only "Set a new password" on a connected OCPP 1.6 charger is a live push, and Ivora can refuse it:
  - `403 stations_admin_required`: the API key lacks `stations:admin`. The wizard asks the operator to add that scope, or to set a new password while the charger is offline.
  - `409 password_not_hex`: the charger needs 32-40 hex characters. The wizard suggests setting a new password (the kit generates hex).
  - `409 password_push_unproven_vendor`: the charger's vendor is not approved for remote password changes. The wizard says to set the password on the charger itself, then save it here while the charger is offline.

  These refusals are not retried and leave the charger's current password in place.

- The test session starts with the operator ID tag `INSTALLER-TEST`. A start is an operator command and authorizes no payment. The kit labels these sessions "Test session (not billed)" in the wizard, the quote preview and the report. **These sessions appear in Ivora under the `INSTALLER-TEST` token: exclude that token from billing and revenue reports.** A commissioning tool runs before a charger is in service, so Mark in service (step 5) ends testing for that charger. Energy is 0 kWh if no vehicle is plugged in; the test passes when the charger accepts the remote start and stop and reports the transaction.
- Units: OCPP 1.6 meter registers are Wh, session energy is shown in kWh (`src/lib/units.ts`), and money is integer minor units of an ISO 4217 currency (`src/lib/money.ts`: `Intl.NumberFormat`, digits from the currency, never `/ 100`). A missing currency means USD, logged once. The demo has a USD and a CAD site (Sample Annex Toronto).

## Limits and next steps

- **State is in memory** (sites, chargers, sticker codes, webhook event IDs), so it is lost on restart and not shared between serverless instances. Before printing real stickers, move `src/lib/server/store.ts` to a database: the code-to-connector map must outlive the deployment.
- **Firmware** comes from the `station.booted` webhook; the station record does not include it, so without webhooks it shows "reported at boot".
- **Password changes on a connected charger** need `stations:admin`; this app sets the password while the new station is offline and suggests setting a new one before the charger connects.
- Setup notes are stored in the browser only.
- The price is a preview recorded on the report; it does not create an Ivora tariff.
- Live mode is covered by unit tests against a mocked API, not by runs against a real project.
- The sticker PDF code was written for this template (Squid's sticker code was not reused).
