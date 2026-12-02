// The list of chargers near the driver: today's nearest-first order, and the order a
// signed-in driver can choose, "Likely free first".
import { head, icon, when } from "./parts.mjs";

const PLACES = {
  square: [
    "Station Square",
    "400 m",
    "None of 3 free",
    "busy",
    "Usually busy at this time",
  ],
  canal: [
    "Canal Street Car Park",
    "650 m",
    "2 of 6 free",
    "free",
    "Usually busy at this time",
  ],
  market: ["Market Hall", "900 m", "1 of 2 free", "free", ""],
  depot: [
    "Riverside Depot",
    "1.2 km",
    "None of 2 free",
    "busy",
    "Usually free at this time",
  ],
  park: [
    "North Park and Ride",
    "1.8 km",
    "5 of 8 free",
    "free",
    "Usually free at this time",
  ],
};

const row = (id, hints) => {
  const [name, distance, status, kind, hint] = PLACES[id];
  return `<li><a class="row-link result" href="charger.html#${kind === "busy" && hint.includes("busy") ? "busy" : "free"}">
    <span class="grow"><strong>${name}</strong><span class="small muted">${distance} · Sample Charging Operator · €0.7139 per kWh</span></span>
    <span class="end"><span class="status ${kind}">${status}</span>${hints && hint ? `<span class="hint">${icon("clock")}${hint}</span>` : ""}</span>
  </a></li>`;
};

const list = (ids, hints) =>
  `<section class="card"><ul class="list">${ids.map((id) => row(id, hints)).join("")}</ul></section>`;

const sort = (state) => `
<div class="seg" role="group" aria-label="Order">
  <button type="button" aria-pressed="${state === "nearest"}" data-go="nearest">Nearest first</button>
  <button type="button" aria-pressed="${state === "likely"}" data-go="likely">Likely free first</button>
</div>`;

const NEAREST = ["square", "canal", "market", "depot", "park"];
const LIKELY = ["market", "canal", "square", "park", "depot"];

export const search = {
  file: "search",
  title: "Search results: likely free first",
  states: [
    ["nearest", "Nearest first"],
    ["likely", "Likely free first"],
    ["signedout", "Signed out"],
  ],
  tabs: { nearest: "map", likely: "map", signedout: "map" },
  body: (brand) => `
<div class="page">
  ${head(brand, "Chargers nearby")}
  ${when("nearest", sort("nearest") + list(NEAREST, true))}
  ${when(
    "likely",
    sort("likely") +
      list(LIKELY, true) +
      '<p class="small muted">Chargers that are free now come first, then what is usual at this hour, among places at about the same distance. A pattern, not a promise.</p>',
  )}
  ${when("signedout", list(NEAREST, false) + '<p class="small muted">As today: nearest first, with what is free now.</p>')}
</div>`,
};
