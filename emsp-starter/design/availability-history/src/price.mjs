// The price section of the charger's page with what the history adds to it, and the
// price history page behind it. The lines on the charger's page use only what the
// device remembers (the price and day of the last visit); "first listed" dates come from
// the server's history, so only the price history page, a signed-in read, shows them.
import { button, card, facts, head, icon, notice, when } from "./parts.mjs";

const now = `
<p class="price"><span class="big">€0.7139</span> <span class="muted">per kWh, VAT included</span></p>
<p>€7.26 per hour (after 45 min)</p>`;

const changed = (title, text) => `
<div class="changed" role="status">
  <p class="t">${icon("receipt")}<span>${title}</span></p>
  <p class="small">${text}</p>
</div>`;

const history = button("Price history", { variant: "plain", go: "history" });

const PRICE = {
  changed:
    now +
    changed(
      "Price changed since your last visit",
      "On 3 Nov it was €0.5900 per kWh.",
    ) +
    history,
  parts:
    now +
    changed(
      "Price changed since your last visit",
      "You were last here on 3 Nov. The price has several parts, so the history lists the old and the new one in full.",
    ) +
    history,
  same: `${now}<p class="small muted">The same price as on your last visit, 3 Nov.</p>${history}`,
  often:
    now +
    notice(
      "info",
      "This price changes often",
      "It changed 9 times in the last 30 days. Check it here before you charge.",
    ) +
    history,
};

const page = (state) => `
<div class="detail">
  <div class="charge-head">
    <p class="small"><strong>Sample Charging Operator · 400 m</strong></p>
    <h1>Station Square</h1>
    <p>1 Station Square, Sample City · Car park</p>
  </div>
  <div class="detail-body">
    <h2 class="label">Price</h2>
    ${PRICE[state]}
    <h2 class="label">Chargers</h2>
    ${facts([
      [
        "CCS · 150 kW<br><span class='mono small muted'>ZZ*MCK*E11</span>",
        "Free",
      ],
      [
        "CCS · 150 kW<br><span class='mono small muted'>ZZ*MCK*E12</span>",
        "In use",
      ],
    ])}
  </div>
  <div class="detail-foot">
    <div class="row">
      ${button("Directions", { icon: "directions", variant: "secondary" })}
      ${button("Charge here", { icon: "bolt" })}
    </div>
  </div>
</div>`;

const version = (when_, amount, rest) =>
  `<li><span class="small muted">${when_}</span><span class="amount">${amount}</span><span>${rest}</span></li>`;

const versions = card(
  `<ul class="versions">
    ${version("Now, first listed 18 Nov 2026", "€0.7139 per kWh", "VAT included · €7.26 per hour after 45 min")}
    ${version("3 Oct to 18 Nov 2026", "€0.5900 per kWh", "VAT included · €7.26 per hour after 45 min")}
    ${version("14 Jul to 3 Oct 2026", "€0.5500 per kWh", "VAT included · no time fee")}
  </ul>`,
  { title: "CCS · 150 kW", icon: "receipt" },
);

const about = `
<p class="small muted">Each date is the day this app first saw that price from the operator, which can be a day or more after the operator changed it. Rates that depend on the time of day are parts of one price, not changes.</p>
<p class="small muted">Kept for 24 months. You pay what the operator bills for your session.</p>`;

export const price = {
  file: "price",
  title: "Price changes and price history",
  states: [
    ["changed", "Changed since last visit"],
    ["parts", "Changed, several parts"],
    ["same", "No change"],
    ["often", "Changes often"],
    ["history", "Price history"],
  ],
  body: (brand) => `
${["changed", "parts", "same", "often"].map((s) => when(s, page(s), "div", "page")).join("")}
<div class="page" data-show="history">
  ${head(brand, "Price history", "#changed")}
  <div>
    <p class="place">Station Square</p>
    <p class="small muted">1 Station Square, Sample City · Sample Charging Operator</p>
  </div>
  ${versions}
  ${about}
</div>`,
};
