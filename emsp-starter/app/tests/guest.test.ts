import { describe, expect, it } from "vitest";
import { ApiError } from "../src/lib/api";
import type { CommandView } from "../src/lib/charging";
import {
  cardSecondsLeft,
  endKind,
  holdPlaced,
  linkTokenFrom,
  refusalOf,
  settled,
  stageOf,
  typedEmail,
  type GuestChargeView,
  type GuestSession,
} from "../src/lib/guest";
import { qrPath } from "../src/lib/qr-code";

const command = (over: Partial<CommandView> = {}): CommandView => ({
  id: "c1",
  type: "START_SESSION",
  requestId: "r1",
  status: "succeeded",
  pending: false,
  result: "ACCEPTED",
  message: "",
  peerMessage: null,
  alternatives: [],
  sessionId: null,
  createdAt: "2026-12-06T10:00:00Z",
  finishedAt: null,
  ...over,
});

const view = (over: Partial<GuestChargeView> = {}): GuestChargeView => ({
  id: "g1",
  createdAt: "2026-12-06T10:00:00Z",
  state: "card_step",
  cardStepEndsAt: "2026-12-06T10:10:00Z",
  declines: 0,
  endReason: null,
  command: null,
  payment: null,
  ...over,
});

describe("where a guest's charge is", () => {
  it("is the card page until the server says the hold is there", () => {
    expect(stageOf(view(), null)).toBe("card");
    expect(stageOf(view(), null, true)).toBe("checking");
    // Checking only means something while the card step is open.
    expect(stageOf(view({ state: "starting" }), null, true)).toBe("starting");
  });

  it("goes on from the start to the session", () => {
    expect(stageOf(view({ state: "started" }), { session: null })).toBe(
      "plugin",
    );
    const open = { session: { open: true } } as GuestSession;
    const closed = { session: { open: false } } as GuestSession;
    expect(stageOf(view({ state: "started" }), open)).toBe("charging");
    expect(stageOf(view({ state: "started" }), closed)).toBe("finished");
    expect(stageOf(view({ state: "ended" }), open)).toBe("ended");
  });

  it("knows when there is nothing more to wait for", () => {
    const base = {
      charge: view({ state: "started" }),
      session: { open: false },
    } as GuestSession;
    const paid = (status: string) =>
      ({ ...base, payment: { status } }) as unknown as GuestSession;
    expect(settled(paid("captured"))).toBe(true);
    expect(settled(paid("released"))).toBe(true);
    expect(settled(paid("held"))).toBe(false);
    expect(settled({ ...base, charge: view({ state: "ended" }) })).toBe(true);
    // A session that still runs is never settled.
    expect(
      settled({
        ...paid("captured"),
        session: { open: true },
      } as unknown as GuestSession),
    ).toBe(false);
  });
});

describe("how a start that did not charge ended", () => {
  it("names the card step's own ends by the server's reason", () => {
    for (const [endReason, kind] of [
      ["card_declined", "declined"],
      ["card_step_expired", "expired"],
      ["card_step_cancelled", "cancelled"],
    ] as const)
      expect(endKind({ endReason, command: null }).kind).toBe(kind);
  });

  it("tells a late hold, a refusal by the charger and no answer apart", () => {
    expect(
      endKind({
        endReason: null,
        command: command({ status: "hold_failed", holdCode: "paused" }),
      }),
    ).toEqual({ kind: "late", problem: "paused" });
    expect(
      endKind({
        endReason: null,
        command: command({ status: "failed", result: "EVSE_OCCUPIED" }),
      }),
    ).toEqual({ kind: "refused", problem: "occupied" });
    expect(
      endKind({ endReason: null, command: command({ status: "timed_out" }) })
        .kind,
    ).toBe("noAnswer");
  });
});

describe("what the guest's device and link hold", () => {
  it("takes a link's token from the fragment, and only a token", () => {
    const token = "a".repeat(43);
    expect(linkTokenFrom(`#${token}`)).toBe(token);
    expect(linkTokenFrom(token)).toBe(token);
    expect(linkTokenFrom("")).toBeNull();
    expect(linkTokenFrom(undefined)).toBeNull();
    expect(linkTokenFrom("#short")).toBeNull();
    expect(linkTokenFrom(`#${token}"><script>`)).toBeNull();
  });

  it("checks the email before any card page opens; none is fine", () => {
    expect(typedEmail("")).toBe("");
    expect(typedEmail("   ")).toBe("");
    expect(typedEmail(" Driver@Example.com ")).toBe("driver@example.com");
    expect(typedEmail("driver@")).toBeNull();
    expect(typedEmail("a b@example.com")).toBeNull();
  });

  it("counts the hold as placed once it was, whatever became of it", () => {
    const pay = (status: string) =>
      ({ status }) as unknown as GuestChargeView["payment"];
    expect(holdPlaced(null)).toBe(false);
    expect(holdPlaced(pay("pending"))).toBe(false);
    expect(holdPlaced(pay("failed"))).toBe(false);
    for (const s of ["held", "captured", "released"])
      expect(holdPlaced(pay(s))).toBe(true);
  });

  it("counts the card page's seconds down to zero", () => {
    const at = Date.parse("2026-12-06T10:00:00Z");
    expect(cardSecondsLeft("2026-12-06T10:10:00Z", at)).toBe(600);
    expect(cardSecondsLeft("2026-12-06T10:10:00Z", at + 599_500)).toBe(1);
    expect(cardSecondsLeft("2026-12-06T10:10:00Z", at + 700_000)).toBe(0);
  });
});

describe("refusals before any card page", () => {
  const err = (code: string, detail?: string) =>
    new ApiError(code, "x", undefined, detail);
  it("reads the server's own code first", () => {
    for (const [detail, kind] of [
      ["off", "off"],
      ["paused", "paused"],
      ["not_set_up", "paused"],
      ["currency", "currency"],
      ["no_price", "noPrice"],
      ["price_unconfirmed", "priceUnconfirmed"],
      ["limit", "limit"],
      ["blocked", "blocked"],
      ["not_supported", "notSupported"],
      ["settings_changed", "settings"],
      ["card_step_failed", "cardPage"],
    ] as const)
      expect(refusalOf(err("http_409", detail))).toBe(kind);
  });

  it("falls back on the status, and says when the device kept no guest", () => {
    expect(refusalOf(err("rate_limited"))).toBe("limit");
    expect(refusalOf(err("not_found"))).toBe("notFound");
    expect(refusalOf(err("unreachable"))).toBe("unreachable");
    expect(refusalOf(err("no_storage"))).toBe("noStorage");
    expect(refusalOf(err("http_500"))).toBe("failed");
    expect(refusalOf(new Error("x"))).toBe("failed");
  });
});

describe("the link's QR code", () => {
  it("is made on the device, with a quiet zone, the same every time", () => {
    const url = `https://drive.example.com/c/3f9a2c71-0000-4000-8000-000000000001#${"a".repeat(43)}`;
    const a = qrPath(url);
    expect(a.size).toBeGreaterThanOrEqual(21 + 8);
    expect(a.d.startsWith("M")).toBe(true);
    // Nothing is drawn in the quiet zone.
    for (const m of a.d.matchAll(/M(\d+) (\d+)h/g)) {
      expect(Number(m[1])).toBeGreaterThanOrEqual(4);
      expect(Number(m[2])).toBeGreaterThanOrEqual(4);
    }
    expect(qrPath(url)).toEqual(a);
    expect(qrPath(`${url}x`).d).not.toBe(a.d);
  });
});
