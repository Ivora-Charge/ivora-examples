// The charger's page with what the history adds to it: typical busy hours by weekday
// and one line about this hour. The page above the section is today's.
import { button, facts, icon, when } from "./parts.mjs";

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const NAMES = [
  "Mondays",
  "Tuesdays",
  "Wednesdays",
  "Thursdays",
  "Fridays",
  "Saturdays",
  "Sundays",
];
const hour = (h) => `${String(h).padStart(2, "0")}:00`;

// Busyness per hour, 0 (usually free) to 3 (usually busy); null: not enough history.
const WORKDAY = [
  0, 0, 0, 0, 0, 0, 1, 2, 2, 1, 1, 2, 2, 1, 1, 2, 3, 3, 3, 2, 1, 1, 0, 0,
];
const WEEKEND = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 2, 2, 2, 1, 1, 1, 1, 0, 0, 0,
];
const QUIET = [
  0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 1, 1, 0, 0, 0, 0, 0,
];
const MIXED = [
  0, 0, 0, 0, 0, 0, 1, 1, 2, 2, 1, 1, 2, 2, 2, 1, 2, 2, 1, 1, 1, 0, 0, 0,
];
const gaps = (levels, from, to) =>
  levels.map((l, h) => (h >= from && h < to ? null : l));

/** The busiest run of hours of a day, in words, for the chart's text alternative. */
function inWords(levels, day) {
  const known = levels.filter((l) => l !== null);
  if (!known.length) return `${NAMES[day]}: not enough history.`;
  const top = Math.max(...known);
  const from = levels.indexOf(top);
  let to = from;
  while (levels[to + 1] === top) to += 1;
  const missing = levels.length - known.length;
  const busiest =
    top === 0
      ? "usually free all day"
      : `busiest from ${hour(from)} to ${hour(to + 1)}`;
  return `${NAMES[day]}: ${busiest}${missing ? `; not enough history for ${missing} hours` : ""}.`;
}

const chart = (levels, day, now) => `
<figure class="hours-fig">
  <div class="hours" role="img" aria-label="Typical busy hours. ${inWords(levels, day)}">
    ${levels.map((l, h) => `<span class="${l === null ? "u" : `l${l}`}${h === now ? " now" : ""}"></span>`).join("")}
  </div>
  <div class="ticks" aria-hidden="true"><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></div>
</figure>`;

/**
 * The section. `week` is a function from weekday to that day's levels; `today` and
 * `now` are the weekday and hour of the visit; `line` is the one sentence about this
 * hour, when the history is strong enough to say one.
 */
const typical = (state, { week, today, now, line, partial }) => `
<h2 class="label">Typical busy hours</h2>
${line ? `<p class="typical">${icon("clock")}<span><strong>${line[0]}</strong><br><span class="small">${line[1]}</span></span></p>` : ""}
<div class="stack" data-picker>
  <div class="days" role="radiogroup" aria-label="Day of the week">
    ${DAYS.map((d, i) => `<button type="button" role="radio" class="day" aria-checked="${i === today}" data-pick="${state}-${i}" aria-label="${NAMES[i]}">${d}</button>`).join("")}
  </div>
  ${DAYS.map((_, i) => `<div data-picked="${state}-${i}"${i === today ? "" : " hidden"}>${chart(week(i), i, i === today ? now : -1)}</div>`).join("")}
</div>
<p class="key small muted"><span><i></i>Taller is busier</span><span><i class="now"></i>This hour</span>${partial ? '<span><i class="u"></i>Not enough history yet</span>' : ""}</p>
<p class="small muted">What these chargers reported over the last 8 weeks. A pattern, not a promise: the list above shows what is free now.</p>`;

const chargers = (rows) => `
<h2 class="label">Chargers</h2>
${facts(rows.map(([name, id, status]) => [`${name}<br><span class='mono small muted'>${id}</span>`, status]))}`;

const LIVE = {
  busy: [
    ["CCS · 150 kW", "ZZ*MCK*E11", "In use"],
    ["CHAdeMO · 50 kW", "ZZ*MCK*E11", "In use"],
    ["CCS · 150 kW", "ZZ*MCK*E12", "In use"],
  ],
  free: [
    ["CCS · 150 kW", "ZZ*MCK*E11", "Free"],
    ["CHAdeMO · 50 kW", "ZZ*MCK*E11", "Free"],
    ["CCS · 150 kW", "ZZ*MCK*E12", "In use"],
  ],
};

const SECTIONS = {
  busy: {
    week: (d) => (d < 5 ? WORKDAY : WEEKEND),
    today: 1,
    now: 17,
    line: ["Usually busy at this time", "Tuesdays, from 16:00 to 19:00"],
  },
  free: {
    week: () => QUIET,
    today: 1,
    now: 10,
    line: ["Usually free at this time", "Tuesdays, from 09:00 to 11:00"],
  },
  mixed: { week: (d) => (d < 5 ? MIXED : WEEKEND), today: 1, now: 14 },
  partial: {
    week: (d) => (d === 1 ? gaps(MIXED, 0, 7) : gaps(MIXED, 0, 24)),
    today: 1,
    now: 14,
    partial: true,
  },
};

const page = (state, live, section) => `
<div class="detail">
  <div class="charge-head">
    <p class="small"><strong>Sample Charging Operator · 400 m</strong></p>
    <h1>Station Square</h1>
    <p>1 Station Square, Sample City · Car park</p>
  </div>
  <div class="detail-body">
    <h2 class="label">Price</h2>
    <p class="price"><span class="big">€0.7139</span> <span class="muted">per kWh, VAT included</span></p>
    <p>€7.26 per hour (after 45 min)</p>
    ${chargers(LIVE[live])}
    ${section ? typical(state, section) : ""}
  </div>
  <div class="detail-foot">
    <div class="row">
      ${button("Directions", { icon: "directions", variant: "secondary" })}
      ${button("Charge here", { icon: "bolt" })}
    </div>
  </div>
</div>`;

export const charger = {
  file: "charger",
  title: "Charger page: typical busy hours",
  states: [
    ["busy", "Usually busy"],
    ["free", "Usually free"],
    ["mixed", "No line to say"],
    ["partial", "Some hours unknown"],
    ["none", "Nothing shown"],
  ],
  body: () => `
${when("busy", page("busy", "busy", SECTIONS.busy), "div", "page")}
${when("free", page("free", "free", SECTIONS.free), "div", "page")}
${when("mixed", page("mixed", "free", SECTIONS.mixed), "div", "page")}
${when("partial", page("partial", "free", SECTIONS.partial), "div", "page")}
${when("none", page("none", "free", null), "div", "page")}`,
};
