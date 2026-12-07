import { describe, expect, it } from "vitest";
import { SAMPLE_LOCATIONS } from "../src/lib/api";
import { createDemoCharging, DEMO_HOLD } from "../src/lib/demo-charge";
import {
  DEMO_CARD_PAGE_MS,
  DEMO_DECLINES,
  DEMO_STARTING_MS,
  createDemoGuest,
  demoReference,
} from "../src/lib/guest-demo";
import { stageOf } from "../src/lib/guest";

const station = SAMPLE_LOCATIONS.find((l) => l.name === "Station Square")!;
const evse = station.evses[0];
const connector = evse.connectors[0];

function setup() {
  const clock = { at: Date.parse("2026-12-06T10:00:00Z") };
  const now = () => clock.at;
  const demo = createDemoCharging(SAMPLE_LOCATIONS, now);
  const guest = createDemoGuest(SAMPLE_LOCATIONS, demo, now);
  const input = (requestId: string, email?: string) => ({
    requestId,
    locationId: station.id,
    evseUid: evse.uid,
    connectorId: connector.id,
    mode: "stop_at_hold",
    limitMultiple: 3,
    ...(email ? { email } : {}),
  });
  return { clock, guest, input };
}

describe("the offline demo's guest charging", () => {
  it("quotes the hold and the session limit of a charger with a price", async () => {
    const { guest } = setup();
    const q = await guest.quote(station.id, evse.uid, connector.id);
    expect(q.holdAmount).toBe(DEMO_HOLD);
    expect(q.limitAmount).toBe(DEMO_HOLD * 3);
    expect(q.mode).toBe("stop_at_hold");
    expect(q.cardPageMinutes).toBe(10);
    await expect(guest.quote(station.id, "nope", "1")).rejects.toMatchObject({
      code: "invalid",
    });
  });

  it("opens a card step that holds nothing and starts no charge", async () => {
    const { guest, input } = setup();
    const res = await guest.start(input("r1"));
    expect(res.state).toBe("created");
    expect(res.cardStep).toEqual({ kind: "demo" });
    expect(res.charge.state).toBe("card_step");
    expect(res.charge.payment?.status).toBe("pending");
    expect(res.charge.command).toBeNull();
    const s = await guest.session(res.charge.id);
    expect(s.session).toBeNull();
    expect(s.place?.id).toBe(station.id);
    expect(stageOf(s.charge, s)).toBe("card");
  });

  it("replays the same request and refuses a second open charge", async () => {
    const { guest, input } = setup();
    const first = await guest.start(input("r1"));
    const again = await guest.start(input("r1"));
    expect(again.state).toBe("replayed");
    expect(again.charge.id).toBe(first.charge.id);
    const other = await guest.start(input("r2"));
    expect(other.state).toBe("busy");
    expect(other.charge.id).toBe(first.charge.id);
    expect(other.cardStep).toBeNull();
  });

  it("starts the charge only when the card step is approved", async () => {
    const { guest, input, clock } = setup();
    const { charge } = await guest.start(input("r1"));
    await guest.card(charge.id, "bank");
    expect((await guest.charge(charge.id)).state).toBe("card_step");
    await guest.card(charge.id, "approve");
    // Held, starting, then the charger accepts.
    expect((await guest.charge(charge.id)).state).toBe("starting");
    clock.at += DEMO_STARTING_MS;
    const started = await guest.charge(charge.id);
    expect(started.state).toBe("started");
    expect(started.payment?.status).toBe("held");
    const s = await guest.session(charge.id);
    expect(s.session?.open).toBe(true);
    expect(s.stop.allowed).toBe(true);
    expect(s.payment?.holdAmount).toBe(DEMO_HOLD);
  });

  it("closes the card page on the third decline, with nothing held", async () => {
    const { guest, input } = setup();
    const { charge } = await guest.start(input("r1"));
    for (let i = 1; i < DEMO_DECLINES; i++) {
      const r = await guest.card(charge.id, "decline");
      expect(r.charge.state).toBe("card_step");
      expect(r.charge.declines).toBe(i);
    }
    const last = await guest.card(charge.id, "decline");
    expect(last.charge.state).toBe("ended");
    expect(last.charge.endReason).toBe("card_declined");
    expect(last.charge.payment?.status).toBe("failed");
    // Approving afterwards changes nothing.
    const late = await guest.card(charge.id, "approve");
    expect(late.charge.state).toBe("ended");
    expect((await guest.session(charge.id)).session).toBeNull();
  });

  it("ends an abandoned card page after ten minutes, and a cancel at once", async () => {
    const { guest, input, clock } = setup();
    const a = await guest.start(input("r1"));
    clock.at += DEMO_CARD_PAGE_MS;
    const gone = await guest.charge(a.charge.id);
    expect(gone.endReason).toBe("card_step_expired");
    // The next charge may start: the expired one no longer counts as open.
    const b = await guest.start(input("r2"));
    expect(b.state).toBe("created");
    const c = await guest.cancel(b.charge.id);
    expect(c.charge.endReason).toBe("card_step_cancelled");
    expect(c.charge.state).toBe("ended");
  });

  it("stops, then gives the receipt with the payment's own figures", async () => {
    const { guest, input, clock } = setup();
    const { charge } = await guest.start(input("r1"));
    await guest.card(charge.id, "approve");
    clock.at += DEMO_STARTING_MS + 20_000;
    await expect(guest.receipt(charge.id)).rejects.toMatchObject({
      code: "http_409",
    });
    await guest.stop(charge.id);
    const s = await guest.session(charge.id);
    expect(s.receipt).toBe(true);
    const r = await guest.receipt(charge.id);
    expect(r.held).toBe(DEMO_HOLD);
    expect(r.charged).toBeLessThanOrEqual(DEMO_HOLD);
    expect(r.reference).toBe(demoReference(charge.id));
    expect(r.reference).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}$/);
    expect(r.settlementMode).toBe("stop_at_hold");
  });

  it("offers a link only once the hold is placed; it can be replaced and turned off", async () => {
    const { guest, input } = setup();
    const { charge } = await guest.start(input("r1"));
    expect((await guest.link(charge.id)).link.state).toBe("no_hold");
    await guest.card(charge.id, "approve");
    const on = await guest.link(charge.id);
    expect(on.link.state).toBe("on");
    expect(on.link.url).toContain(`/c/${charge.id}#`);
    const replaced = await guest.changeLink(charge.id, "replace");
    expect(replaced.link.url).not.toBe(on.link.url);
    const off = await guest.changeLink(charge.id, "off");
    expect(off.link).toEqual({ state: "off", url: null, expiresAt: null });
    expect((await guest.changeLink(charge.id, "replace")).link.state).toBe(
      "on",
    );
  });

  it("keeps an email and allows three reports a charge", async () => {
    const { guest, input } = setup();
    const { charge } = await guest.start(input("r1", "driver@example.com"));
    expect((await guest.charge(charge.id)).hasEmail).toBe(true);
    for (let i = 0; i < 3; i++)
      await guest.report(charge.id, { category: "other", message: "x" });
    await expect(
      guest.report(charge.id, { category: "other", message: "x" }),
    ).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("lists this device's charges, newest first, and 404s a stranger's", async () => {
    const { guest, input } = setup();
    const a = await guest.start(input("r1"));
    await guest.cancel(a.charge.id);
    const b = await guest.start(input("r2"));
    const { charges } = await guest.list();
    expect(charges.map((c) => c.id)).toEqual([b.charge.id, a.charge.id]);
    await expect(guest.charge("someone-else")).rejects.toMatchObject({
      code: "not_found",
    });
  });
});
