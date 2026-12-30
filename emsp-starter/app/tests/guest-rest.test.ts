import { describe, expect, it, vi } from "vitest";
import { ApiError, SAMPLE_LOCATIONS } from "../src/lib/api";
import {
  DEMO_HOLD,
  DEMO_KWH_PER_SECOND,
  createDemoCharging,
} from "../src/lib/demo-charge";
import {
  agreementFor,
  needsTick,
  receiptMoney,
  refusalOf,
  restOpen,
  type GuestQuote,
  type GuestReceipt,
  type GuestSession,
} from "../src/lib/guest";
import {
  DEMO_AGREEMENT_VERSION,
  DEMO_REST_LOCATION,
  DEMO_STARTING_MS,
  createDemoGuest,
  demoModeOf,
} from "../src/lib/guest-demo";
import { holdNote, receiptNotes, termRows } from "../src/lib/guest-words";

// The app's strings without the device's locale (expo-localization is not for Node).
vi.mock("../src/i18n", async () => {
  const { createI18n } = await import("../src/i18n/core");
  const en = (await import("../src/i18n/en.json")).default;
  const i18n = createI18n("en", en);
  return { i18n, t: i18n.t };
});

/**
 * Charge the rest in the driver app (design, Amendment 1, section 4): the agreement's
 * box before the card, the charge's page above the hold, and the receipt with two
 * charges. Sample data and the offline demo only: nothing is sent anywhere.
 */

const quote = (over: Partial<GuestQuote> = {}): GuestQuote =>
  ({
    currency: "EUR",
    holdAmount: 2500,
    mode: "charge_rest",
    limitMultiple: 3,
    limitAmount: 7500,
    wording: {
      hold: "",
      ceiling: "",
      stop: "We ask the charger to stop before the cost reaches €75.00.",
      bill: "You pay the operator's bill for this session.",
      later: "If the bill is higher, we charge the amount above €25.00.",
      card: "Stripe saves your card for this network.",
    },
    agreement: {
      version: "rest-1",
      text: "I agree.",
      maxRest: 5000,
      days: 7,
      termsUrl: null,
    },
    cardPageMinutes: 10,
    ...over,
  }) as GuestQuote;

describe("the agreement before the card", () => {
  it("Continue to card does nothing until the box is ticked, in Charge the rest only", () => {
    expect(needsTick(quote(), false)).toBe(true);
    expect(needsTick(quote(), true)).toBe(false);
    expect(needsTick(quote({ mode: "stop_at_hold" }), false)).toBe(false);
    expect(needsTick(quote({ mode: "cover_rest" }), false)).toBe(false);
    expect(needsTick(null, false)).toBe(false);
  });

  it("the start carries the version of the text that was shown, and only once ticked", () => {
    expect(agreementFor(quote(), true)).toEqual({
      version: "rest-1",
      agreed: true,
    });
    expect(agreementFor(quote(), false)).toBeNull();
    // Another mode never sends one, ticked or not.
    expect(agreementFor(quote({ mode: "stop_at_hold" }), true)).toBeNull();
    // The mode without a text to agree to: nothing can be sent.
    expect(agreementFor(quote({ agreement: null }), true)).toBeNull();
  });

  it("the server asking for the agreement is its own refusal", () => {
    expect(
      refusalOf(new ApiError("invalid", "x", undefined, "agreement_required")),
    ).toBe("agreement");
    expect(
      refusalOf(new ApiError("http_409", "x", undefined, "settings_changed")),
    ).toBe("settings");
  });

  it("the rows before the card: the bill, the later charge, the stop and the saved card; never 'not saved'", () => {
    const rows = termRows(quote());
    expect(rows.map((r) => r.id)).toEqual(["bill", "later", "stop", "card"]);
    expect(rows.map((r) => r.text).join(" ")).not.toContain("not saved");
    expect(rows[3].text).toBe("Stripe saves your card for this network.");
    // A server that sent no card line: none is made up for this mode.
    const bare = termRows(
      quote({ wording: { hold: "", ceiling: "", stop: "" } }),
    );
    expect(bare.map((r) => r.id)).toEqual(["stop"]);
    expect(bare[0].text).toContain("€75.00");
  });

  it("the other modes keep the ceiling, the stop and 'Your card is not saved.'", () => {
    for (const mode of ["stop_at_hold", "cover_rest"] as const) {
      const rows = termRows(
        quote({ mode, wording: { hold: "", ceiling: "", stop: "" } }),
      );
      expect(rows.map((r) => r.id)).toEqual(["ceiling", "stop", "card"]);
      expect(rows[0].text).toContain("never more than €25.00");
      expect(rows[2].text).toBe("Your card is not saved.");
    }
  });
});

type Pay = NonNullable<GuestSession["payment"]>;
const pay = (over: Partial<Pay> = {}): Pay =>
  ({
    status: "held",
    currency: "EUR",
    holdAmount: 2500,
    authorizedAmount: 2500,
    capturedAmount: 0,
    refundedAmount: 0,
    sessionCost: null,
    settlementMode: "charge_rest",
    limitAmount: 7500,
    stopCode: null,
    underReview: false,
    ...over,
  }) as Pay;

describe("the charge's page above the hold", () => {
  it("under the hold it names the hold and the limit; above it, that the rest is charged at the end", () => {
    const under = holdNote(pay(), {
      amount: 1200,
      currency: "EUR",
      reported: true,
    });
    expect(under.above).toBe(false);
    expect(under.text).toContain("€25.00");
    expect(under.text).toContain("€75.00");
    const over = holdNote(pay(), {
      amount: 3141,
      currency: "EUR",
      reported: true,
    });
    expect(over.above).toBe(true);
    expect(over.text).toContain(
      "€25.00 is held; the rest is charged to your card at the end",
    );
    expect(over.text).toContain("€75.00");
  });

  it("the other modes never say a rest is charged", () => {
    const note = holdNote(pay({ settlementMode: "stop_at_hold" }), {
      amount: 3141,
      currency: "EUR",
      reported: true,
    });
    expect(note.above).toBe(false);
    expect(note.text).toContain("never more than this");
  });

  it("keeps asking while a second charge is on its way, and stops once it is known", () => {
    const hold = { held: 2500, charged: 2500, refunded: 0 };
    const captured = pay({
      status: "captured",
      capturedAmount: 2500,
      sessionCost: 4000,
    });
    // An older server sends no charges: nothing to wait for.
    expect(restOpen(captured)).toBe(false);
    // Captured above the hold, and neither a second charge nor a shortfall yet.
    expect(restOpen({ ...captured, charges: { hold, rest: null } })).toBe(true);
    const rest = (status: "pending" | "succeeded" | "failed") => ({
      ...captured,
      charges: {
        hold,
        rest: {
          amount: 1500,
          status,
          charged: status === "succeeded" ? 1500 : 0,
          refunded: 0,
        },
      },
    });
    expect(restOpen(rest("pending"))).toBe(true);
    expect(restOpen(rest("succeeded"))).toBe(false);
    expect(restOpen(rest("failed"))).toBe(false);
    // A shortfall says no second charge is to come.
    expect(
      restOpen({
        ...captured,
        charges: { hold, rest: null },
        shortfall: { amount: 1500, reason: "rest_too_late", text: null },
      }),
    ).toBe(false);
    // A bill within the hold, and another mode, wait for nothing.
    expect(
      restOpen({
        ...captured,
        sessionCost: 2000,
        capturedAmount: 2000,
        charges: { hold: { ...hold, charged: 2000 }, rest: null },
      }),
    ).toBe(false);
    expect(
      restOpen({
        ...captured,
        settlementMode: "cover_rest",
        charges: { hold, rest: null },
      }),
    ).toBe(false);
    expect(restOpen(null)).toBe(false);
  });
});

const receipt = (over: Partial<GuestReceipt> = {}) =>
  ({
    currency: "EUR",
    charged: 2500,
    refunded: 0,
    shortfall: null,
    ...over,
  }) as GuestReceipt;

describe("the receipt", () => {
  const hold = { held: 2500, charged: 2500, refunded: 0 };

  it("two charges: each figure as the server sent it, their total, and that the statement shows two", () => {
    const r = receipt({
      charges: {
        hold,
        rest: { amount: 1500, status: "succeeded", charged: 1500, refunded: 0 },
      },
      totalCharged: 4000,
      totalRefunded: 0,
    });
    expect(receiptMoney(r)).toEqual({
      fromHold: 2500,
      rest: { amount: 1500, status: "succeeded", charged: 1500, refunded: 0 },
      total: 4000,
      refunded: 0,
      shortfallText: null,
    });
    expect(receiptNotes(r)).toEqual({
      two: "Your statement shows two charges for this session: €25.00 and €15.00.",
      pending: null,
      shortfall: null,
    });
  });

  it("refunds of both charges are shown as one total", () => {
    const r = receipt({
      refunded: 500,
      charges: {
        hold: { ...hold, refunded: 500 },
        rest: {
          amount: 1500,
          status: "succeeded",
          charged: 1500,
          refunded: 1500,
        },
      },
      totalCharged: 4000,
      totalRefunded: 2000,
    });
    expect(receiptMoney(r).refunded).toBe(2000);
  });

  it("a second charge on its way says so, and claims no second charge yet", () => {
    const notes = receiptNotes(
      receipt({
        charges: {
          hold,
          rest: { amount: 1500, status: "pending", charged: 0, refunded: 0 },
        },
        totalCharged: 2500,
      }),
    );
    expect(notes.two).toBeNull();
    expect(notes.pending).toBe(
      "The amount above the hold is being charged to your card.",
    );
    expect(notes.shortfall).toBeNull();
  });

  it("the rest not charged: the server's words where it sent them, else the app's; never two charges", () => {
    const failed = {
      hold,
      rest: {
        amount: 1500,
        status: "failed" as const,
        charged: 0,
        refunded: 0,
      },
    };
    const said = receiptNotes(
      receipt({
        shortfall: 1500,
        charges: failed,
        totalCharged: 2500,
        shortfallText: "  The rest, €15.00, was not charged.  ",
      }),
    );
    expect(said.two).toBeNull();
    expect(said.shortfall).toBe("The rest, €15.00, was not charged.");
    // No words from the server, and no shortfall amount either.
    expect(
      receiptNotes(receipt({ charges: failed, totalCharged: 2500 })).shortfall,
    ).toBe(
      "The rest was not charged. Nothing more will be taken from this card for this session.",
    );
  });

  it("a server older than Charge the rest: the receipt's own figures, as before", () => {
    const r = receipt({ charged: 2500, refunded: 300, shortfall: 700 });
    expect(receiptMoney(r)).toEqual({
      fromHold: 2500,
      rest: null,
      total: 2500,
      refunded: 300,
      shortfallText: null,
    });
    const notes = receiptNotes(r);
    expect(notes.two).toBeNull();
    expect(notes.pending).toBeNull();
    expect(notes.shortfall).toContain("You were charged €25.00");
  });
});

const place = SAMPLE_LOCATIONS.find((l) => l.id === DEMO_REST_LOCATION)!;
const evse = place.evses[0];
const connector = evse.connectors[0];

function setup() {
  const clock = { at: Date.parse("2026-12-06T10:00:00Z") };
  const now = () => clock.at;
  const demo = createDemoCharging(SAMPLE_LOCATIONS, now);
  const guest = createDemoGuest(SAMPLE_LOCATIONS, demo, now);
  const input = (requestId: string, over: Record<string, unknown> = {}) => ({
    requestId,
    locationId: place.id,
    evseUid: evse.uid,
    connectorId: connector.id,
    mode: "charge_rest",
    limitMultiple: 3,
    agreement: { version: DEMO_AGREEMENT_VERSION, agreed: true as const },
    ...over,
  });
  /** Seconds of charging that cost `minor` at this connector's price. */
  const secondsFor = (minor: number) => {
    const priceE4 = connector.price!.components.find(
      (c) => c.type === "ENERGY",
    )!.priceE4;
    return Math.ceil(minor / ((DEMO_KWH_PER_SECOND * priceE4) / 100));
  };
  return { clock, guest, input, secondsFor };
}

describe("the offline demo's Charge the rest", () => {
  it("one sample place shows the mode; every other keeps Stop at the hold", () => {
    expect(place.name).toBe("Ring Road Services East");
    expect(demoModeOf(place.id)).toBe("charge_rest");
    for (const l of SAMPLE_LOCATIONS)
      if (l.id !== place.id) expect(demoModeOf(l.id)).toBe("stop_at_hold");
  });

  it("the quote carries the lines and the agreement, with the hold, the limit and the most the later charge can be", async () => {
    const { guest } = setup();
    const q = await guest.quote(place.id, evse.uid, connector.id);
    expect(q.mode).toBe("charge_rest");
    expect(q.limitAmount).toBe(DEMO_HOLD * 3);
    expect(q.agreement).toMatchObject({
      version: DEMO_AGREEMENT_VERSION,
      maxRest: DEMO_HOLD * 2,
      days: 7,
    });
    expect(q.agreement!.text).toContain("may charge it once more");
    expect(q.agreement!.text).toContain("above €25.00: at most €50.00");
    expect(q.agreement!.text).toContain("within 7 days from now");
    expect(q.agreement!.text).not.toMatch(/[{}]/);
    expect(termRows(q).map((r) => r.id)).toEqual([
      "bill",
      "later",
      "stop",
      "card",
    ]);
    expect(q.wording.later).toContain("never more than €75.00");
  });

  it("a start without the tick, or for another text or mode, is refused and makes no charge", async () => {
    const { guest, input } = setup();
    await expect(
      guest.start(input("r1", { agreement: undefined })),
    ).rejects.toMatchObject({ detail: "agreement_required" });
    await expect(
      guest.start(input("r2", { agreement: { version: "old", agreed: true } })),
    ).rejects.toMatchObject({ detail: "settings_changed" });
    await expect(
      guest.start(input("r3", { mode: "stop_at_hold" })),
    ).rejects.toMatchObject({ detail: "settings_changed" });
    expect((await guest.list()).charges).toEqual([]);
    const ok = await guest.start(input("r4"));
    expect(ok.state).toBe("created");
    expect(ok.charge.payment).toMatchObject({
      settlementMode: "charge_rest",
      limitAmount: DEMO_HOLD * 3,
    });
  });

  it("a bill above the hold: the hold, then the rest as a second charge, and their total", async () => {
    const { guest, input, clock, secondsFor } = setup();
    const { charge } = await guest.start(input("r1"));
    await guest.card(charge.id, "approve");
    clock.at += DEMO_STARTING_MS + secondsFor(4000) * 1000;
    const live = await guest.session(charge.id);
    expect(live.session?.open).toBe(true);
    expect(holdNote(live.payment!, live.cost).above).toBe(true);
    await guest.stop(charge.id);
    const s = await guest.session(charge.id);
    const cost = s.payment!.sessionCost!;
    expect(cost).toBeGreaterThan(DEMO_HOLD);
    expect(cost).toBeLessThan(DEMO_HOLD * 3);
    expect(s.payment).toMatchObject({
      capturedAmount: DEMO_HOLD,
      totalCharged: cost,
      shortfall: null,
      charges: {
        hold: { held: DEMO_HOLD, charged: DEMO_HOLD, refunded: 0 },
        rest: {
          amount: cost - DEMO_HOLD,
          status: "succeeded",
          charged: cost - DEMO_HOLD,
        },
      },
    });
    expect(restOpen(s.payment)).toBe(false);
    const r = await guest.receipt(charge.id);
    expect(r).toMatchObject({
      settlementMode: "charge_rest",
      charged: DEMO_HOLD,
      totalCharged: cost,
      shortfall: null,
    });
    expect(receiptMoney(r).total).toBe(cost);
    expect(receiptNotes(r).two).toContain("two charges");
    expect(receiptNotes(r).shortfall).toBeNull();
  });

  it("a bill within the hold has no second charge", async () => {
    const { guest, input, clock } = setup();
    const { charge } = await guest.start(input("r1"));
    await guest.card(charge.id, "approve");
    clock.at += DEMO_STARTING_MS + 20_000;
    await guest.stop(charge.id);
    const r = await guest.receipt(charge.id);
    expect(r.charges).toMatchObject({ rest: null });
    expect(r.totalCharged).toBe(r.charged);
    expect(r.charged).toBeLessThanOrEqual(DEMO_HOLD);
    expect(receiptNotes(r)).toEqual({
      two: null,
      pending: null,
      shortfall: null,
    });
  });

  it("the session is stopped at its limit, and the guest never pays more than the limit", async () => {
    const { guest, input, clock, secondsFor } = setup();
    const { charge } = await guest.start(input("r1"));
    await guest.card(charge.id, "approve");
    clock.at += DEMO_STARTING_MS + (secondsFor(DEMO_HOLD * 3) + 5) * 1000;
    const s = await guest.session(charge.id);
    expect(s.session?.open).toBe(false);
    expect(s.stop.requested).toBe("session_limit_reached");
    const r = await guest.receipt(charge.id);
    expect(r.stopCode).toBe("session_limit_reached");
    expect(r.totalCharged).toBe(DEMO_HOLD * 3);
    expect(r.charges!.rest).toMatchObject({
      amount: DEMO_HOLD * 2,
      status: "succeeded",
    });
    // What is above the limit is charged to nobody, and the receipt says so.
    const over = r.sessionCost.amount - DEMO_HOLD * 3;
    expect(over).toBeGreaterThan(0);
    expect(r.shortfall).toBe(over);
    expect(r.shortfallReason).toBe("above_limit");
    expect(receiptNotes(r).shortfall).toContain("was not charged");
  });
});
