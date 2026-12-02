// The operator's settings, in the admin web: the recording switch and retention, each
// peer's permitted use, its pull frequency, and deleting a peer's history. Drawn with
// this folder's kit to show the content, the rules and the words. The built screens are
// places in the admin and take the admin's own layout (../admin-redesign).
import { button, card, facts, icon, logo, notice, when } from "./parts.mjs";

const PEER = "Sample Charging Operator";
const ADMIN = "admin@example.com";

const terms = notice(
  "warning",
  "Check your agreements first",
  "Roaming agreements commonly allow what you receive to be used only to serve your own drivers. Read your hub's and each operator's terms before you turn this on, and again before any other use.",
);

const recording = (on) =>
  card(
    on
      ? `${facts([
          ["Recording", "On"],
          ["Turned on", `3 Oct 2026, by ${ADMIN}`],
        ])}
        <p class="small muted">Status and price changes are recorded as they arrive, for peers that allow it. Signed-in drivers see the hints once a charger has enough history.</p>
        ${button("Turn off", { variant: "secondary" })}`
      : `${facts([["Recording", "Off"]])}
        <p class="small muted">Nothing is recorded and drivers see no hints. This is how every deployment starts.</p>
        ${terms}
        ${button("Turn on recording", { icon: "chart", go: "on" })}
        <p class="small muted">Recorded as ${ADMIN}. Turning it on needs an admin signed in by email; the shared admin secret can only turn it off.</p>`,
    { title: "Recording", icon: "chart" },
  );

const number = (id, label, value, unit, hint) => `
<div class="field">
  <label for="${id}">${label}</label>
  <div class="with-unit"><input id="${id}" class="mono" inputmode="numeric" value="${value}" aria-describedby="${id}-hint"><span>${unit}</span></div>
  <p id="${id}-hint" class="small muted">${hint}</p>
</div>`;

const retention = card(
  `${number("raw", "Status changes", 7, "days", "2 to 90. Every single change, as received. No hint needs them once they are rolled up.")}
  ${number("rollup", "Roll-ups by hour and weekday", 8, "weeks", "4 to 26. What the busy-hours chart is drawn from.")}
  ${number("tariffs", "Price versions", 24, "months", "1 to 36, and at most 200 versions of one tariff.")}
  ${number("budget", "Size budget", 250, "MB", "50 or more. Recording pauses while the store is larger, so it cannot fill the database it shares with payments.")}
  ${button("Save", { icon: "check" })}`,
  { title: "How long it is kept, and how large", icon: "clock" },
);

const peerRow = (name, role, use, by, go) => `
<li>
  <div class="top"><span><strong>${name}</strong><br><span class="small muted">${role}</span></span><span><strong>${use}</strong></span></div>
  <p class="small muted">${by}</p>
  ${button("Change", { variant: "secondary", go })}
</li>`;

const peers = card(
  `<ul class="peers">
    ${peerRow(PEER, "CPO · ZZ-MCK", "Drivers only", "The default. Nobody has changed it.", "peer")}
    ${peerRow("Sample Roaming Hub", "Hub · 14 trusted parties", "Drivers only", "The default, for all of its parties.")}
    ${peerRow("Other Sample Operator", "CPO · ZZ-OSO", "No history", `Set by ${ADMIN} on 12 Nov 2026.`)}
  </ul>`,
  { title: "Permitted use, by peer", icon: "shield" },
);

const stored = (paused) =>
  card(
    `${facts([
      ["Status changes", paused ? "1,206,800" : "412,300"],
      ["Roll-up days", "286,000"],
      ["Price versions", "1,140"],
      ["Size", paused ? "262 MB of 250 MB" : "96 MB of 250 MB"],
      ["Last roll-up", "Today 04:12 UTC, nothing waiting"],
    ])}
  <p class="small muted">Counts only. No page of the admin shows, lists or downloads what is stored.</p>`,
    { title: "Stored now", icon: "receipt" },
  );

const paused = notice(
  "warning",
  "Recording is paused: the store is over its size budget",
  "Nothing new has been recorded since 1 Dec 2026 at 09:40 UTC. Live status, today's prices and payments are not affected. Drivers keep the hints they have for 3 days. Shorten how long status changes are kept, set a peer whose chargers your drivers do not use to No history, or raise the budget. Recording starts again by itself, from a fresh reading of every charger.",
);

const USES = {
  drivers: [
    "Drivers only",
    "Record its status and price changes, and use them only for the hints your own drivers see in the app. No export, no download, no other use.",
  ],
  none: [
    "No history",
    "Record nothing from this peer. Its chargers keep their live status and today's price. What is already stored from it is deleted. This choice is kept if the peer is unregistered and registered again.",
  ],
  wider: [
    "Wider use",
    "Only when your agreement with this peer allows it in writing. Nothing in this server uses the mark yet: it is what any export or other use you add must check first. Your name and the time are recorded.",
  ],
};

const use = (id, { checked = false, tag = "" } = {}) => `
<button type="button" role="radio" aria-checked="${checked}" class="choice tall">
  <span class="dot" aria-hidden="true"></span>
  <span class="grow"><span><strong>${USES[id][0]}</strong>${tag ? `<span class="tag">${tag}</span>` : ""}</span><span class="small">${USES[id][1]}</span></span>
</button>`;

const permitted = (picked, after) =>
  card(
    `<p class="small muted">What you may do with the status and price data this peer sends. A new peer starts as Drivers only.</p>
    <div role="radiogroup" aria-label="Permitted use" class="choices">
      ${use("drivers", { checked: picked === "drivers", tag: "In use" })}
      ${use("none", { checked: picked === "none" })}
      ${use("wider", { checked: picked === "wider" })}
    </div>
    ${after}`,
    { title: "Permitted use of its data", icon: "shield" },
  );

const confirmWider = `
${notice(
  "warning",
  `Mark ${PEER} as allowing wider use?`,
  "Nothing in your agreement is checked by this server: the mark is your statement that it allows more than serving your own drivers. It is written to the audit log with your name.",
)}
<div class="field">
  <label for="basis">Where the agreement allows it</label>
  <textarea id="basis" aria-describedby="basis-hint">Roaming agreement of 4 May 2026, clause 9.2</textarea>
  <p id="basis-hint" class="small muted">The document and clause, for whoever reads the audit log later. Required.</p>
</div>
<button type="button" role="checkbox" aria-checked="false" id="read" class="choice tall">
  <span class="dot" aria-hidden="true">${icon("check")}</span>
  <span class="grow">I have read the agreement with this peer, and it allows this use of its data.</span>
</button>
<div class="row">
  ${button("Cancel", { variant: "secondary", go: "peer" })}
  <a class="btn primary" href="#" aria-disabled="true" data-needs="read" aria-describedby="read-hint"><span>Mark as wider use</span></a>
</div>
<p id="read-hint" class="small muted">Tick the box to continue. Recorded as ${ADMIN}, 1 Dec 2026 14:12 UTC.</p>`;

const pulls = card(
  `${number("floor", "Fastest this peer allows", 15, "minutes", "From your agreement or the peer's documentation. Ask the peer if it does not say.")}
  ${number("locations", "Pull statuses and locations every", 15, "minutes", "Never under the limit above. This peer pushes status changes, so the pull only repairs what a push missed.")}
  ${number("prices", "Pull tariffs every", 60, "minutes", "This peer has sent no tariff push, so its price history is only as fine as this pull.")}
  ${button("Save", { icon: "check" })}`,
  { title: "Pulls", icon: "pull" },
);

const remove = card(
  `<p class="small muted">Deleted by itself when this peer is unregistered. Delete it here when the peer asks, or when your agreement ends.</p>
  ${button("Delete this peer's history", { icon: "trash", variant: "secondary", go: "delete" })}`,
  { title: "Delete", icon: "trash" },
);

const confirmDelete = card(
  `${notice(
    "warning",
    `Delete the history of ${PEER}?`,
    "412,300 status changes, 286,000 roll-up days and 1,140 price versions. Drivers stop seeing hints for its chargers at once. Live status and today's prices stay. This cannot be undone.",
  )}
  <button type="button" role="checkbox" aria-checked="false" id="stop" class="choice tall">
    <span class="dot" aria-hidden="true">${icon("check")}</span>
    <span class="grow">Also stop recording from this peer (set it to No history).</span>
  </button>
  <div class="row">
    ${button("Cancel", { variant: "secondary", go: "peer" })}
    ${button("Delete", { icon: "trash", go: "deleting" })}
  </div>`,
  { title: "Delete", icon: "trash" },
);

const deleting = notice(
  "info",
  `Deleting the history of ${PEER}`,
  `298,000 rows left. Hints for its chargers are already off. This page removes the rest while it is open; closed, the scheduled job carries on, and all of it is gone by 4 Dec 2026 at 14:12 UTC at the latest. Asked for by ${ADMIN} on 1 Dec 2026 at 14:12 UTC.`,
);

const header = (brand, crumb, title, states) => `
<header class="head" data-show="${states}">
  <div class="grow"><p class="crumb">${crumb}</p><h1>${title}</h1></div>
  ${logo(brand)}
</header>`;

export const settings = {
  file: "settings",
  title: "Settings and peers (admin)",
  states: [
    ["off", "Off (the default)"],
    ["on", "On"],
    ["paused", "Paused (over budget)"],
    ["peer", "A peer"],
    ["wider", "Marking wider use"],
    ["delete", "Deleting"],
    ["deleting", "Being deleted"],
  ],
  body: (brand) => `
<div class="page wide">
  ${header(brand, "Admin / Settings", "Availability and price history", "off on paused")}
  ${header(brand, "Admin / Peers", PEER, "peer wider delete deleting")}
  ${when("deleting", deleting)}
  ${when("paused", paused)}
  <div class="cols">
    <div class="stack">
      ${when("off", recording(false))}
      ${when("on paused", recording(true) + retention)}
      ${when("peer delete deleting", permitted("drivers", button("Save", { icon: "check" })))}
      ${when("wider", permitted("wider", confirmWider))}
    </div>
    <div class="stack">
      ${when("off on paused", peers)}
      ${when("on", stored(false))}
      ${when("paused", stored(true))}
      ${when("peer wider", pulls + remove)}
      ${when("delete", confirmDelete)}
      ${when("deleting", pulls)}
    </div>
  </div>
</div>`,
};
