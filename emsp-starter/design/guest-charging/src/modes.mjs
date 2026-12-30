// Amendment 1 (AMENDMENT-1.md): what a guest sees in the two settlement modes that
// differ from the accepted design. "Stop at the hold" is the accepted design and keeps
// its screens (start.html#ready, session.html#capped, receipt.html#above).
import {
  button,
  card,
  charge,
  head,
  icon,
  lane,
  notice,
  when,
} from "./parts.mjs";
import { field, note } from "./card.mjs";
import { payment, receiptOf, trip } from "./receipt.mjs";
import { help, numbers } from "./session.mjs";
import { connectors, place, price } from "./start.mjs";
import { keepRow } from "./status.mjs";

const hold =
  '<p class="hold"><span class="big">€25.00</span> <span>held on your card now, in euros (EUR)</span></p>';

const email = (state) => `
<div class="field">
  <label for="email-${state}">Email <span class="muted">(optional)</span></label>
  <input id="email-${state}" type="email" autocomplete="email" placeholder="you@example.com" aria-describedby="email-hint-${state}">
  <p id="email-hint-${state}" class="small muted">For your receipt and a link to this charge. Stripe's card page asks for an email too; we keep one only if you type it here.</p>
</div>`;

const underText =
  'Nothing is held until your bank approves. The card page stays open for 10 minutes. By continuing you accept the network\'s <a href="#" aria-disabled="true">terms</a> and <a href="#" aria-disabled="true">privacy notice</a>.';
const under = `<p class="small muted">${underText}</p>`;

const term = (html) => `<li>${icon("check")}<span>${html}</span></li>`;

/** Charge the rest: the guest agrees to a later charge and to the card being saved for it. */
const payRest = (brand) =>
  card(
    `${hold}
  <ul class="terms">
    ${term("You pay the operator's bill for this session. Up to €25.00 it comes from the hold, and the rest of the hold is released.")}
    ${term("If the bill is higher, we charge the amount above €25.00 to the same card when the bill arrives, usually within minutes. In total you pay <strong>never more than €75.00</strong> for this session.")}
    ${term("We ask the charger to stop before the cost reaches €75.00.")}
    ${term("Stripe saves your card for this network until this charge is settled, at most 7 days from now. Then it is deleted. It is used for nothing else.")}
  </ul>
  <button type="button" role="checkbox" aria-checked="false" id="agree" class="choice tall">
    <span class="dot" aria-hidden="true">${icon("check")}</span>
    <span class="grow">I agree that ${brand.name} saves this card and may charge it once more, without asking me again, for the part of this session's bill above €25.00: at most €50.00, within 7 days from now.</span>
  </button>
  ${email("rest")}
  <a class="btn primary" href="modes.html#cardpage" aria-disabled="true" data-needs="agree" aria-describedby="agree-hint">${icon("card")}<span>Continue to card</span></a>
  <p id="agree-hint" class="small muted">Tick the box to continue. ${underText}</p>`,
    { title: "Pay as a guest", icon: "card" },
  );

/** Cover the rest: the accepted wording, without the stop near the hold. */
const payCover = card(
  `${hold}
  <ul class="terms">
    ${term("You pay the operator's bill for this session, <strong>never more than €25.00</strong>. The rest is released.")}
    ${term("The network may stop a session that runs unusually long.")}
    ${term("Your card is not saved.")}
  </ul>
  ${email("cover")}
  ${button("Continue to card", { icon: "card", href: "card.html#page" })}
  ${under}`,
  { title: "Pay as a guest", icon: "card" },
);

const confirm = (pay) => `
${lane(0)}
<div class="cols">
  <div class="stack">${place}${connectors}${price}</div>
  <div class="stack">${pay}</div>
</div>`;

/** The cost against the session limit, with the hold marked. */
const span = (cost, percent) => `
<div class="meter">
  <p><strong>${cost}</strong> so far. <strong>€25.00</strong> is held; the rest is charged to your card at the end.</p>
  <div class="bar" role="meter" aria-label="Cost against this session's limit" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}" aria-valuetext="${cost} of the €75.00 limit">
    <span class="fill" style="width:${percent}%"></span><span class="mark" style="left:33.3%"></span>
  </div>
  <p class="small muted">The mark is your hold. The bar ends at this session's limit, €75.00; we ask the charger to stop before it.</p>
</div>`;

const two = (main, aside) =>
  `<div class="cols"><div class="stack">${main}</div><div class="stack">${aside}</div></div>`;

const session = trip("53.4 kWh", "38 min", "14:54");

export const modes = {
  file: "modes",
  title: "Amendment 1: paying, by settlement mode",
  states: [
    ["rest", "Charge the rest: agree"],
    ["cardpage", "Card page"],
    ["over", "Above the hold"],
    ["limit", "Stopped at the limit"],
    ["two", "Receipt: two charges"],
    ["unpaid", "Receipt: rest not charged"],
    ["cover", "Cover the rest: confirm"],
    ["covered", "Receipt: rest covered"],
  ],
  body: (brand) => `
<div class="page wide">
  ${when("rest cover", head(brand, "Confirm and pay", "start.html#charger"))}
  ${when("cardpage", '<h1 class="sr">The card step when the card is saved (illustration)</h1>', "div", "")}
  ${when("over limit", head(brand, "Your charge", "charging.html#open"))}
  ${when("two unpaid covered", head(brand, "Receipt", "charging.html#open"))}
  ${when("rest", confirm(payRest(brand)))}
  ${when("cover", confirm(payCover))}
  ${when(
    "cardpage",
    `${note("Drawn to show the step, not the design: Stripe's hosted page. This server sets the name, the amount and the message above the button. The line about saving the card is Stripe's own notice, in Stripe's words, which this drawing does not copy.")}
    <div class="stripe">
      <p class="s-url mono">checkout.stripe.com</p>
      <div class="s-cols">
        <div>
          <p class="s-merchant">${brand.name}</p>
          <p class="s-muted">Hold for charging at Station Square</p>
          <p class="s-amount">€25.00</p>
        </div>
        <div class="stack">
          ${field("rest-email", "Email", "driver@example.com")}
          ${field("rest-number", "Card information", "4242 4242 4242 4242")}
          <div class="s-row">${field("rest-expiry", "Expiry", "12 / 29")}${field("rest-cvc", "CVC", "123")}</div>
          ${field("rest-name", "Name on card", "A. Driver")}
          <p class="s-message">This places a <strong>€25.00 hold</strong>. If your session costs more, the amount above €25.00, at most €50.00, is charged to this card when the bill arrives. <a href="#" aria-disabled="true">Terms</a></p>
          <p class="s-muted s-message">[Stripe's notice that ${brand.name} saves this card for a later payment]</p>
          <a class="s-pay" href="status.html#confirming">Pay</a>
          <p class="s-muted s-back"><a href="#rest">Back to ${brand.name}</a></p>
        </div>
      </div>
    </div>`,
  )}
  ${when(
    "over",
    two(
      charge(
        "Charging",
        `${numbers("44.0 kWh", "31 min", "€31.41")}
        ${span("€31.41", 42)}
        ${button("Stop charging", { icon: "stop" })}`,
      ),
      keepRow + help,
    ),
  )}
  ${when(
    "limit",
    two(
      charge(
        "Charging finished",
        `${numbers("94.2 kWh", "48 min", "€67.61", "Cost when we asked to stop, as the operator reported it")}
        ${notice("warning", "Stopped at this session's limit", "We asked the charger to stop as the cost neared €75.00, the most one guest session can cost. To charge more, start a new charge.")}
        <p class="small muted">The final bill can differ a little. You are never charged more than €75.00 for this session.</p>
        ${button("Receipt", { icon: "receipt", go: "two" })}`,
      ),
      keepRow + help,
    ),
  )}
  ${when(
    "two",
    receiptOf(
      session,
      payment(
        [
          ["Session cost", "€38.12 incl. VAT"],
          ["Held on your card", "€25.00"],
          ["Charged from the hold", "€25.00"],
          ["Charged after the session", "€13.12"],
          ["Charged to your card in total", "€38.12", true],
        ],
        "<p class='small muted'>Your statement shows two charges for this session: €25.00 and €13.12. Your card is no longer saved.</p>",
      ),
    ),
  )}
  ${when(
    "unpaid",
    receiptOf(
      session,
      payment(
        [
          ["Session cost", "€38.12 incl. VAT"],
          ["Held on your card", "€25.00"],
          ["Charged to your card", "€25.00", true],
        ],
        notice(
          "warning",
          "The rest was not charged",
          "Your bank did not approve the €13.12 above the hold. Nothing more will be taken from this card for this session. Your card is no longer saved.",
        ),
      ),
    ),
  )}
  ${when(
    "covered",
    receiptOf(
      session,
      payment(
        [
          ["Session cost", "€38.12 incl. VAT"],
          ["Held on your card", "€25.00"],
          ["Charged to your card", "€25.00", true],
        ],
        notice(
          "info",
          "This session cost more than your hold",
          "You paid the €25.00 held. The network covers the rest, €13.12.",
        ),
      ),
    ),
  )}
</div>`,
};
