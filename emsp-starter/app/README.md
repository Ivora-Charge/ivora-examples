# eMSP Starter: driver app (Kilolane)

See the [template README](../README.md) for what the eMSP Starter is, who it is for, and how the server and the app fit together.

The driver app of the eMSP Starter, built with Expo and expo-router: iOS, Android and a web build from one codebase. It talks only to your eMSP Starter server's API; it holds no keys and never reads the database. Its brand, **Kilolane**, lives in `brand/tokens.json`.

| Phone, light                                                             | Phone, dark                                                            |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| ![Map and list of chargers on a phone, light mode](docs/phone-light.png) | ![Map and list of chargers on a phone, dark mode](docs/phone-dark.png) |

![Desktop, light mode: list panel, map, and a charger's detail card](docs/desktop-light.png)
![Desktop, dark mode: list panel, map, and a charger's detail card](docs/desktop-dark.png)

Charging (offline demo):

| Phone, light                                                                    | Phone, dark                                                                   |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| ![A charge in progress on a phone, light mode](docs/charging-phone-light.png)   | ![A charge in progress on a phone, dark mode](docs/charging-phone-dark.png)   |
| ![A charge in progress on desktop, light mode](docs/charging-desktop-light.png) | ![A charge in progress on desktop, dark mode](docs/charging-desktop-dark.png) |

## What it does

- **Shell:** four tabs (Map, Charging, Wallet, Account), at the bottom on phones and in a rail on wide screens.
- **Map first:** a map of chargers with clusters, and the same places in a list. On phones the list, search and filters sit in a bottom sheet in thumb reach (drag the handle, or tap it); on wide screens they sit in a panel beside the map.
- **Places at one spot:** a press on a cluster zooms in, always at least far enough for it to come apart (on a phone's small map, fitting its places alone could leave it as it was). Places at one coordinate (within 1 m) stay one cluster at every zoom, and a press lists them instead, each with its address, availability and price; pick one to open it. The web, iOS and Android maps share this (`src/lib/cluster.ts`, `src/components/ClusterChooser.tsx`).
- **Search:** one box for a place, a charger's reference (for example `A1`) or an EVSE ID (for example `ZZ*MCK*E11`; separators and case do not matter). **Filters:** open now, available, minimum power (22, 50, 150 kW), connector (CCS, Type 2, CHAdeMO), step-free access, and no fee or paid. "Open now" hides every place that is closed by its opening times, whatever its OCPI `charging_when_closed`; it keeps places with unknown hours. In the list a closed place keeps its free count, but in grey with a grey power tile and "Closed now" beside it, so it does not look ready to start. Its map marker is closed the same way: the grey tile with a clock badge, and "Closed now" in the name a screen reader says; clusters look the same either way. "Show chargers near me" sorts by distance.
- **Charger page:** connectors with their plug names (every OCPI 2.2.1 connector standard has one, under `connector.*` in the locale file; "Other plug" is only for a value outside that list), EVSE IDs and status, the price from the CPO's tariff (see [Prices](#prices)), opening hours with "open now" or "closed now" (a site closed by its regular hours with `charging_when_closed: true` reads "Site closed now · a charge in progress can continue", in the normal text colour: OCPI's flag means a charge may run past closing time, not that a driver can arrive and start; an exceptional closing stays "Closed now"; an unsent flag counts as false) and, under them, the exceptional openings and closings still to come or in progress (the next five at most, and none beginning more than 12 months ahead), in the place's own time zone, with a note naming that zone when the device is in another one (or saying the device's clock is used when the device does not know the place's zone); the header has the address, postal code, city and country name, with the postal code and city in the order the place's country writes them (after the city for the US, the UK, Ireland, Canada, Australia and a few others, as listed in `src/lib/address.ts`; first everywhere else); directions in the device's maps app, **Charge here** (sign in first), a **favourite** star and **Report a problem**. **Directions** and the charge button are pinned under the scrolling details, in a footer on phones and at the foot of the card on wide screens, side by side where both fit and stacked where they do not; **Report a problem** ends the details. In a very short window or at very large text the buttons end the details instead (on the card, its header then scrolls too), so nothing is crowded out.
- **Passwordless sign-in** with the server's email code ([server README](../server/README.md#driver-accounts-and-sign-in)): the same answer for every address, so the app never tells who has an account; rate limits are the server's, and a `429` shows how long to wait. Sessions are kept in the keychain or keystore on phones and in `sessionStorage` on the web (see "Sessions on the web" below). The app refreshes the session shortly before its access token expires; being offline or a server error keeps the driver signed in and tries again later, and only a refresh token the server turns down (`400` or `401`) signs the driver out.
- **Start charging** (Charging tab, "Scan or enter a charger"): scan the charger's QR code with the camera (phones; a bare EVSE ID, a link with one, or a charger reference) or type the charger or EVSE ID. The confirm screen picks the scanned EVSE's connector (or the first free one), and shows its price as the charger page does (see [Prices](#prices)), **the hold the server will place** on the card (from `GET /api/v1/charges/quote`) and the card that pays. **Start charging** sends one request with its own request ID: the server places the hold, then sends START_SESSION. A refused card, a charger that refuses app starts, one in use or out of order, and no answer each have their own words; a refused card is never told as a charger fault.
- **Live session** (Charging tab): starting, charging, stopping, finished; kWh, time, the cost so far as the CPO reports it, and the battery and power when the CPO's live-data adapter gives them. **Stop charging** sends STOP_SESSION through the server. The tab asks the server every 3 seconds and finds the charge again after a restart (`GET /api/v1/charges/active`).
- **Declined higher hold:** when the server reports `hold_increment_declined`, the live screen, the history entry and the receipt say "Your card didn't approve more charging; session stopped at €25.00." (the amount in the device's locale and the payment's currency), never as a charger fault, and the phone gets the same push notification.
- **Push notifications** (iOS and Android, Expo notifications): charging finished, a start or stop that failed, a declined higher hold. The app asks for permission when the driver starts a charge (or from Account), saves the device's Expo push token on the server with the device's language, and forgets it at sign-out. While the app is open it shows the news itself. The web build has no push; the offline demo saves nothing.
- **Wallet:** saved cards (brand, last 4, expiry) as Stripe holds them, choose the card that pays, remove one, and **Add a card** with Stripe's PaymentSheet (phones; the web build says to add cards in the phone app). Receipts of past charges.
- **No card on the web:** the web build cannot save a card, so it says so early. Signed out, every **Sign in to charge** comes with "To start a charge, you need a card saved in the phone app." (on a charger's page right above the buttons or, where that would crowd the details, at their top). A signed-in web driver with no saved card gets, on the confirm screen, the steps to save one in the phone app under the same account and a **Check for my card** button, in place of the start and Wallet buttons. The button only reads the cards again; a screen reader announces its result when there is still no card or the check failed (a polite live region). A driver with saved cards but none chosen to pay is sent to Wallet to choose one. Both messages link your apps when `EXPO_PUBLIC_IOS_APP_URL` or `EXPO_PUBLIC_ANDROID_APP_URL` is set (`src/components/PhoneApp.tsx`, `src/lib/card-step.ts`).
- **Receipts and history:** recent charges on the Charging tab, receipts in the Wallet; a receipt from the CPO's CDR with the payment's own figures (held, charged, refunded; the app never computes them), and **Email me this receipt**.
- **Favourites:** the star on a charger's page; favourites are listed on the Charging tab.
- **Report a problem:** from a charger's page, a live charge or a receipt: which charger, what went wrong, the driver's words and an optional photo (resized to 1280 px and re-encoded as JPEG, so it carries no location data). It goes to the admin web's Reported problems.
- **Light and dark mode**, following the device.
- **Demo strip:** on every screen while the app runs its offline demo or the server reports demo mode. It cannot be dismissed and wraps on narrow screens.

### Prices

The charger page and the confirm screen show the same price, as it stands when the server answers (`price.now`, see the [server README](../server/README.md#locations-and-tariffs)). A price per unit (per kWh, per hour, per hour parked), there and in the list of chargers, keeps the tariff's precision: up to 4 decimals, trailing zeros trimmed to the currency's minor unit (€0.4641, €0.275, €0.50). A fee per session, the hold, what a session cost and receipts are rounded to the minor unit (€0.61).

- **What applies now**, every kind with equal weight ("€0.11 per kWh + €0.66 per hour"), then any rate that applies instead at some charging power or current, as plainly ("€0.60 per kWh instead, at 50 kW or more"), the session fee, the fees added later, the minimum and maximum price, and whether VAT is included (said per rate when the rates differ). A rate that holds only at some times says so right after its price ("€0.11 per kWh, Mon–Fri 07:00–21:00"; once, at the end, when the rates used share it).
- **Fees added later** in the session, each on its own line ("After 45 min: plus €7.26 per hour"): the rates the server marks as coming on top of the price now (`later`, see the server README).
- **At other times or conditions**, on both screens: the other rates, which apply instead, with their conditions in words ("otherwise", "while reserved"). When no rate applies at the start, the price line reads "Depends on time and use".
- When the CPO lists several rates of one kind without saying when each applies, the first is shown as the one that applies (OCPI's first match), with "This operator lists other rates without saying when they apply." and the operator's note.

The offline demo's prices are those of the moment its sample data was made for (Thursday 1 October 2026, 10:00 UTC, on each sample site's clock), whatever the time on the device.

## Accessibility

- Every control has a screen-reader label and role; filter chips are checkboxes, tabs are tabs, and a charger in the list is read in the words it shows ("150 kW Station Square 1 of 2 free · 400 m €0.7139 per kWh"), so voice control finds it by what the driver sees. Screens are landmarks (main, navigation, the demo strip as a region), and headings go one level at a time. `e2e/a11y.spec.ts` runs axe on the map, a charger and sign-in, light and dark.
- Status is never colour alone: free is a filled tile and dot, in use an outlined tile and half dot, out of order a hatched tile and a cross, unknown a dashed outline, and the word is always printed.
- Text follows the driver's text size: Dynamic Type and font scale on phones, rem on the web (browser font size and zoom). Status tiles grow with it. The charger's buttons stack, and stop being pinned where they would crowd the details, checked by `e2e/detail-actions.spec.ts`. No text is under 12 px.
- Tab labels always show, at the driver's text size, and their words stay whole. The phone's bottom bar keeps the four tabs in one row while they fit; when they don't (the English labels do from about 175% text on a 360 px phone, and at 200% on a 390 px one), Wallet and Account wrap under Map and Charging, and longer translations may take a row each. The bar wraps rather than shrinking the labels or showing icons alone, so a driver who asked for large text keeps it and every tab keeps its name in view; the price is a taller bar. The wide layout's left rail widens to its longest word (labels wrap between words) up to 200 px. A word wider than the rail or the phone breaks inside it; a soft hyphen (U+00AD) in a translation says where, and shows a hyphen (it also lets the rail break a word there rather than widen to fit it). `e2e/text-size.spec.ts` checks the bar at 360, 390 and 430 px from 100% to 200% text, and the rail on wide screens.
- Text pairs meet WCAG AA (4.5:1) in both modes, and the focus ring is at least 3:1 against everything it touches (ink in light mode, flare in dark; on the violet charger header it is `focusOnPrimary`, white in light mode and ink in dark). The selected charger's ring (`selected`) differs from the focus ring in both modes. `tests/brand.test.ts` checks every pair.
- Every list card and cluster-chooser card shows the street and city (postal code in the country's order, `cityLine()`) and the operator on one line under the name, cut short with an ellipsis where it does not fit (the whole text stays in the card's accessible name). Next to the lead price's unit it shows "+ fees" when another dimension (session, time or parking) costs money, or "+ €0.66/h" when the only other one is a single hourly fee with no condition; on a phone at large text the marker wraps under the unit, whole. To keep the phone's density below, phone cards have 4 px of vertical padding and 4 px between them ([390 × 664 at 100%](docs/place-card-fees-390-100.jpg), [at 130%](docs/place-card-fees-390-130.jpg), [desktop](docs/place-card-fees-desktop.jpg)). The server's location summary carries these as `price.others` (additive; older servers send none, and the card then shows no marker).
- **Places.** The list and the map ask the server for places (`GET /api/v1/locations?group=place`, see the server README, "Places"): a roaming hub can send one OCPI Location per charger, all at one address, and the app shows one card and one pin for them. The card has the name, street and city, operator, distance, "12 of 16 free", the highest power and the price (the lowest with "from" when the members differ; "Price shown per charger" when members price in different currencies, never one combined price). The pin carries the number of chargers. A place's page lists its chargers one by one: the operator's reference when it has one, the full EVSE ID in mono with the end that differs in bold, plug and power, status, that charger's own price now and **Charge here** (the member's location and that charger's EVSE). From six chargers with different tariffs the rows are grouped under their tariff. The page does not say it lists "all chargers here": a very wide text search can return a place with fewer members than the site has (the server's 1,000-row sibling cap).
- **Chargers without a label.** When the operator gives a charger no `physical_reference`, the row reads "Charger 1", "Charger 2" in the order of the location detail's EVSE list, members in turn (the app's own count, not the server's `order`), which is the app's own count and never written like a reference ("Reference B2" is the operator's). The full EVSE ID sits underneath with its distinguishing end in bold, and the primary way to pick one is **Scan or type a charger ID** (the start screen, which still resolves a code to the exact location and EVSE: it searches without `group`). The confirm screen shows the same title and EVSE ID to compare with the charger in front of the driver (the number is passed from the list as `base`, with the place's EVSE IDs as `ids` for the bold end; neither is stored or sent to the server; so a start from the start screen shows the EVSE ID only), and the receipt shows the EVSE ID with the same bold end (the receipt keeps no number: the server does not store one).
- **Nothing is kept by a place's ID.** It changes when a member falls outside a search's box. Favourites stay per `locationId` (starring a place stars every member; it reads as starred when any member is), a start uses the member's `locationId` and the EVSE `uid`, a place's page link is its first member's location ID with the others in `also`, and the selection is kept by the first member's location ID. The place's ID is only a list key within one response. In the offline demo every sample location is a place of one member ([the charger sub-list at 390 × 664, 100%](docs/place-chargers-390-100.jpg) and [at 130%](docs/place-chargers-390-130.jpg), [desktop](docs/place-chargers-desktop.jpg); [the pin with its count](docs/place-pin-390-100.jpg), [at 130%](docs/place-pin-390-130.jpg), [desktop](docs/place-pin-desktop.jpg)).
- Phones (and any window under 900 px) get a denser map screen: smaller type and chips, a lower search field, tighter cards, demo strip and tab bar, and a sheet that takes up to 62% of the screen by default. At 390 × 664 and 430 × 740 (a phone browser with its bars) two and a half charger cards or more show under the map at the default text size, and at least one and a half at 130%, checked by `e2e/density.spec.ts`. The map frames places so that a cluster at the frame's edge shows whole, clear of the brand pill and the map credit; on a 390 × 664 window that opens the map one step further out than before. The credit covers no marker: in a phone's browser, a marker that would meet it is lifted to end at its top edge; one centred at the credit's middle or lower, mostly behind the sheet, is not drawn (nor pressable or read out) until the map or the sheet moves it up (`src/lib/credit.ts`). On a list card, **Price not shared** is smaller, regular and muted, so it reads as quieter than a price. Both are checked by `e2e/credit-price.spec.ts` ([before and after at 390 × 844](docs/credit-price-390.jpg), one sample place sent without a price); wide screens draw markers and cards as before, and the iOS and Android map places its markers as before.
- Tap targets are 44 px or more, also where a control looks smaller (the phone's filter chips and map credit). The search field is 48 px high on phones and 60 px on wide screens, its text 16 px or more at the default text size, and the primary button 56 px. No sideways scroll at 390 px (only the chip row scrolls, inside itself).

## Languages and formats

Every string is in `src/i18n/en.json`. Numbers, prices, distances, times and weekdays are formatted for the device's locale (`Intl`), so a German phone sees `0,7139 €` and `2,4 km` even before there are German strings. A charger's country is named with `Intl.DisplayNames` from its ISO 3166-1 alpha-3 code (`src/lib/country.ts`); where the JavaScript engine lacks it, as React Native's Hermes on iOS and Android may, the code itself is shown. To add a language, copy `en.json` to `<language>.json`, translate the values and list it in `src/i18n/index.ts`; English fills any key it lacks. Plurals use `_one` / `_other` keys (and `_few`, `_many` where a language needs them).

A tariff's conditions (for example "Mon–Fri, 07:00–21:00") still come from the server in English. The CPO's own price text (OCPI `tariff_alt_text`) is often without VAT or in another language, so it is shown only when the structured prices do not tell the whole story (there are none, or the CPO lists several rates without saying when each applies), and then labelled as the operator's note.

## Run locally

Requires Node.js 22.13 or later.

```sh
npm ci
npm run web       # in a browser
npm run dev       # Expo dev server; press i or a for a simulator (development build, see below)
```

With no `EXPO_PUBLIC_API_URL` the app runs its **offline demo**: the mock CPO's sample chargers (made by the server's own code; `npm run app:demo-data` in `server/` refreshes them), sign-in with the code `000000`, and no request to any server. Charging runs on the device (`src/lib/demo-charge.ts`): starts are accepted at once, energy rises at 0.2 kWh per second, the hold is €25.00 and nothing is charged. Two demo cards: Visa •••• 4242, and Mastercard •••• 0341, which declines a higher hold once the cost reaches a tenth of it, to show `hold_increment_declined`. Against a server in demo mode the server plays the same part, with the same pace, hold and decline point (a server test keeps them equal). "Near me" puts you beside the sample chargers instead of asking for your location. The map's tiles are the one thing it loads from outside the device (public map data from OpenFreeMap, below).

The map needs MapLibre Native on iOS and Android, so the native app runs as a [development build](https://docs.expo.dev/develop/development-builds/introduction/) (`npx expo run:ios`, `npx expo run:android`, or EAS Build), not in Expo Go.

## Connect to your server

Copy `.env.example` to `.env.local`.

| Variable                          | Purpose                                                                                                                                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `EXPO_PUBLIC_API_URL`             | Origin of your eMSP Starter server, for example `http://localhost:3000`. Empty: offline demo.                                                                                              |
| `EXPO_PUBLIC_DEMO_MODE`           | Set to `true` (or `1`, `yes`, `on`) to force the offline demo even when the URL is set.                                                                                                    |
| `EXPO_PUBLIC_IOS_APP_URL`         | Optional. The https page where drivers get your iOS app, linked from the web build where it says a card is saved in the phone app. Empty: no link.                                         |
| `EXPO_PUBLIC_ANDROID_APP_URL`     | Optional. The same for your Android app.                                                                                                                                                   |
| `EXPO_PUBLIC_MAP_STYLE_URL`       | Optional. Your map provider's style JSON URL (see "Map" below). Empty: the app's own style on OpenFreeMap.                                                                                 |
| `EXPO_PUBLIC_MAP_STYLE_URL_DARK`  | Optional. A dark style for dark mode. Default: the same style.                                                                                                                             |
| `EXPO_PUBLIC_MAP_ATTRIBUTION`     | Optional. The attribution your provider requires, shown on the map.                                                                                                                        |
| `EXPO_PUBLIC_MAP_ATTRIBUTION_URL` | Optional. The https page the attribution links to (your provider's copyright page). Default: OpenStreetMap's copyright page for the built-in style; no link for your own style without it. |

`EXPO_PUBLIC_` values are built into the app and readable by anyone who has it. Never put a secret in one; secrets stay on the server. For a web build on its own origin, add that origin to the server's `APP_ORIGINS` so the browser may read sign-in answers; a build [on the server's domain](#web-on-the-servers-domain) needs none.

## Map

MapLibre everywhere: [MapLibre GL JS](https://maplibre.org/) on the web (through `react-map-gl`) and [MapLibre Native](https://github.com/maplibre/maplibre-react-native) on iOS and Android. One style JSON works on all three, and the chargers, clusters and your position are the app's own markers.

**Demo and default: no key, no account, no cost.** The app draws its own style (`src/lib/map-style.ts`), coloured from the `map*` brand tokens in light and dark, on [OpenFreeMap](https://openfreemap.org/)'s vector tiles of OpenStreetMap data. The attribution "OpenFreeMap © OpenMapTiles © OpenStreetMap contributors" stays visible on the map, above the sheet and the tab bar; on phones also above the markers, on one line at 390 px at the default text size. OpenFreeMap is free and asks for no key, but it is a volunteer-run service with no uptime guarantee; read its terms before you rely on it in production.

**Production.** For an SLA, use a commercial provider (for example MapTiler, Stadia Maps or Protomaps on your own hosting) and set `EXPO_PUBLIC_MAP_STYLE_URL` to its style JSON. The key then sits in the app, where anyone can read it, so restrict it at the provider:

| Platform | Key requirement                                                                                                                                                 |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web      | A public key restricted to your site's domains (HTTP referrer / allowed origins).                                                                               |
| iOS      | A key restricted to your bundle identifier, where the provider supports it; otherwise a separate key per app you can rotate. MapLibre Native sends no referrer. |
| Android  | A key restricted to your package name and signing certificate, where the provider supports it; otherwise a separate key per app you can rotate.                 |

Usually that means one key per platform, each with its own usage limits. Keep the provider's attribution in `EXPO_PUBLIC_MAP_ATTRIBUTION` and its copyright page in `EXPO_PUBLIC_MAP_ATTRIBUTION_URL`. `EXPO_PUBLIC_MAP_STYLE_URL=none` draws no tiles at all, only the chargers on a plain background.

On the web, MapLibre runs its tile work in a Web Worker from its own file; `npm ci` (and `npm run build`) copy it to `public/maplibre-gl-worker.mjs`.

## Payments and push on phones

- **Stripe PaymentSheet** (`@stripe/stripe-react-native`, `src/components/AddCard.tsx`): the server makes the SetupIntent and the ephemeral key and gives the publishable key; set `STRIPE_PUBLISHABLE_KEY` on the server, nothing in the app. For Apple Pay, add your `merchantIdentifier` to the Stripe plugin in `app.json`.
- **Push** (`expo-notifications`, `src/lib/push.ts`): needs an EAS project (`npx eas init` writes `extra.eas.projectId` into `app.json`), APNs and FCM credentials in your Expo account (`eas credentials`), and `EXPO_ACCESS_TOKEN` on the server. Without a project ID the app says notifications are not available.
- Both need a development build (as the map does), not Expo Go.

## Deploy

The web build goes **on a domain of its own** (below) or **on the server's domain**.

### Web, on the server's domain

`npm run build:one-domain` in `server/` builds this app and serves it from the server: the app at `/`, the admin web at `/admin`, the API on the same origin. Set `EXPO_PUBLIC_API_URL` to that origin for the build; no `APP_ORIGINS` and no CORS. The app keeps its own package, lockfile and `npm run build`, with the same Content-Security-Policy (`connect-src` allows `'self'`, the API's origin and the map) and the same three headers as `vercel.json`, sent by the server. Paths under `/admin`, `/api`, `/ocpi` and `/_next` are the server's: the app must have no route or file there (the build refuses a file or folder of those names). How to deploy it: [server README](../server/README.md#one-domain).

**Security:** one domain is one origin, so a script flaw in the app can reach the admin web, and one there can reach the driver's session. A domain of its own for the app (for example `drive.example.com`) is the stricter layout. See [One origin, one risk](../server/README.md#one-origin-one-risk).

### Web, on Vercel

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FIvora-Charge%2Fivora-examples&root-directory=emsp-starter%2Fapp&project-name=emsp-starter-app&repository-name=emsp-starter-app)

The button deploys the web build as a static site (`vercel.json`: `npm run build`, `dist/`, every path opening the app). With no variables it is the offline demo. To connect it to your server, set `EXPO_PUBLIC_API_URL` (and the app links and map variables, if any) in the project's environment settings and redeploy: `EXPO_PUBLIC_` values are built in, so a change needs a new build. Add the site's origin to the server's `APP_ORIGINS`.

Any other static host works too: `npm run build` writes a single-page site to `dist/`; serve it with a rewrite of unknown paths to `/index.html` so links such as `/account` open the app.

**Content-Security-Policy.** The build puts a strict policy in `dist/index.html` as a `<meta>` tag and writes the same one to `dist/_headers` (read by hosts that support that file). Where your host lets you set headers, send it as a `Content-Security-Policy` header too, with `frame-ancestors 'none'` (a `<meta>` policy cannot set that). Scripts come only from the site (no inline script, no `eval`); styles allow inline ones, which React Native Web writes at run time; `connect-src` allows only the site, `EXPO_PUBLIC_API_URL` and the map (OpenFreeMap by default, or the origins of `EXPO_PUBLIC_MAP_STYLE_URL` and `_DARK`). If your map style loads tiles, glyphs or sprites from other hosts, list their origins in `MAP_CONNECT_SRC` (build time only, space-separated). `scripts/csp.mjs` makes the policy, `tests/csp.test.ts` checks it, and the e2e tests run the app under it. On Vercel, `vercel.json` sends `frame-ancestors 'none'`, `nosniff` and a referrer policy as headers; the rest of the policy stays in the `<meta>` tag, because it depends on the build's `EXPO_PUBLIC_` values.

### iOS and Android, with Expo EAS

The native apps are built with [EAS Build](https://docs.expo.dev/build/introduction/) and submitted with [EAS Submit](https://docs.expo.dev/submit/introduction/), from your own Expo account. CI makes no native store builds.

1. Make it yours first: `expo.name`, `slug` and `scheme` in `app.json`, an `ios.bundleIdentifier` and an `android.package` under your own domain (for example `com.yournetwork.app`), icons and a splash screen (see [Make it yours](../README.md#make-it-yours-in-5-minutes)).
2. `npx eas-cli login`, then `npx eas init`: it links the app to an EAS project and writes `extra.eas.projectId` into `app.json` (push notifications need it).
3. Set `EXPO_PUBLIC_API_URL` (and the map variables) for the build, as [EAS environment variables](https://docs.expo.dev/eas/environment-variables/) or in `eas.json`. Never put a secret there.
4. `npx eas build --profile preview` makes builds to install on test phones; `npx eas build --profile production` makes store builds (`eas.json`; build numbers are kept by EAS).
5. `npx eas submit --profile production` sends them to App Store Connect and Google Play.

**Store submission needs your own developer accounts:** an [Apple Developer Program](https://developer.apple.com/programs/) membership for the App Store and TestFlight, and a [Google Play Console](https://play.google.com/console/) account for Google Play, in your network's name. EAS can make and keep the signing credentials (`eas credentials`), including the APNs key and FCM credentials push needs. The stores also ask for your own listing, screenshots, privacy policy and data-safety answers: the app collects an email address, saved cards (held by Stripe), a push token and, when the driver allows it, location while the app is in use and photos for problem reports.

## Sessions on the web

The web build keeps the driver's session (a Bearer access token and a refresh token, as the server's API issues them) in `sessionStorage`: it lasts while the tab is open and is gone when it closes. Page script can read `sessionStorage`, so an injected script could take the tokens. The strict Content-Security-Policy above is the main defence: no inline or third-party script runs, and requests can go only to your server and the map. Access tokens are short-lived and refreshed.

On the server's domain the admin web shares this origin: a script there can read this storage too, in a tab that used the app ([One origin, one risk](../server/README.md#one-origin-one-risk)).

The stronger model is an `httpOnly`, `Secure`, `SameSite` cookie that page script cannot read. That needs a backend on the app's own origin (or the server on the same site) to hold the tokens and forward API calls, plus CSRF protection, so it is not part of this static build. Consider it before you run the web app for drivers in production. Phones keep the session in the keychain or keystore and are not affected.

## Limits and next steps

- The web build cannot add cards (PaymentSheet is native) and has no push notifications or QR scanner; it starts charges from a typed ID.
- The live screen asks the server every 3 seconds while it is open.
- Search finds places by the words of their name, street, postcode and city. Searching any address (geocoding) needs a geocoder service and is not included.
- RFID cards still cannot charge (owner decision): the app is the only way to charge.

## Checks

```sh
npm run format:check && npm run typecheck && npm test && npm run build
npx playwright install chromium && npm run test:e2e        # serves dist/ offline, desktop 1440 px and phone 390 px
SCREENSHOT=1 npm run test:e2e -- screenshots              # redraws docs/*.png (after npm run build; needs the network for map tiles)
```

`npm test` runs the plain TypeScript tests in Node, and the screen tests (`tests/*.test.tsx`) with React Native Web in a simulated DOM, resolving `.web` files as the web build does (`vitest.config.mts`). Tests never need credentials. The e2e tests block the map tiles, so they need no network either.
