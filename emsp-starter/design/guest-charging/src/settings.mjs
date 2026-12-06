// Amendment 1 (AMENDMENT-1.md): the operator's setting, in the admin web. Drawn with this
// folder's kit to show the content, the rules and the words. The built screen is a place
// in the admin and takes the admin's own layout (../admin-redesign).
import { button, card, facts, logo, notice, when } from "./parts.mjs";

const MODES = {
  rest: [
    "Charge the rest",
    "Capture the hold, then charge the amount above it to the same card when the bill arrives. The guest agrees to that before the card page, and the card is saved until the charge is settled. You bear what a refused second charge leaves unpaid, and any part of a bill above the session limit.",
  ],
  stop: [
    "Stop at the hold",
    "Ask the charger to stop as the cost nears the hold. The guest never pays more than the hold and no card is saved. Exact only where operators report the running cost.",
  ],
  cover: [
    "Cover the rest",
    "Never charge more than the hold and never stop near it. You bear every amount above the hold, including any part of a bill above the session limit. No card is saved.",
  ],
};

const choice = (
  id,
  { checked = false, tag = "", off = "", note = "" } = {},
) => `
<button type="button" role="radio" aria-checked="${checked}" class="choice tall"${off ? " disabled" : ""}>
  <span class="dot" aria-hidden="true"></span>
  <span class="grow"><span><strong>${MODES[id][0]}</strong>${tag ? `<span class="tag">${tag}</span>` : ""}</span><span class="small">${off || MODES[id][1]}${note ? ` ${note}` : ""}</span></span>
</button>`;

const mode = (state, choices, after = "") =>
  card(
    `<p class="small muted">What happens when a guest's session costs more than the hold. A change applies to charges started after you save. A charge keeps the mode it started with.</p>
    <div role="radiogroup" aria-label="Settlement mode" class="choices">${choices}</div>
    ${after}`,
    { title: "Settlement mode", icon: "card" },
  );

// While the second charge is not built (Amendment 1, section 12; N4 and N7): Charge
// the rest is shown and cannot be chosen, nothing is preselected, and Stop at the hold
// says what it does where no running cost is reported (decision A7, option (i)).
const locked = mode(
  "locked",
  choice("rest", {
    off: "Not available in this version: the second charge is not built yet.",
  }) +
    choice("stop", {
      note: "Available from the first charge. Where an operator reports no running cost, the charge is stopped on this server's estimate of the cost at the listed price; you bear what the estimate misses.",
    }) +
    choice("cover"),
);

const limit = (state) =>
  card(
    `<div class="field">
      <label for="multiple-${state}">Times the hold</label>
      <div class="multiple"><input id="multiple-${state}" class="mono" inputmode="numeric" value="3" aria-describedby="multiple-hint-${state}"><span>= <strong>€75.00</strong>, $75.00, £75.00</span></div>
      <p id="multiple-hint-${state}" class="small muted">A whole number from 2 to 5. In every mode the server asks the charger to stop before a guest session's cost reaches this, and asks any guest session to stop after 24 hours. A guest is never charged more than this for one session.</p>
    </div>
    ${facts([
      [
        "A guest pays at most",
        "€75.00 in Charge the rest, €25.00 in the other modes",
      ],
      ["You bear, per session", "Up to about €50.00, in any mode"],
    ])}
    <p class="small muted">You bear it when a second charge is refused, in Cover the rest, and in Stop at the hold when the stop comes too late. A stop is a request: what a bill is above €75.00 is yours as well.</p>`,
    { title: "Session limit", icon: "stop" },
  );

const running = (rows, after = "") =>
  card(
    `${facts(rows)}
    <p class="small muted">Sessions of the last 30 days whose updates carried a cost before the bill, by operator. Stop at the hold depends on it.</p>${after}`,
    { title: "Running cost", icon: "bolt" },
  );

const reported = running([
  ["Sample Charging Operator", "41 of 41 sessions"],
  ["Other Sample Operator", "12 of 12 sessions"],
]);

const month = card(
  `${facts([
    ["Guest charges", "212"],
    ["Cost more than the hold", "37 (17%)"],
    ["Rest charged to the card", "€412.80, 34 charges"],
    ["Borne by you", "€61.35, 5 charges", true],
  ])}
  <p class="small muted">Borne by you: 3 second charges not paid, 2 bills above the session limit. If many charges cost more than the hold, raise the hold (<span class="mono">HOLD_AMOUNTS</span>).</p>
  ${button("Open these payments", { variant: "secondary" })}`,
  { title: "Last 30 days", icon: "receipt" },
);

const save = button("Save", { icon: "check" });

export const settings = {
  file: "settings",
  title: "Amendment 1: Settings, guest charging (admin)",
  states: [
    ["current", "In use"],
    ["blocked", "No running cost"],
    ["change", "Changing the mode"],
    ["first", "Not chosen yet"],
    ["locked", "Second charge not built"],
  ],
  body: (brand) => `
<div class="page wide">
  <header class="head">
    <div class="grow"><p class="crumb">Admin / Settings</p><h1>Guest charging</h1></div>
    ${logo(brand)}
  </header>
  ${when(
    "first",
    notice(
      "info",
      "Choose a settlement mode to finish",
      "Guest charging stays off until a mode is saved here, even with GUEST_CHARGING on. The recommended mode is selected.",
    ),
  )}
  <div class="cols">
    <div class="stack">
      ${when(
        "current",
        mode(
          "current",
          choice("rest", { checked: true, tag: "In use" }) +
            choice("stop") +
            choice("cover"),
        ) +
          limit("current") +
          save,
      )}
      ${when(
        "blocked",
        mode(
          "blocked",
          choice("rest", { checked: true, tag: "In use" }) +
            choice("stop", {
              off: "Not available: no session of the last 30 days reported its cost before the bill. Without it the server cannot tell when a charge nears the hold.",
            }) +
            choice("cover"),
        ) +
          limit("blocked") +
          save,
      )}
      ${when(
        "change",
        mode(
          "change",
          choice("rest", { tag: "In use" }) +
            choice("stop") +
            choice("cover", { checked: true }),
          notice(
            "warning",
            "Change to Cover the rest?",
            "From the next guest charge, nothing above the hold is charged: you bear it, about €50.00 a session at this limit, and more if a charger does not stop. The 2 guest charges running now keep Charge the rest.",
          ) +
            `<div class="row">${button("Cancel", { variant: "secondary", go: "current" })}${button("Change the mode")}</div>`,
        ) + limit("change"),
      )}
      ${when("locked", locked + limit("locked") + save)}
      ${when(
        "first",
        mode(
          "first",
          choice("rest", { checked: true, tag: "Recommended" }) +
            choice("stop") +
            choice("cover"),
        ) +
          limit("first") +
          save,
      )}
    </div>
    <div class="stack">
      ${when("current change first locked", reported)}
      ${when(
        "blocked",
        running(
          [
            ["Sample Charging Operator", "0 of 41 sessions"],
            ["Other Sample Operator", "0 of 12 sessions"],
          ],
          notice(
            "warning",
            "No operator reports the running cost",
            "Sessions through the roaming hub reach this server without a cost until the bill. Charge the rest and Cover the rest do not need it.",
          ),
        ),
      )}
      ${when("current blocked change", month)}
      ${card(
        facts([
          ["Guest charging", "On"],
          ["Hold", "€25.00, $25.00, £25.00"],
        ]) +
          '<p class="small muted">Set by <span class="mono">GUEST_CHARGING</span> and <span class="mono">HOLD_AMOUNTS</span> where the server is deployed.</p>',
        { title: "Set elsewhere" },
      )}
    </div>
  </div>
</div>`,
};
