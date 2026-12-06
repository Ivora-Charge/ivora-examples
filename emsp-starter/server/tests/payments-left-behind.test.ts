import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { setAccountStoreForTests } from "@/lib/accounts/registry";
import { MemoryAccountStore } from "@/lib/accounts/store";
import {
  CLAIM_TTL_MS,
  expireCommands,
  startSession,
  type CommandDeps,
} from "@/lib/commands/manage";
import { setPreAuthForTests } from "@/lib/commands/pre-auth";
import { setCommandStoreForTests } from "@/lib/commands/registry";
import {
  MemoryCommandStore,
  type Command,
  type FinalStatus,
} from "@/lib/commands/store";
import { setLocationStoreForTests } from "@/lib/locations/registry";
import { locationAppId } from "@/lib/locations/search";
import { MemoryLocationStore } from "@/lib/locations/store";
import { createMockCpo, type MockCpo } from "@/lib/mock-cpo";
import type { ClientOptions } from "@/lib/ocpi/client";
import { connectToCpo } from "@/lib/ocpi/handshake";
import { setPeerStoreForTests } from "@/lib/ocpi/registry";
import { MemoryPeerStore, type Peer } from "@/lib/ocpi/store";
import { paymentsPreAuth, placeHold } from "@/lib/payments/hold";
import { onPaymentEvent, type PaymentEvent } from "@/lib/payments/events";
import { LEFT_BEHIND_LIMIT, listLeftBehind } from "@/lib/payments/left-behind";
import { installPaymentListeners } from "@/lib/payments/listen";
import {
  paymentDeps,
  setPaymentStoreForTests,
  setStripeForTests,
  type PaymentDeps,
} from "@/lib/payments/registry";
import {
  ENDED_START_WAIT_MS,
  OUTSIDE_LOOKUP_EVERY_MS,
  OUTSIDE_LOOKUP_FOR_MS,
  OUTSIDE_LOOKUPS_PER_PASS,
  SWEEP_BUDGET_MS,
  keepHoldForSession,
  releaseForReview,
  settleCdr,
  sweepPayments,
} from "@/lib/payments/settle";
import { paymentView } from "@/lib/payments/routes";
import {
  MemoryPaymentStore,
  underReviewForDriver,
  type Payment,
  type PaymentStore,
} from "@/lib/payments/store";
import {
  StripeError,
  stripeClient,
  type PaymentIntent,
  type StripeApi,
} from "@/lib/payments/stripe";
import { handleEvent } from "@/lib/payments/webhook";
import { POST as webhookPOST } from "@/app/api/webhooks/stripe/route";
import { setSessionStoreForTests } from "@/lib/sessions/registry";
import {
  MemorySessionStore,
  type StoredCdr,
  type StoredSession,
} from "@/lib/sessions/store";
import { createAppToken } from "@/lib/tokens/manage";
import { setTokenStoreForTests } from "@/lib/tokens/registry";
import { MemoryTokenStore } from "@/lib/tokens/store";
import { createMockStripe, type MockStripe } from "./support/mock-stripe";
import {
  emspHandler,
  inProcessNetwork,
  installNetwork,
  LIVE_ENV,
  uninstallNetwork,
} from "./support/network";

/**
 * Holds a start left behind. A start that ends without charging releases its card hold
 * (or queues it for release) in one write after the command has ended. When that write
 * is lost, or the server stops before the hold is recorded, the payment sweep takes the
 * payment ENDED_START_WAIT_MS after the start ended, unless a session or a CDR came.
 * Everything here runs against the in-process Stripe and CPO mocks.
 */
const DRIVER = "driver-1";
const KEY = "sk_test_mock0123456789";
const WHSEC = "whsec_mocksecret0123456789";
const client: ClientOptions = { retries: 0, timeoutMs: 500 };
const MINUTE = 60_000;
const WAIT_MIN = ENDED_START_WAIT_MS / MINUTE;

let peers: MemoryPeerStore;
let tokens: MemoryTokenStore;
let locations: MemoryLocationStore;
let commands: MemoryCommandStore;
let sessions: MemorySessionStore;
let accounts: MemoryAccountStore;
let payments: MemoryPaymentStore;
let stripe: MockStripe;
let realStripe: StripeApi;
let cpo: MockCpo;
let one: Peer;
let uninstall: () => void;
const saved = { ...process.env };

/** Store calls that fail like a database that does not answer, while they match. */
let failing: ((method: string, args: unknown[]) => boolean) | null;

const flaky = (store: MemoryPaymentStore): PaymentStore =>
  new Proxy(store, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== "function") return v;
      return async (...args: unknown[]) => {
        if (failing?.(String(prop), args))
          throw new Error("Database request failed");
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });

const commandDeps = (over: Partial<CommandDeps> = {}): CommandDeps => ({
  commands,
  peers,
  tokens,
  locations,
  client,
  ...over,
});

const deps = (over: Partial<PaymentDeps> = {}): PaymentDeps => ({
  ...paymentDeps("test"),
  ...over,
});

/** `minutes` from now: where the sweep's clock is put. */
const inMinutes = (minutes: number) => () =>
  new Date(Date.now() + minutes * MINUTE);
const sweepAt = (minutes: number, over: Partial<PaymentDeps> = {}) =>
  sweepPayments(deps({ now: inMinutes(minutes), ...over }));

beforeEach(async () => {
  Object.assign(process.env, LIVE_ENV, { STRIPE_SECRET_KEY: KEY });
  for (const k of ["DEMO_MODE", "HOLD_AMOUNTS", "STRIPE_INCREMENTAL_AUTH"])
    delete process.env[k];
  failing = null;
  peers = new MemoryPeerStore();
  tokens = new MemoryTokenStore(peers);
  locations = new MemoryLocationStore();
  commands = new MemoryCommandStore();
  sessions = new MemorySessionStore();
  accounts = new MemoryAccountStore();
  payments = new MemoryPaymentStore();
  setPeerStoreForTests(peers);
  setTokenStoreForTests(tokens);
  setLocationStoreForTests(locations);
  setCommandStoreForTests(commands);
  setSessionStoreForTests(sessions);
  setAccountStoreForTests(accounts);
  setPaymentStoreForTests(flaky(payments));
  setPreAuthForTests(undefined);
  stripe = createMockStripe();
  const net = inProcessNetwork({
    "emsp.example.test": emspHandler,
    "mock-cpo.example.test": (r) => cpo.handle(r),
    "api.stripe.com": (r) => stripe.handle(r),
  });
  cpo = createMockCpo({ transport: net.transport });
  installNetwork(net.transport);
  realStripe = stripeClient(KEY, { retryDelayMs: 0 });
  setStripeForTests(realStripe);
  uninstall = installPaymentListeners();
  vi.spyOn(console, "error").mockImplementation(() => {});

  one = await connectToCpo(
    {
      label: "Mock CPO",
      versionsUrl: cpo.urls.versions,
      tokenA: cpo.issueTokenA(),
    },
    { store: peers, client },
  );
  const now = new Date().toISOString();
  await locations.saveTariffs(one.id, cpo.state.tariffs, now);
  await locations.saveLocations(one.id, cpo.state.locations, now);
  await createAppToken(
    { driverRef: DRIVER },
    { tokens, peers, client, actor: "test" },
  );
  await accounts.ensureDriver(DRIVER, "driver1@example.com", now);
  const customer = stripe.customer("driver1@example.com");
  await accounts.setCustomer(DRIVER, customer, now);
  const card = stripe.attachCard(customer, "visa");
  await accounts.updateDriver(DRIVER, { defaultPaymentMethodId: card }, now);
  await payments.markSwept(now);
});

afterEach(() => {
  uninstall();
  uninstallNetwork();
  for (const set of [
    setPeerStoreForTests,
    setTokenStoreForTests,
    setLocationStoreForTests,
    setCommandStoreForTests,
    setSessionStoreForTests,
    setAccountStoreForTests,
    setPaymentStoreForTests,
    setStripeForTests,
    setPreAuthForTests,
  ] as ((s: undefined) => void)[])
    set(undefined);
  process.env = { ...saved };
  vi.restoreAllMocks();
});

let seq = 0;
const tapStart = (over: Partial<CommandDeps> = {}) =>
  startSession(
    {
      driverRef: DRIVER,
      requestId: `req-left-${String(++seq).padStart(4, "0")}`,
      locationId: locationAppId({
        peerId: one.id,
        countryCode: "ZZ",
        partyId: "MCK",
        id: "LOC1",
      }),
      evseUid: "LOC1-1",
      connectorId: "1",
    },
    commandDeps(over),
  );

const paymentOf = async (commandId: string) =>
  (await payments.getByCommand(commandId))!;
const cancels = () => stripe.callsTo(/\/cancel$/);
const audited = (action: string) =>
  peers.auditLog.filter((a) => a.action === action);
const onlyIntent = () => [...stripe.state.intents.values()][0];

/** The release's first read fails: nothing of it is written. */
const releaseReadFails = () => {
  failing = (method) => method === "getByCommand";
};

/**
 * A start that ended in `status` while the write that releases (or queues) its hold was
 * lost: the payment stays held, with no session, no CDR and no release queued.
 */
async function leftBehind(status: FinalStatus): Promise<Command> {
  const cancelled = cancels().length;
  let id: string;
  if (status === "hold_failed") {
    // The hold was placed and recorded, then the request failed before the start went
    // out: the command ends hold_failed with a held payment.
    const real = paymentsPreAuth();
    releaseReadFails();
    const { command } = await tapStart({
      preAuth: {
        hold: async (c) => {
          await real.hold(c);
          throw new Error("stopped after the hold");
        },
        release: real.release,
      },
    });
    id = command.id;
  } else if (status === "not_supported") {
    cpo.answerCommands({ result: "REJECTED", timeout: 30 });
    releaseReadFails();
    id = (await tapStart()).command.id;
  } else {
    const { command } = await tapStart();
    expect(command.status).toBe("accepted");
    releaseReadFails();
    await cpo.sendCommandResult(
      status === "succeeded"
        ? "ACCEPTED"
        : status === "timed_out"
          ? "TIMEOUT"
          : "EVSE_OCCUPIED",
    );
    id = command.id;
  }
  failing = null;
  const c = (await commands.get(id))!;
  expect(c).toMatchObject({ status, sessionId: null });
  expect(c.finishedAt).not.toBeNull();
  expect(await paymentOf(id)).toMatchObject({
    status: "held",
    releaseAfter: null,
    releaseReason: null,
    cdrId: null,
  });
  expect(cancels()).toHaveLength(cancelled);
  return c;
}

/** A CDR stored for a start, without any event. */
async function storeCdr(command: Command, over: { credit?: boolean } = {}) {
  const session = cpo.sessionForCommand({ id: "SESSION-L", at: new Date() });
  await cpo.putSession(session);
  const stored: StoredCdr = {
    cdr: cpo.cdrFor(session.id, {
      totalCost: { excl_vat: 5, incl_vat: 6 },
      ...(over.credit ? { credit: true } : {}),
    }),
    id: crypto.randomUUID(),
    peerId: one.id,
    driverRef: DRIVER,
    commandId: command.id,
    source: "push",
    receivedAt: new Date().toISOString(),
  };
  sessions.cdrs.set(stored.id, stored);
  return stored;
}

const NOTHING = { settled: 0, released: 0, expired: 0 };
const RELEASED = { settled: 0, released: 1, expired: 0 };

describe("a held payment whose start ended without a session", () => {
  it.each<FinalStatus>([
    "failed",
    "not_supported",
    "timed_out",
    "succeeded",
    "hold_failed",
  ])(
    "is released by the sweep 30 minutes after a start that ended %s",
    async (status) => {
      const c = await leftBehind(status);
      expect(audited("command.release_failed")).toHaveLength(1);

      // Not before the wait is over, measured from when the command finished.
      expect(await sweepAt(WAIT_MIN - 1)).toEqual(NOTHING);
      expect(cancels()).toHaveLength(0);
      expect(await paymentOf(c.id)).toMatchObject({
        status: "held",
        releaseAfter: null,
        releaseReason: null,
      });

      expect(await sweepAt(WAIT_MIN + 1)).toEqual(RELEASED);
      const p = await paymentOf(c.id);
      expect(p).toMatchObject({
        status: "released",
        releaseAfter: null,
        releaseReason: "start_ended_no_session",
        review: "sweep_released",
        reviewedAt: null,
        capturedAmount: 0,
      });
      expect(stripe.intent(p.paymentIntentId!)!.status).toBe("canceled");
      expect(cancels().map((x) => x.key)).toEqual([`emsp:${c.id}:cancel`]);

      // Recorded with its reason, and shown in the review list.
      expect(audited("payment.release_queued")[0].details).toMatchObject({
        reason: "start_ended_no_session",
        source: "sweep",
        command_status: status,
        command_id: c.id,
      });
      expect(audited("payment.released")[0].details).toMatchObject({
        reason: "start_ended_no_session",
        status: "released",
      });
      expect((await payments.listReview(10)).map((x) => x.id)).toEqual([p.id]);

      // Another pass changes nothing and asks Stripe nothing.
      expect(await sweepAt(WAIT_MIN + 2)).toEqual(NOTHING);
      expect(cancels()).toHaveLength(1);
      expect(audited("payment.released")).toHaveLength(1);
    },
  );

  it("is also taken when the write that queues the release fails, not only the read", async () => {
    cpo.answerCommands({ result: "REJECTED", timeout: 30 });
    failing = (method, args) =>
      method === "transition" &&
      "releaseAfter" in (args[2] as Record<string, unknown>);
    const { command } = await tapStart();
    failing = null;
    expect(command.status).toBe("not_supported");
    expect(await paymentOf(command.id)).toMatchObject({
      status: "held",
      releaseAfter: null,
    });
    expect(await sweepAt(WAIT_MIN + 1)).toEqual(RELEASED);
    expect((await paymentOf(command.id)).status).toBe("released");
  });

  it("leaves a start that is still open, whatever its age", async () => {
    const { command } = await tapStart();
    expect(command.status).toBe("accepted");
    // The command store's clock is not moved: the start is still open.
    expect(await sweepAt(WAIT_MIN + 5)).toEqual(NOTHING);
    expect(await paymentOf(command.id)).toMatchObject({
      status: "held",
      releaseReason: null,
    });
    expect(cancels()).toHaveLength(0);
  });

  it("never releases a payment whose session came before the wait was over", async () => {
    const c = await leftBehind("succeeded");
    await cpo.putSession(
      cpo.sessionForCommand({ id: "SESSION-A", at: new Date() }),
      { push: true },
    );
    expect((await commands.get(c.id))!.sessionId).toBe("SESSION-A");
    expect(await sweepAt(WAIT_MIN + 1)).toEqual(NOTHING);
    expect(cancels()).toHaveLength(0);
    expect(await paymentOf(c.id)).toMatchObject({
      status: "held",
      releaseAfter: null,
      releaseReason: null,
      review: null,
    });
    // Its CDR then charges it, as for any session.
    await cpo.postCdr(
      cpo.cdrFor("SESSION-A", { totalCost: { excl_vat: 5, incl_vat: 6 } }),
      { push: true },
    );
    expect(await paymentOf(c.id)).toMatchObject({
      status: "captured",
      capturedAmount: 600,
    });
  });

  it("never releases a payment whose session came after the release was queued", async () => {
    const c = await leftBehind("timed_out");
    // Stripe does not answer the cancellation: queued, still held.
    stripe.state.failures.push({
      path: /\/cancel$/,
      kind: "network",
      times: 2,
    });
    expect(await sweepAt(WAIT_MIN + 1)).toEqual(NOTHING);
    expect(await paymentOf(c.id)).toMatchObject({
      status: "held",
      releaseReason: "start_ended_no_session",
    });
    // The session's event takes the hold off the queue, reason and all.
    await cpo.putSession(
      cpo.sessionForCommand({ id: "SESSION-B", at: new Date() }),
      { push: true },
    );
    expect(await paymentOf(c.id)).toMatchObject({
      status: "held",
      releaseAfter: null,
      releaseReason: null,
    });
    const before = cancels().length;
    expect(await sweepAt(WAIT_MIN + 2)).toEqual(NOTHING);
    expect(cancels()).toHaveLength(before);
    expect(stripe.intent(onlyIntent().id)!.status).toBe("requires_capture");
  });

  it("withdraws a queued release when the session is linked but its event was missed", async () => {
    const c = await leftBehind("timed_out");
    stripe.state.failures.push({
      path: /\/cancel$/,
      kind: "network",
      times: 2,
    });
    await sweepAt(WAIT_MIN + 1);
    // Linked on the command only: no session event reached the payment.
    await commands.linkSession(c.id, "SESSION-C", new Date().toISOString());
    const before = cancels().length;
    expect(await sweepAt(WAIT_MIN + 2)).toEqual(NOTHING);
    expect(cancels()).toHaveLength(before);
    expect(await paymentOf(c.id)).toMatchObject({
      status: "held",
      releaseAfter: null,
      releaseReason: null,
      review: null,
    });
    expect(audited("payment.release_withdrawn")).toHaveLength(1);
  });

  it("settles from a CDR that is there, and never releases", async () => {
    const c = await leftBehind("timed_out");
    await storeCdr(c);
    expect(await sweepAt(WAIT_MIN + 1)).toEqual({
      settled: 1,
      released: 0,
      expired: 0,
    });
    expect(cancels()).toHaveLength(0);
    expect(await paymentOf(c.id)).toMatchObject({
      status: "captured",
      capturedAmount: 600,
      releaseReason: null,
    });
  });

  it("settles from a CDR that arrives between the queue and the release", async () => {
    const c = await leftBehind("failed");
    // No CDR at the first look; one is stored by the time the sweep looks again.
    let looks = 0;
    const racing = new Proxy(sessions, {
      get(target, prop, receiver) {
        if (prop !== "findCdrsByCommand")
          return Reflect.get(target, prop, receiver);
        return async (commandId: string) => {
          if (++looks === 2) await storeCdr(c);
          return target.findCdrsByCommand(commandId);
        };
      },
    });
    expect(await sweepAt(WAIT_MIN + 1, { sessions: racing })).toEqual({
      settled: 1,
      released: 0,
      expired: 0,
    });
    expect(cancels()).toHaveLength(0);
    // Captured like any other payment: no release reason is left on it, no review.
    expect(await paymentOf(c.id)).toMatchObject({
      status: "captured",
      capturedAmount: 600,
      releaseAfter: null,
      releaseReason: null,
      review: null,
    });
    expect(audited("payment.release_queued")).toHaveLength(1);
    expect(audited("payment.release_withdrawn")[0].details).toMatchObject({
      reason: "start_ended_no_session",
      source: "cdr",
    });
  });

  it("leaves a payment whose only CDR is a credit CDR for a person", async () => {
    const c = await leftBehind("failed");
    await storeCdr(c, { credit: true });
    expect(await sweepAt(WAIT_MIN + 1)).toEqual(NOTHING);
    expect(cancels()).toHaveLength(0);
    expect(await paymentOf(c.id)).toMatchObject({
      status: "held",
      releaseAfter: null,
      releaseReason: null,
    });
  });

  it("does not queue a payment another change settled first (compare-and-set)", async () => {
    const c = await leftBehind("failed");
    const p = await paymentOf(c.id);
    // Between the sweep's read and its write, a CDR is recorded on the payment.
    const stale = new Proxy(flaky(payments), {
      get(target, prop, receiver) {
        if (prop !== "listHeld") return Reflect.get(target, prop, receiver);
        return async (limit: number) => {
          const rows = await payments.listHeld(limit);
          await payments.transition(
            p.id,
            ["held"],
            { cdrId: crypto.randomUUID(), review: "currency_mismatch" },
            new Date().toISOString(),
          );
          return rows;
        };
      },
    });
    expect(await sweepAt(WAIT_MIN + 1, { payments: stale })).toEqual(NOTHING);
    expect(cancels()).toHaveLength(0);
    expect(await paymentOf(c.id)).toMatchObject({
      status: "held",
      releaseAfter: null,
      releaseReason: null,
    });
    expect(audited("payment.release_queued")).toHaveLength(0);
  });

  it("retries with the same key when Stripe does not answer, and cancels once", async () => {
    const c = await leftBehind("not_supported");
    // The request reaches Stripe, which cancels; both answers are lost.
    stripe.state.failures.push({
      path: /\/cancel$/,
      kind: "network",
      times: 2,
      after: true,
    });
    expect(await sweepAt(WAIT_MIN + 1)).toEqual(NOTHING);
    const queued = await paymentOf(c.id);
    expect(queued).toMatchObject({
      status: "held",
      releaseReason: "start_ended_no_session",
      review: null,
    });
    expect(queued.releaseAfter).not.toBeNull();
    expect(
      (await listLeftBehind(deps({ now: inMinutes(WAIT_MIN + 1) })))[0],
    ).toMatchObject({ paymentId: queued.id, sweep: "queued" });

    expect(await sweepAt(WAIT_MIN + 2)).toEqual(RELEASED);
    expect(await paymentOf(c.id)).toMatchObject({
      status: "released",
      review: "sweep_released",
    });
    expect(new Set(cancels().map((x) => x.key))).toEqual(
      new Set([`emsp:${c.id}:cancel`]),
    );
    expect(audited("payment.release_queued")).toHaveLength(1);
    expect(audited("payment.released")).toHaveLength(1);
  });

  it("treats a hold Stripe has cancelled already as released", async () => {
    const c = await leftBehind("failed");
    stripe.expire((await paymentOf(c.id)).paymentIntentId!);
    // Stripe refuses to cancel a PaymentIntent that is cancelled already.
    stripe.state.failures.push({
      path: /\/cancel$/,
      kind: "refused",
      times: 1,
    });
    expect(await sweepAt(WAIT_MIN + 1)).toEqual(RELEASED);
    expect(await paymentOf(c.id)).toMatchObject({
      status: "released",
      releaseReason: "start_ended_no_session",
    });
  });

  it("follows Stripe when the hold was captured outside this server instead", async () => {
    const c = await leftBehind("failed");
    const p = await paymentOf(c.id);
    await realStripe.capture(p.paymentIntentId!, 700, "dashboard-capture-0001");
    expect(await sweepAt(WAIT_MIN + 1)).toEqual(NOTHING);
    // Captured with no CDR: for a person, as the webhook records it, and no longer a
    // hold the sweep took.
    expect(await paymentOf(c.id)).toMatchObject({
      status: "captured",
      capturedAmount: 700,
      review: "refund_outside",
      reviewedAt: null,
      releaseAfter: null,
      releaseReason: null,
      cdrId: null,
    });
    expect(stripe.intent(p.paymentIntentId!)!.status).toBe("succeeded");
    expect(audited("payment.captured")[0].details).toMatchObject({
      amount: 700,
      source: "stripe",
    });
  });

  /**
   * The sweep looked for a CDR twice (before and after it queued the release) and
   * found none: the CDR came right after. Later reads find it.
   */
  const sweepLookedBeforeTheCdr = () => {
    let looks = 0;
    return new Proxy(sessions, {
      get(target, prop, receiver) {
        if (prop !== "findCdrsByCommand")
          return Reflect.get(target, prop, receiver);
        return async (commandId: string) =>
          ++looks <= 2 ? [] : target.findCdrsByCommand(commandId);
      },
    });
  };

  it("records the CDR when the sweep's cancel and the CDR's capture meet and the cancel wins", async () => {
    const c = await leftBehind("failed");
    const cdr = await storeCdr(c);
    const events: PaymentEvent[] = [];
    const off = onPaymentEvent((e) => void events.push(e));
    // The CDR's capture is on its way to Stripe when the sweep cancels the hold and
    // records the release: Stripe then refuses the capture.
    let swept: unknown;
    const meeting: StripeApi = {
      ...realStripe,
      capture: async (id, amount, key) => {
        swept = await sweepAt(WAIT_MIN + 1, {
          sessions: sweepLookedBeforeTheCdr(),
        });
        expect(await paymentOf(c.id)).toMatchObject({
          status: "released",
          review: "sweep_released",
          cdrId: null,
        });
        return realStripe.capture(id, amount, key);
      },
    };
    const settled = await settleCdr(
      cdr,
      deps({ stripe: meeting, now: inMinutes(WAIT_MIN + 1) }),
    );
    off();
    expect(swept).toEqual(RELEASED);
    // Nothing was charged, and the CDR is on the payment with what it asked: for a
    // person, as for any CDR whose hold is gone.
    const p = await paymentOf(c.id);
    expect(settled).toEqual(p);
    expect(p).toMatchObject({
      status: "released",
      capturedAmount: 0,
      cdrId: cdr.id,
      cdrAmount: 600,
      cdrCurrency: "EUR",
      shortfallAmount: 600,
      review: "hold_expired",
      reviewedAt: null,
    });
    expect(stripe.intent(p.paymentIntentId!)!.status).toBe("canceled");
    expect(cancels()).toHaveLength(1);
    // The driver hears of the review that concerns them, once.
    expect(events.filter((e) => e.type === "payment.review")).toHaveLength(1);
    expect(paymentView(p).underReview).toBe(true);
    // Settling the same CDR again changes nothing.
    expect(await settleCdr(cdr, deps())).toEqual(p);
    expect(await sweepAt(WAIT_MIN + 2)).toEqual(NOTHING);
    expect(await paymentOf(c.id)).toEqual(p);
  });

  it("records the capture from the CDR when they meet and the capture wins", async () => {
    const c = await leftBehind("failed");
    const cdr = await storeCdr(c);
    // Stripe has captured, and the answer is not written yet when the sweep's cancel
    // is refused: the sweep records the capture from the CDR, not as one made outside.
    let swept: unknown;
    const meeting: StripeApi = {
      ...realStripe,
      capture: async (id, amount, key) => {
        const pi = await realStripe.capture(id, amount, key);
        swept = await sweepAt(WAIT_MIN + 1, {
          sessions: sweepLookedBeforeTheCdr(),
        });
        return pi;
      },
    };
    const settled = await settleCdr(
      cdr,
      deps({ stripe: meeting, now: inMinutes(WAIT_MIN + 1) }),
    );
    const p = await paymentOf(c.id);
    expect(settled).toEqual(p);
    expect(p).toMatchObject({
      status: "captured",
      capturedAmount: 600,
      cdrId: cdr.id,
      cdrAmount: 600,
      review: null,
      releaseAfter: null,
      releaseReason: null,
      shortfallAmount: null,
    });
    expect(swept).toEqual(NOTHING);
    expect(stripe.intent(p.paymentIntentId!)!.status).toBe("succeeded");
    expect(audited("payment.captured")).toHaveLength(1);
    expect(audited("payment.released")).toHaveLength(0);
  });

  it("does not end released when a session is linked between the sweep's read and Stripe's answer", async () => {
    const c = await leftBehind("succeeded");
    // The session comes while the cancellation is at Stripe: its event takes the hold
    // off the queue before the sweep writes anything.
    setStripeForTests({
      ...realStripe,
      cancel: async (id: string, key: string) => {
        const pi = await realStripe.cancel(id, key);
        await commands.linkSession(c.id, "SESSION-D", new Date().toISOString());
        await keepHoldForSession({ commandId: c.id } as StoredSession, deps());
        return pi;
      },
    });
    expect(await sweepAt(WAIT_MIN + 1)).toEqual(NOTHING);
    const p = await paymentOf(c.id);
    // Not released, and not shown as a hold the sweep took: the hold is gone on
    // Stripe, so it is recorded as dropped, and the session's CDR goes to review.
    expect(p).toMatchObject({
      status: "expired",
      releaseAfter: null,
      releaseReason: null,
      review: null,
    });
    expect(audited("payment.released")).toHaveLength(0);
    expect(audited("payment.session_linked")).toHaveLength(1);
    expect(audited("payment.expired")[0].details).toMatchObject({
      source: "sweep",
      cause: "release_withdrawn_during_cancel",
    });
    expect(cancels()).toHaveLength(1);
    const cdr = await storeCdr(c);
    expect(await settleCdr(cdr, deps())).toMatchObject({
      status: "expired",
      review: "hold_expired",
      cdrId: cdr.id,
      shortfallAmount: 600,
      capturedAmount: 0,
    });
    expect(stripe.callsTo(/\/capture$/)).toHaveLength(0);
  });

  it("is the admin's to review, not the driver's: no underReview, no payment.review event", async () => {
    const c = await leftBehind("not_supported");
    const events: PaymentEvent[] = [];
    const off = onPaymentEvent((e) => void events.push(e));
    expect(await sweepAt(WAIT_MIN + 1)).toEqual(RELEASED);
    off();
    const p = await paymentOf(c.id);
    expect(p).toMatchObject({ review: "sweep_released", reviewedAt: null });
    // In the admin's To review list.
    expect((await payments.listReview(10)).map((x) => x.id)).toEqual([p.id]);
    // Not under review for the driver, and the app is only told of the release.
    expect(paymentView(p).underReview).toBe(false);
    expect(underReviewForDriver(p)).toBe(false);
    expect(events.map((e) => e.type)).toEqual(["payment.released"]);
    // Any other reason is the driver's business too, until it is reviewed.
    expect(underReviewForDriver({ review: "dispute", reviewedAt: null })).toBe(
      true,
    );
    expect(
      underReviewForDriver({ review: "dispute", reviewedAt: p.updatedAt }),
    ).toBe(false);
    expect(underReviewForDriver({ review: null, reviewedAt: null })).toBe(
      false,
    );
  });

  it("releases once when an admin releases by hand and the sweep runs too", async () => {
    const c = await leftBehind("failed");
    const p = await paymentOf(c.id);
    await releaseForReview(p.id, deps({ actor: "admin" }));
    expect(await sweepAt(WAIT_MIN + 1)).toEqual(NOTHING);
    expect(new Set(cancels().map((x) => x.key))).toEqual(
      new Set([`emsp:${c.id}:cancel`]),
    );
    expect(await paymentOf(c.id)).toMatchObject({
      status: "released",
      releaseReason: null,
      review: null,
    });
  });

  it("does not read the driver's account: a payment of any kind of driver is covered", async () => {
    const c = await leftBehind("failed");
    accounts.drivers.clear();
    const noAccounts = new Proxy(accounts, {
      get() {
        throw new Error("the sweep must not read accounts");
      },
    });
    expect(await sweepAt(WAIT_MIN + 1, { accounts: noAccounts })).toEqual(
      RELEASED,
    );
    expect((await paymentOf(c.id)).status).toBe("released");
  });
});

const canceledEvent = (pi: PaymentIntent | Record<string, unknown>) => ({
  id: `evt_${crypto.randomUUID().replace(/-/g, "")}`,
  type: "payment_intent.canceled",
  data: {
    object: { ...pi, object: "payment_intent", status: "canceled" },
  },
});
const capturableEvent = (pi: Record<string, unknown>) => ({
  id: `evt_${crypto.randomUUID().replace(/-/g, "")}`,
  type: "payment_intent.amount_capturable_updated",
  data: { object: { ...pi, object: "payment_intent", latest_charge: null } },
});

describe("the sweep and the webhook", () => {
  it("release once when the webhook's cancellation lands before the sweep's own write", async () => {
    const c = await leftBehind("failed");
    // Stripe cancels, and its webhook is handled before the sweep records it.
    setStripeForTests({
      ...realStripe,
      cancel: async (id: string, key: string) => {
        const pi = await realStripe.cancel(id, key);
        await handleEvent(canceledEvent(pi), deps());
        return pi;
      },
    });
    expect(await sweepAt(WAIT_MIN + 1)).toEqual(RELEASED);
    expect(await paymentOf(c.id)).toMatchObject({
      status: "released",
      releaseAfter: null,
      releaseReason: "start_ended_no_session",
      review: "sweep_released",
    });
    expect(cancels()).toHaveLength(1);
    const released = audited("payment.released");
    expect(released).toHaveLength(1);
    expect(released[0].details).toMatchObject({
      source: "webhook",
      reason: "start_ended_no_session",
    });
  });

  it("change nothing more when the webhook comes after the sweep released", async () => {
    const c = await leftBehind("failed");
    await sweepAt(WAIT_MIN + 1);
    const before = await paymentOf(c.id);
    expect(
      await handleEvent(
        canceledEvent(stripe.intent(before.paymentIntentId!)!),
        deps(),
      ),
    ).toBe("handled");
    expect(await paymentOf(c.id)).toEqual(before);
    expect(audited("payment.released")).toHaveLength(1);
    expect(cancels()).toHaveLength(1);
  });

  it("mark a hold dropped on Stripe's side expired, and the sweep then leaves it", async () => {
    const c = await leftBehind("failed");
    const p = await paymentOf(c.id);
    stripe.expire(p.paymentIntentId!);
    await handleEvent(
      canceledEvent(stripe.intent(p.paymentIntentId!)!),
      deps(),
    );
    expect((await paymentOf(c.id)).status).toBe("expired");
    expect(await sweepAt(WAIT_MIN + 1)).toEqual(NOTHING);
    expect(cancels()).toHaveLength(0);
  });
});

describe("a payment still pending after its start ended", () => {
  /**
   * The server stops during the Stripe hold call: Stripe placed the hold, and nothing
   * after the call ran. The command is claimed, the payment pending.
   */
  async function stoppedDuringHold(): Promise<Command> {
    const { command: c } = await commands.claim({
      type: "START_SESSION",
      driverRef: DRIVER,
      requestId: "req-stopped-0001",
      peerId: one.id,
      toCountryCode: "ZZ",
      toPartyId: "MCK",
      locationId: "LOC1",
      evseUid: "LOC1-1",
      connectorId: "1",
      sessionId: null,
      authorizationReference: crypto.randomUUID(),
      deadlineAt: new Date(Date.now() + CLAIM_TTL_MS).toISOString(),
    });
    const stopping: StripeApi = {
      ...realStripe,
      createHold: async (p, key) => {
        await realStripe.createHold(p, key);
        throw new Error("the function was stopped");
      },
    };
    await expect(placeHold(c, deps({ stripe: stopping }))).rejects.toThrow(
      "the function was stopped",
    );
    expect(await paymentOf(c.id)).toMatchObject({
      status: "pending",
      paymentIntentId: null,
    });
    expect(onlyIntent().status).toBe("requires_capture");
    return c;
  }

  /** The claim's deadline passes: the command ends failed; nothing was sent. */
  async function endClaim(c: Command) {
    expect(
      await expireCommands(
        commandDeps({ now: inMinutes(CLAIM_TTL_MS / MINUTE + 1) }),
      ),
    ).toBe(1);
    expect((await commands.get(c.id))!.status).toBe("failed");
    expect(cpo.state.commands).toHaveLength(0);
    return CLAIM_TTL_MS / MINUTE + 1;
  }

  it("is cancelled by the sweep when the webhook came before the command was final", async () => {
    const c = await stoppedDuringHold();
    const pi = onlyIntent();
    // The start is still open: the hold may yet be recorded, so nothing is cancelled.
    const open = await commands.get(c.id);
    expect(open!.status).toBe("claimed");
    expect(await handleEvent(capturableEvent(pi), deps())).toBe("handled");
    expect(cancels()).toHaveLength(0);
    expect(await paymentOf(c.id)).toMatchObject({
      status: "pending",
      paymentIntentId: pi.id,
    });
    // The webhook keeps the PaymentIntent and leaves the command exactly as it was.
    expect(await commands.get(c.id)).toEqual(open);
    const ended = await endClaim(c);

    expect(await sweepAt(ended + WAIT_MIN - 1)).toEqual(NOTHING);
    expect(cancels()).toHaveLength(0);
    expect((await paymentOf(c.id)).status).toBe("pending");

    expect(await sweepAt(ended + WAIT_MIN + 1)).toEqual(NOTHING);
    expect(stripe.intent(pi.id)!.status).toBe("canceled");
    expect(cancels().map((x) => x.key)).toEqual([`emsp:${c.id}:cancel`]);
    const p = await paymentOf(c.id);
    expect(p).toMatchObject({
      status: "failed",
      releaseReason: "hold_not_recorded",
      review: "sweep_released",
      reviewedAt: null,
      capturedAmount: 0,
    });
    // Marked with its reason before anything was asked of Stripe, then ended.
    expect(audited("payment.release_queued")[0].details).toMatchObject({
      reason: "hold_not_recorded",
      source: "sweep",
      status: "pending",
    });
    expect(audited("payment.left_behind")[0].details).toMatchObject({
      reason: "hold_not_recorded",
      source: "sweep",
      command_status: "failed",
      payment_intent_known: true,
    });
    expect((await payments.listReview(10)).map((x) => x.id)).toEqual([p.id]);
    expect(underReviewForDriver(p)).toBe(false);
    // Once: the next pass finds nothing pending.
    await sweepAt(ended + WAIT_MIN + 2);
    expect(cancels()).toHaveLength(1);
    expect(audited("payment.left_behind")).toHaveLength(1);
  });

  it("is cancelled by the webhook at once when it comes after the command is final", async () => {
    const c = await stoppedDuringHold();
    const pi = onlyIntent();
    const ended = await endClaim(c);
    const final = await commands.get(c.id);
    await handleEvent(capturableEvent(pi), deps());
    expect(await commands.get(c.id)).toEqual(final);
    expect(stripe.intent(pi.id)!.status).toBe("canceled");
    expect(cancels().map((x) => x.key)).toEqual([`emsp:${c.id}:cancel-orphan`]);
    expect(await paymentOf(c.id)).toMatchObject({
      status: "pending",
      paymentIntentId: pi.id,
    });
    // The sweep then ends the payment; the hold is gone already.
    await sweepAt(ended + WAIT_MIN + 1);
    expect(await paymentOf(c.id)).toMatchObject({
      status: "failed",
      releaseReason: "hold_not_recorded",
      review: "sweep_released",
    });
    expect(stripe.intent(pi.id)!.status).toBe("canceled");
  });

  it("fails the webhook for a pending orphan while Stripe does not answer, keeping its PaymentIntent", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = WHSEC;
    const c = await stoppedDuringHold();
    const pi = onlyIntent();
    await endClaim(c);
    stripe.state.failures.push({
      path: /\/cancel$/,
      kind: "network",
      times: 2,
    });
    const reported = capturableEvent(pi);
    const payload = JSON.stringify(reported);
    const t = Math.floor(Date.now() / 1000);
    // The failed event is logged, by name only: expected here, so kept off the output.
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await webhookPOST(
      new Request("https://emsp.example.test/api/webhooks/stripe", {
        method: "POST",
        body: payload,
        headers: {
          "Stripe-Signature": `t=${t},v1=${createHmac("sha256", WHSEC)
            .update(`${t}.${payload}`)
            .digest("hex")}`,
        },
      }),
    );
    // Not handled: Stripe delivers the event again.
    expect(res.status).toBe(500);
    expect(logged.mock.calls.map((x) => String(x[0]))).toEqual([
      `Stripe event ${reported.id} (${reported.type}) failed: SafeLogError: The hold of payment ${(await paymentOf(c.id)).id} is not confirmed cancelled: no answer from Stripe`,
    ]);
    expect(await payments.hasEvent(reported.id)).toBe(false);
    expect(stripe.intent(pi.id)!.status).toBe("requires_capture");
    expect(cancels().every((x) => x.key === `emsp:${c.id}:cancel-orphan`)).toBe(
      true,
    );
    // Still pending, now with the PaymentIntent, so the sweep can cancel the hold.
    expect(await paymentOf(c.id)).toMatchObject({
      status: "pending",
      paymentIntentId: pi.id,
      review: null,
    });
    expect(audited("payment.orphan_cancelled")).toHaveLength(0);
  });

  it("stays pending while Stripe does not answer the cancellation, then ends", async () => {
    const c = await stoppedDuringHold();
    const pi = onlyIntent();
    await handleEvent(capturableEvent(pi), deps());
    const ended = await endClaim(c);
    stripe.state.failures.push({
      path: /\/cancel$/,
      kind: "network",
      times: 2,
    });
    await sweepAt(ended + WAIT_MIN + 1);
    expect(await paymentOf(c.id)).toMatchObject({
      status: "pending",
      releaseReason: "hold_not_recorded",
      review: null,
    });
    expect(stripe.intent(pi.id)!.status).toBe("requires_capture");
    // The report shows it as marked, with Stripe's confirmation outstanding.
    expect(
      await listLeftBehind(deps({ now: inMinutes(ended + WAIT_MIN + 1) })),
    ).toMatchObject([{ status: "pending", sweep: "queued" }]);
    await sweepAt(ended + WAIT_MIN + 2);
    // Marked once, however many passes it took.
    expect(audited("payment.release_queued")).toHaveLength(1);
    expect((await paymentOf(c.id)).status).toBe("failed");
    expect(stripe.intent(pi.id)!.status).toBe("canceled");
    expect(new Set(cancels().map((x) => x.key))).toEqual(
      new Set([`emsp:${c.id}:cancel`]),
    );
  });

  it("is not started when a slow release used up the pass, which is still recorded", async () => {
    const c = await stoppedDuringHold();
    const pi = onlyIntent();
    await handleEvent(capturableEvent(pi), deps());
    const ended = await endClaim(c);
    // A held payment left behind, taken up first: its release takes the whole budget.
    const held = await leftBehind("failed");
    const start = Date.now() + (ended + WAIT_MIN + 1) * MINUTE;
    let clock = start;
    const slow: StripeApi = {
      ...realStripe,
      cancel: async (id, key) => {
        clock = start + SWEEP_BUDGET_MS + 10_000;
        return realStripe.cancel(id, key);
      },
    };
    expect(
      await sweepPayments(deps({ now: () => new Date(clock), stripe: slow })),
    ).toEqual(RELEASED);
    expect((await paymentOf(held.id)).status).toBe("released");
    // The pending payment is not started: not marked, nothing asked of Stripe.
    expect(await paymentOf(c.id)).toMatchObject({
      status: "pending",
      paymentIntentId: pi.id,
      releaseReason: null,
      review: null,
    });
    const pendingId = (await paymentOf(c.id)).id;
    expect(
      audited("payment.release_queued").filter(
        (a) => a.subjectId === pendingId,
      ),
    ).toHaveLength(0);
    expect(cancels().map((x) => x.key)).toEqual([`emsp:${held.id}:cancel`]);
    expect(stripe.intent(pi.id)!.status).toBe("requires_capture");
    // The pass still records that it ran, and says what it left.
    expect(await payments.lastSweptAt()).toBe(new Date(start).toISOString());
    expect(console.error).toHaveBeenCalledWith(
      expect.stringMatching(/ran out of time.*: 1 payments wait/),
    );
    // The next pass takes it up.
    await sweepAt(ended + WAIT_MIN + 2);
    expect((await paymentOf(c.id)).status).toBe("failed");
    expect(stripe.intent(pi.id)!.status).toBe("canceled");
  });

  it("is flagged for a person when no webhook ever named its hold, and a late one cancels it", async () => {
    const c = await stoppedDuringHold();
    const pi = onlyIntent();
    const ended = await endClaim(c);
    const events: PaymentEvent[] = [];
    const off = onPaymentEvent((e) => void events.push(e));
    await sweepAt(ended + WAIT_MIN + 1);
    off();
    // Nothing to cancel is known here: no request to Stripe.
    expect(cancels()).toHaveLength(0);
    expect(stripe.callsTo(/payment_intents/, "GET")).toHaveLength(0);
    const flagged = await paymentOf(c.id);
    expect(flagged).toMatchObject({
      status: "failed",
      paymentIntentId: null,
      releaseReason: "hold_not_recorded",
      review: "sweep_hold_unknown",
      reviewedAt: null,
    });
    // The admin's to review, not the driver's: the driver was never charged and has
    // nothing to do. No underReview in the driver API, no payment.review event.
    expect((await payments.listReview(10)).map((x) => x.id)).toEqual([
      flagged.id,
    ]);
    expect(paymentView(flagged).underReview).toBe(false);
    expect(underReviewForDriver(flagged)).toBe(false);
    expect(events.filter((e) => e.type === "payment.review")).toEqual([]);
    await handleEvent(capturableEvent(pi), deps());
    expect(stripe.intent(pi.id)!.status).toBe("canceled");
    const p = await paymentOf(c.id);
    expect(p.paymentIntentId).toBe(pi.id);
    expect(p.reviewedAt).not.toBeNull();
  });

  it("stays flagged while Stripe does not answer the late webhook's cancellation", async () => {
    const c = await stoppedDuringHold();
    const pi = onlyIntent();
    const ended = await endClaim(c);
    await sweepAt(ended + WAIT_MIN + 1);
    const flagged = await paymentOf(c.id);
    expect(flagged).toMatchObject({
      status: "failed",
      review: "sweep_hold_unknown",
      reviewedAt: null,
    });
    stripe.state.failures.push({
      path: /\/cancel$/,
      kind: "network",
      times: 2,
    });
    const reported = capturableEvent(pi);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    // Not handled: the event is not recorded, so Stripe delivers it again.
    await expect(handleEvent(reported, deps())).rejects.toThrow(
      /not confirmed cancelled/,
    );
    logged.mockRestore();
    expect(await payments.hasEvent(reported.id)).toBe(false);
    expect(stripe.intent(pi.id)!.status).toBe("requires_capture");
    expect(await paymentOf(c.id)).toMatchObject({
      status: "failed",
      review: "sweep_hold_unknown",
      reviewedAt: null,
      paymentIntentId: pi.id,
    });
    expect((await payments.listReview(10)).map((x) => x.id)).toEqual([
      flagged.id,
    ]);
    expect(audited("payment.orphan_cancelled")).toHaveLength(0);
    // The redelivery cancels the hold, with the same key, and closes the review.
    expect(await handleEvent(reported, deps())).toBe("handled");
    expect(stripe.intent(pi.id)!.status).toBe("canceled");
    expect(new Set(cancels().map((x) => x.key))).toEqual(
      new Set([`emsp:${c.id}:cancel-orphan`]),
    );
    expect((await paymentOf(c.id)).reviewedAt).not.toBeNull();
    expect(await payments.listReview(10)).toEqual([]);
    expect(audited("payment.orphan_cancelled")).toHaveLength(1);
  });

  it("covers the write that records the hold failing: nothing is sent, the hold is cancelled", async () => {
    failing = (method, args) =>
      method === "transition" &&
      (args[2] as { status?: string }).status === "held";
    const { command } = await tapStart();
    failing = null;
    expect(command.status).toBe("hold_failed");
    expect(cpo.state.commands).toHaveLength(0);
    const pi = onlyIntent();
    expect(pi.status).toBe("requires_capture");
    expect(await paymentOf(command.id)).toMatchObject({
      status: "pending",
      paymentIntentId: null,
    });
    // The command is final already: Stripe's webhook cancels the hold at once.
    await handleEvent(capturableEvent(pi), deps());
    expect(stripe.intent(pi.id)!.status).toBe("canceled");
    await sweepAt(WAIT_MIN + 1);
    expect(await paymentOf(command.id)).toMatchObject({
      status: "failed",
      releaseReason: "hold_not_recorded",
      review: "sweep_released",
    });
  });

  it("ends once when the sweep's cancellation and the webhook race", async () => {
    const c = await stoppedDuringHold();
    const pi = onlyIntent();
    await handleEvent(capturableEvent(pi), deps());
    const ended = await endClaim(c);
    // While the sweep's cancellation is at Stripe, a webhook that still reports the
    // hold is handled: the command is final, so it cancels the hold as an orphan.
    const stillHeld = capturableEvent({ ...pi });
    setStripeForTests({
      ...realStripe,
      cancel: async (id: string, key: string) => {
        const done = await realStripe.cancel(id, key);
        if (key.endsWith(":cancel"))
          await handleEvent(stillHeld, deps({ stripe: realStripe }));
        return done;
      },
    });
    await sweepAt(ended + WAIT_MIN + 1);
    expect(stripe.intent(pi.id)!.status).toBe("canceled");
    expect(await paymentOf(c.id)).toMatchObject({
      status: "failed",
      releaseReason: "hold_not_recorded",
      review: "sweep_released",
      capturedAmount: 0,
    });
    expect(audited("payment.left_behind")).toHaveLength(1);
    // One cancellation took effect; the other found the hold gone already.
    expect(new Set(cancels().map((x) => x.key))).toEqual(
      new Set([`emsp:${c.id}:cancel`, `emsp:${c.id}:cancel-orphan`]),
    );
    await sweepAt(ended + WAIT_MIN + 2);
    expect(audited("payment.left_behind")).toHaveLength(1);
  });

  it("is never cancelled or ended when its start has a CDR", async () => {
    const c = await stoppedDuringHold();
    const pi = onlyIntent();
    await handleEvent(capturableEvent(pi), deps());
    const ended = await endClaim(c);
    // Nothing was sent to the CPO for this start, so the mock has no session for it:
    // a CDR linked to the start is put in the store as it is.
    const cdrOf = (credit: boolean) => {
      const id = crypto.randomUUID();
      sessions.cdrs.set(id, {
        cdr: { id: "CDR-PENDING", credit } as StoredCdr["cdr"],
        id,
        peerId: one.id,
        driverRef: DRIVER,
        commandId: c.id,
        source: "push",
        receivedAt: new Date().toISOString(),
      });
    };
    cdrOf(false);
    const before = await paymentOf(c.id);
    for (const minutes of [ended + WAIT_MIN + 1, ended + WAIT_MIN + 2])
      expect(await sweepAt(minutes)).toEqual(NOTHING);
    // Not marked, not cancelled, not ended: a start with a CDR is for a person.
    expect(await paymentOf(c.id)).toEqual(before);
    expect(before).toMatchObject({ status: "pending", releaseReason: null });
    expect(cancels()).toHaveLength(0);
    expect(stripe.intent(pi.id)!.status).toBe("requires_capture");
    expect(audited("payment.release_queued")).toHaveLength(0);
    expect(audited("payment.left_behind")).toHaveLength(0);
    // A credit CDR alone keeps it too.
    sessions.cdrs.clear();
    cdrOf(true);
    expect(await sweepAt(ended + WAIT_MIN + 3)).toEqual(NOTHING);
    expect(await paymentOf(c.id)).toEqual(before);
    expect(cancels()).toHaveLength(0);
  });

  it("stays pending and is retried when Stripe refuses the cancellation and still shows the hold", async () => {
    const c = await stoppedDuringHold();
    const pi = onlyIntent();
    await handleEvent(capturableEvent(pi), deps());
    const ended = await endClaim(c);
    stripe.state.failures.push({
      path: /\/cancel$/,
      kind: "refused",
      times: 1,
    });
    await sweepAt(ended + WAIT_MIN + 1);
    // Refused, and Stripe still holds the money: not ended, not flagged.
    expect(stripe.intent(pi.id)!.status).toBe("requires_capture");
    expect(await paymentOf(c.id)).toMatchObject({
      status: "pending",
      releaseReason: "hold_not_recorded",
      review: null,
      error: "",
    });
    expect(audited("payment.left_behind")).toHaveLength(0);
    // The next pass tries again, and this time Stripe cancels.
    await sweepAt(ended + WAIT_MIN + 2);
    expect(stripe.intent(pi.id)!.status).toBe("canceled");
    expect(await paymentOf(c.id)).toMatchObject({
      status: "failed",
      review: "sweep_released",
    });
    expect(audited("payment.left_behind")).toHaveLength(1);
  });

  it("stays pending while Stripe shows the PaymentIntent in progress", async () => {
    const c = await stoppedDuringHold();
    const pi = onlyIntent();
    await handleEvent(capturableEvent(pi), deps());
    const ended = await endClaim(c);
    setStripeForTests({
      ...realStripe,
      cancel: async () => {
        throw new StripeError(
          400,
          "invalid_request_error",
          undefined,
          undefined,
        );
      },
      getPaymentIntent: async (id: string) => ({
        ...(await realStripe.getPaymentIntent(id)),
        status: "processing",
      }),
    });
    await sweepAt(ended + WAIT_MIN + 1);
    expect(await paymentOf(c.id)).toMatchObject({
      status: "pending",
      review: null,
    });
    expect(audited("payment.left_behind")).toHaveLength(0);
  });

  it("records the amount and flags refund_outside when Stripe shows it captured", async () => {
    const c = await stoppedDuringHold();
    const pi = onlyIntent();
    await handleEvent(capturableEvent(pi), deps());
    const ended = await endClaim(c);
    // Captured outside this server (the Dashboard, say) while the payment was pending.
    await realStripe.capture(pi.id, 700, "dashboard-capture-0002");
    await sweepAt(ended + WAIT_MIN + 1);
    expect(stripe.intent(pi.id)!.status).toBe("succeeded");
    const p = await paymentOf(c.id);
    expect(p).toMatchObject({
      status: "failed",
      releaseReason: "hold_not_recorded",
      review: "refund_outside",
      reviewedAt: null,
      capturedAmount: 0,
    });
    expect(p.error).toContain(`700 ${p.currency}`);
    expect(audited("payment.left_behind")[0].details).toMatchObject({
      reason: "hold_not_recorded",
      stripe_status: "succeeded",
      stripe_amount_received: 700,
      review: "refund_outside",
    });
    // Money was taken: this one is the driver's business too.
    expect(underReviewForDriver(p)).toBe(true);
    // Once.
    await sweepAt(ended + WAIT_MIN + 2);
    expect(audited("payment.left_behind")).toHaveLength(1);
  });

  it("fails the webhook when the payment changes before an outside capture is recorded, and records it on redelivery", async () => {
    const c = await stoppedDuringHold();
    const pi = onlyIntent();
    await endClaim(c);
    await realStripe.capture(pi.id, 700, "dashboard-capture-0003");
    const pending = await paymentOf(c.id);
    expect(pending).toMatchObject({ status: "pending", review: null });
    // Between the webhook's read and its write, the payment ends (as the sweep ends a
    // pending payment): the webhook's compare-and-set on `pending` then loses.
    failing = (method, args) => {
      if (
        method === "transition" &&
        (args[2] as { review?: string }).review === "refund_outside"
      ) {
        failing = null;
        payments.payments.get(pending.id)!.status = "failed";
      }
      return false;
    };
    // The event was sent while Stripe still showed the hold.
    const reported = capturableEvent({ ...pi, status: "requires_capture" });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(handleEvent(reported, deps())).rejects.toThrow(
      `The hold of payment ${pending.id} was captured outside, and the payment changed before that was recorded`,
    );
    expect(failing).toBeNull();
    expect(logged.mock.calls.flat().join(" ")).toContain(
      "the payment changed before that was recorded",
    );
    // Nothing was written, and the event is not recorded: Stripe delivers it again.
    expect(await payments.hasEvent(reported.id)).toBe(false);
    expect(await paymentOf(c.id)).toMatchObject({
      status: "failed",
      review: null,
      paymentIntentId: null,
      error: "",
    });
    expect(audited("payment.review")).toHaveLength(0);
    // Delivered again: decided from the payment as it is now.
    expect(await handleEvent(reported, deps())).toBe("handled");
    const p = await paymentOf(c.id);
    expect(p).toMatchObject({
      status: "failed",
      review: "refund_outside",
      reviewedAt: null,
      paymentIntentId: pi.id,
      capturedAmount: 0,
    });
    expect(p.error).toContain(`700 ${p.currency}`);
    expect(audited("payment.review")).toHaveLength(1);
    expect(audited("payment.review")[0].details).toMatchObject({
      reason: "refund_outside",
      amount: 700,
    });
    expect(stripe.intent(pi.id)!.status).toBe("succeeded");
  });

  it("cancels nothing when the write that marks it fails, and tries again next pass", async () => {
    const c = await stoppedDuringHold();
    const pi = onlyIntent();
    await handleEvent(capturableEvent(pi), deps());
    const ended = await endClaim(c);
    const before = await paymentOf(c.id);
    failing = (method, args) =>
      method === "transition" &&
      (args[2] as { releaseReason?: string }).releaseReason ===
        "hold_not_recorded";
    expect(await sweepAt(ended + WAIT_MIN + 1)).toEqual(NOTHING);
    failing = null;
    expect(await paymentOf(c.id)).toEqual(before);
    expect(cancels()).toHaveLength(0);
    expect(stripe.intent(pi.id)!.status).toBe("requires_capture");
    await sweepAt(ended + WAIT_MIN + 2);
    expect(stripe.intent(pi.id)!.status).toBe("canceled");
    expect(cancels()).toHaveLength(1);
    expect((await paymentOf(c.id)).status).toBe("failed");
  });

  it("leaves a pending payment whose start is still open", async () => {
    const c = await stoppedDuringHold();
    await sweepAt(WAIT_MIN + 5);
    expect((await paymentOf(c.id)).status).toBe("pending");
    expect(cancels()).toHaveLength(0);
  });
});

describe("a hold of unknown outcome that the webhook could not cancel", () => {
  const HOUR = OUTSIDE_LOOKUP_EVERY_MS / MINUTE;
  const lookups = () => stripe.callsTo(/\/payment_intents\/pi_[^/]+$/, "GET");

  /**
   * Stripe placed a hold and never answered: the start is refused and the payment
   * flagged `hold_unknown`. The webhook then reports the hold, and Stripe does not
   * answer the cancellation either: the payment keeps the PaymentIntent and stays
   * under review. No later delivery comes (Stripe gives up after a few days).
   */
  async function unconfirmedOrphan() {
    stripe.state.failures.push({
      path: /^\/v1\/payment_intents$/,
      kind: "network",
      times: 2,
      after: true,
    });
    const { command } = await tapStart();
    expect(await paymentOf(command.id)).toMatchObject({
      status: "failed",
      review: "hold_unknown",
      paymentIntentId: null,
    });
    const pi = onlyIntent();
    stripe.state.failures.push({
      path: /\/cancel$/,
      kind: "network",
      times: 2,
    });
    await expect(handleEvent(capturableEvent(pi), deps())).rejects.toThrow(
      /not confirmed cancelled/,
    );
    const p = await paymentOf(command.id);
    expect(p).toMatchObject({
      status: "failed",
      review: "hold_unknown",
      reviewedAt: null,
      paymentIntentId: pi.id,
    });
    expect(pi.status).toBe("requires_capture");
    return {
      command,
      pi,
      p,
      cancelled: cancels().length,
      read: lookups().length,
    };
  }

  it("is flagged refund_outside by the sweep, with the amount, once Stripe shows it captured", async () => {
    const { command, pi, p: open, cancelled, read } = await unconfirmedOrphan();
    // Captured outside this server (the Dashboard, say), and no event comes for it.
    await realStripe.capture(pi.id, 700, "dashboard-capture-0004");
    const events: PaymentEvent[] = [];
    const off = onPaymentEvent((e) => void events.push(e));
    // Not asked within the wait since the payment last changed.
    expect(await sweepAt(HOUR - 1)).toEqual(NOTHING);
    expect(lookups()).toHaveLength(read);
    expect(await paymentOf(command.id)).toEqual(open);

    expect(await sweepAt(HOUR + 1)).toEqual(NOTHING);
    off();
    expect(lookups()).toHaveLength(read + 1);
    const p = await paymentOf(command.id);
    // Money was taken: for a person. Nothing is recorded as captured by this server.
    expect(p).toMatchObject({
      status: "failed",
      review: "refund_outside",
      reviewedAt: null,
      paymentIntentId: pi.id,
      capturedAmount: 0,
    });
    expect(p.error).toContain(`700 ${p.currency}`);
    expect(p.error).toContain("Earlier review: hold_unknown, open");
    expect(audited("payment.review")).toHaveLength(1);
    expect(audited("payment.review")[0]).toMatchObject({
      actor: "test",
      subjectId: p.id,
      details: {
        reason: "refund_outside",
        amount: 700,
        source: "sweep",
        earlier_review: "hold_unknown",
        earlier_reviewed_at: null,
        review: "refund_outside",
        status: "failed",
      },
    });
    expect((await payments.listReview(10)).map((x) => x.id)).toEqual([p.id]);
    expect(underReviewForDriver(p)).toBe(true);
    // The sweep only reads: no cancellation, capture or refund is sent.
    expect(cancels()).toHaveLength(cancelled);
    expect(stripe.callsTo(/\/capture$/)).toHaveLength(1);
    expect(stripe.callsTo(/\/refunds$/)).toHaveLength(0);
    expect(stripe.intent(pi.id)!.status).toBe("succeeded");
    // Once: later passes ask nothing and write nothing.
    await sweepAt(2 * HOUR + 2);
    await sweepAt(3 * HOUR + 3);
    expect(lookups()).toHaveLength(read + 1);
    expect(await paymentOf(command.id)).toEqual(p);
    expect(audited("payment.review")).toHaveLength(1);
  });

  it("stays under review while Stripe still shows the hold, asked once per wait and never cancelled by the sweep", async () => {
    const { command, pi, p: open, cancelled, read } = await unconfirmedOrphan();
    await sweepAt(HOUR + 1);
    expect(lookups()).toHaveLength(read + 1);
    // The next minutes' passes do not ask again.
    await sweepAt(HOUR + 2);
    await sweepAt(2 * HOUR);
    expect(lookups()).toHaveLength(read + 1);
    await sweepAt(2 * HOUR + 2);
    expect(lookups()).toHaveLength(read + 2);
    // Unchanged but for when it was last looked at.
    const p = await paymentOf(command.id);
    expect({ ...p, updatedAt: open.updatedAt }).toEqual(open);
    expect(p.updatedAt > open.updatedAt).toBe(true);
    expect(stripe.intent(pi.id)!.status).toBe("requires_capture");
    expect(cancels()).toHaveLength(cancelled);
    expect(audited("payment.review")).toHaveLength(0);
    // The webhook still cancels it when Stripe does deliver again.
    expect(await handleEvent(capturableEvent(pi), deps())).toBe("handled");
    expect(stripe.intent(pi.id)!.status).toBe("canceled");
    expect((await paymentOf(command.id)).reviewedAt).not.toBeNull();
    // Reviewed: the sweep asks no more.
    await sweepAt(4 * HOUR);
    expect(lookups()).toHaveLength(read + 2);
  });

  it("is asked again after the wait when Stripe does not answer the lookup", async () => {
    const { command, pi, read } = await unconfirmedOrphan();
    await realStripe.capture(pi.id, 700, "dashboard-capture-0005");
    stripe.state.failures.push({
      path: /\/payment_intents\/pi_[^/]+$/,
      kind: "network",
      times: 2,
    });
    expect(await sweepAt(HOUR + 1)).toEqual(NOTHING);
    expect(await paymentOf(command.id)).toMatchObject({
      review: "hold_unknown",
      reviewedAt: null,
    });
    const asked = lookups().length;
    expect(asked).toBeGreaterThan(read);
    await sweepAt(HOUR + 2);
    expect(lookups()).toHaveLength(asked);
    await sweepAt(2 * HOUR + 2);
    expect(await paymentOf(command.id)).toMatchObject({
      review: "refund_outside",
      reviewedAt: null,
    });
    expect(audited("payment.review")[0].details).toMatchObject({
      amount: 700,
      source: "sweep",
    });
  });

  it("covers a payment the sweep itself ended with no PaymentIntent known (sweep_hold_unknown)", async () => {
    const c = await commands.claim({
      type: "START_SESSION",
      driverRef: DRIVER,
      requestId: "req-stopped-0002",
      peerId: one.id,
      toCountryCode: "ZZ",
      toPartyId: "MCK",
      locationId: "LOC1",
      evseUid: "LOC1-1",
      connectorId: "1",
      sessionId: null,
      authorizationReference: crypto.randomUUID(),
      deadlineAt: new Date(Date.now() + CLAIM_TTL_MS).toISOString(),
    });
    await expect(
      placeHold(
        c.command,
        deps({
          stripe: {
            ...realStripe,
            createHold: async (p, key) => {
              await realStripe.createHold(p, key);
              throw new Error("the function was stopped");
            },
          },
        }),
      ),
    ).rejects.toThrow("the function was stopped");
    const ended = CLAIM_TTL_MS / MINUTE + 1;
    await expireCommands(commandDeps({ now: inMinutes(ended) }));
    await sweepAt(ended + WAIT_MIN + 1);
    const pi = onlyIntent();
    // The late webhook names the hold; Stripe does not answer its cancellation.
    stripe.state.failures.push({
      path: /\/cancel$/,
      kind: "network",
      times: 2,
    });
    const at = ended + WAIT_MIN + 2;
    await expect(
      handleEvent(capturableEvent(pi), deps({ now: inMinutes(at) })),
    ).rejects.toThrow(/not confirmed cancelled/);
    expect(await paymentOf(c.command.id)).toMatchObject({
      status: "failed",
      review: "sweep_hold_unknown",
      reviewedAt: null,
      paymentIntentId: pi.id,
    });
    await realStripe.capture(pi.id, 900, "dashboard-capture-0006");
    await sweepAt(at + HOUR - 1);
    expect((await paymentOf(c.command.id)).review).toBe("sweep_hold_unknown");
    await sweepAt(at + HOUR + 1);
    const p = await paymentOf(c.command.id);
    expect(p).toMatchObject({
      status: "failed",
      review: "refund_outside",
      reviewedAt: null,
      capturedAmount: 0,
    });
    expect(p.error).toContain(`900 ${p.currency}`);
    expect(audited("payment.review")[0].details).toMatchObject({
      amount: 900,
      source: "sweep",
      earlier_review: "sweep_hold_unknown",
    });
    // Money was taken: now the driver's business too.
    expect(underReviewForDriver(p)).toBe(true);
  });

  it("asks nothing for a payment with no PaymentIntent, one a person closed, one past the window, or in demo mode", async () => {
    // No PaymentIntent: the webhook never named a hold.
    stripe.state.failures.push({
      path: /^\/v1\/payment_intents$/,
      kind: "network",
      times: 2,
      after: true,
    });
    const { command: unnamed } = await tapStart();
    expect(await paymentOf(unnamed.id)).toMatchObject({
      review: "hold_unknown",
      paymentIntentId: null,
    });
    const read = lookups().length;
    await sweepAt(HOUR + 1);
    expect(lookups()).toHaveLength(read);

    // With one, and captured outside, but a person closed the review first.
    const row = payments.payments.get((await paymentOf(unnamed.id)).id)!;
    const pi = onlyIntent();
    await realStripe.capture(pi.id, 700, "dashboard-capture-0007");
    row.paymentIntentId = pi.id;
    row.reviewedAt = new Date().toISOString();
    await sweepAt(HOUR + 2);
    expect(lookups()).toHaveLength(read);

    // Open again, but made longer ago than any hold lasts.
    row.reviewedAt = null;
    const days = (OUTSIDE_LOOKUP_FOR_MS + 2 * 60 * MINUTE) / MINUTE;
    await sweepAt(days);
    expect(lookups()).toHaveLength(read);

    // Demo mode never asks Stripe.
    process.env.DEMO_MODE = "true";
    await sweepPayments(
      deps({ now: inMinutes(HOUR + 3), stripe: realStripe, payments }),
    );
    delete process.env.DEMO_MODE;
    expect(lookups()).toHaveLength(read);
    expect(row.review).toBe("hold_unknown");

    // The same row, in live mode and inside the window: asked, and flagged.
    await sweepAt(HOUR + 4);
    expect(lookups()).toHaveLength(read + 1);
    expect(row.review).toBe("refund_outside");
  });

  it("asks about no more than OUTSIDE_LOOKUPS_PER_PASS payments a pass, the one asked longest ago first", async () => {
    const { p: first, read } = await unconfirmedOrphan();
    // More such payments than one pass takes, each with its own PaymentIntent.
    const ids: string[] = [];
    for (let i = 0; i < OUTSIDE_LOOKUPS_PER_PASS + 1; i++) {
      const id = crypto.randomUUID();
      payments.payments.set(id, {
        ...first,
        id,
        commandId: crypto.randomUUID(),
        paymentIntentId: `pi_copy${i}`,
        // Each last changed a second after the one before.
        updatedAt: new Date(
          Date.parse(first.updatedAt) + (i + 1) * 1000,
        ).toISOString(),
      });
      ids.push(id);
    }
    await sweepAt(HOUR + 1);
    const asked = lookups()
      .slice(read)
      .map((x) => x.path.split("/").at(-1));
    expect(asked).toEqual([
      first.paymentIntentId,
      ...ids
        .slice(0, OUTSIDE_LOOKUPS_PER_PASS - 1)
        .map((_, i) => `pi_copy${i}`),
    ]);
    // The rest come first on the next pass; those just asked wait.
    await sweepAt(HOUR + 2);
    expect(
      lookups()
        .slice(read + OUTSIDE_LOOKUPS_PER_PASS)
        .map((x) => x.path.split("/").at(-1)),
    ).toEqual([
      `pi_copy${OUTSIDE_LOOKUPS_PER_PASS - 1}`,
      `pi_copy${OUTSIDE_LOOKUPS_PER_PASS}`,
    ]);
  });

  it("leaves a payment the webhook flagged between the sweep's lookup and its write", async () => {
    const { command, pi } = await unconfirmedOrphan();
    await realStripe.capture(pi.id, 700, "dashboard-capture-0008");
    // The event is delivered while the sweep waits for Stripe's answer.
    const racing: StripeApi = {
      ...realStripe,
      getPaymentIntent: async (id) => {
        const found = await realStripe.getPaymentIntent(id);
        setStripeForTests(realStripe);
        await handleEvent(
          capturableEvent({ ...pi, status: "requires_capture" }),
          deps(),
        );
        return found;
      },
    };
    await sweepAt(HOUR + 1, { stripe: racing });
    const p = await paymentOf(command.id);
    expect(p.review).toBe("refund_outside");
    // Flagged once, by the webhook; the sweep wrote nothing over it.
    expect(audited("payment.review")).toHaveLength(1);
    expect(audited("payment.review")[0].details).not.toHaveProperty("source");
    expect(audited("payment.review")[0].details).toMatchObject({
      earlier_review: "hold_unknown",
    });
  });

  it("asks nothing in demo mode, with Stripe set up and a hold captured outside", async () => {
    const { command, pi, p: open, read } = await unconfirmedOrphan();
    await realStripe.capture(pi.id, 700, "dashboard-capture-0009");
    const at = inMinutes(HOUR + 1);
    process.env.DEMO_MODE = "true";
    expect(
      await sweepPayments(deps({ now: at, stripe: realStripe, payments })),
    ).toEqual(NOTHING);
    delete process.env.DEMO_MODE;
    // Nothing was asked of Stripe and nothing written, the wait included.
    expect(lookups()).toHaveLength(read);
    expect(await paymentOf(command.id)).toEqual(open);
    expect(audited("payment.review")).toHaveLength(0);
    // The same payment, live: asked and flagged.
    await sweepAt(HOUR + 2);
    expect(lookups()).toHaveLength(read + 1);
    expect((await paymentOf(command.id)).review).toBe("refund_outside");
  });

  /** More payments like `first`, each with its own PaymentIntent, changed a second apart. */
  function copiesOf(first: Payment, count: number) {
    for (let i = 0; i < count; i++) {
      const id = crypto.randomUUID();
      payments.payments.set(id, {
        ...first,
        id,
        commandId: crypto.randomUUID(),
        paymentIntentId: `pi_copy${i}`,
        updatedAt: new Date(
          Date.parse(first.updatedAt) + (i + 1) * 1000,
        ).toISOString(),
      });
    }
  }
  const askedSince = (from: number) =>
    lookups()
      .slice(from)
      .map((x) => x.path.split("/").at(-1));

  it("stops the lookups when the pass is out of time, records the pass, and takes the rest next time", async () => {
    const { p: first, read } = await unconfirmedOrphan();
    copiesOf(first, 5);
    // A slow Stripe: each lookup takes 40 s of the pass's clock.
    const start = Date.now() + (HOUR + 1) * MINUTE;
    let clock = start;
    const slow: StripeApi = {
      ...realStripe,
      getPaymentIntent: async (id) => {
        clock += 40_000;
        return realStripe.getPaymentIntent(id);
      },
    };
    expect(SWEEP_BUDGET_MS).toBe(120_000);
    expect(
      await sweepPayments(deps({ now: () => new Date(clock), stripe: slow })),
    ).toEqual(NOTHING);
    // Started at 0, 40 and 80 s; at 120 s the budget is used up.
    expect(askedSince(read)).toEqual([
      first.paymentIntentId,
      "pi_copy0",
      "pi_copy1",
    ]);
    // The pass still records that it ran, and says what it left.
    expect(await payments.lastSweptAt()).toBe(new Date(start).toISOString());
    expect(console.error).toHaveBeenCalledWith(
      expect.stringMatching(/ran out of time.*: 3 payments wait/),
    );
    // The rest come first on the next pass; those asked wait.
    await sweepAt(HOUR + 2);
    expect(askedSince(read + 3)).toEqual(["pi_copy2", "pi_copy3", "pi_copy4"]);
  });

  it("starts no lookup after a slow release used up the pass, and no payment at all with no budget", async () => {
    const { command, p: open, read } = await unconfirmedOrphan();
    const c = await leftBehind("failed");
    const cancelled = cancels().length;
    // No budget: nothing is started, held payments included, and the pass is recorded.
    const first = Date.now() + (HOUR + 1) * MINUTE;
    expect(
      await sweepPayments(deps({ now: () => new Date(first) }), {
        budgetMs: 0,
      }),
    ).toEqual(NOTHING);
    expect(cancels()).toHaveLength(cancelled);
    expect(lookups()).toHaveLength(read);
    expect(await paymentOf(c.id)).toMatchObject({
      status: "held",
      releaseAfter: null,
    });
    expect(await paymentOf(command.id)).toEqual(open);
    expect(await payments.lastSweptAt()).toBe(new Date(first).toISOString());
    expect(console.error).toHaveBeenCalledWith(
      expect.stringMatching(/ran out of time.*: 2 payments wait/),
    );

    // A release that takes longer than the whole budget: it is finished, and the
    // lookup waits for the next pass.
    const start = first + MINUTE;
    let clock = start;
    const slow: StripeApi = {
      ...realStripe,
      cancel: async (id, key) => {
        clock = start + SWEEP_BUDGET_MS + 10_000;
        return realStripe.cancel(id, key);
      },
    };
    expect(
      await sweepPayments(deps({ now: () => new Date(clock), stripe: slow })),
    ).toEqual(RELEASED);
    expect((await paymentOf(c.id)).status).toBe("released");
    expect(lookups()).toHaveLength(read);
    expect(await paymentOf(command.id)).toEqual(open);
    expect(await payments.lastSweptAt()).toBe(new Date(start).toISOString());
    await sweepAt(HOUR + 3);
    expect(lookups()).toHaveLength(read + 1);
  });

  /** The store, with the write that flags a capture outside (`ifReview`) taken over. */
  const withFlagWrite = (
    take: (write: () => Promise<Payment | null>) => Promise<Payment | null>,
  ): PaymentStore =>
    new Proxy(payments, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        if (typeof v !== "function") return v;
        if (prop !== "transition") return v.bind(target);
        return (...args: Parameters<PaymentStore["transition"]>) =>
          args[4]?.ifReview !== undefined
            ? take(() => target.transition(...args))
            : target.transition(...args);
      },
    });

  it("waits before it asks again when its flag lost the compare-and-set", async () => {
    const { command, pi, p: open, read } = await unconfirmedOrphan();
    await realStripe.capture(pi.id, 700, "dashboard-capture-0010");
    let lost = 0;
    const losing = withFlagWrite(async () => {
      lost++;
      return null;
    });
    const at = inMinutes(HOUR + 1);
    const pass = at().toISOString().slice(0, 16);
    await sweepPayments(deps({ now: at, payments: losing }));
    expect(lost).toBe(1);
    expect(lookups()).toHaveLength(read + 1);
    // Not flagged, and nothing changed but when it was last looked at.
    const p = await paymentOf(command.id);
    expect({ ...p, updatedAt: open.updatedAt }).toEqual(open);
    expect(p.updatedAt.slice(0, 16)).toBe(pass);
    expect(audited("payment.review")).toHaveLength(0);
    // The next minutes' passes do not ask again; the one after the wait does.
    await sweepAt(HOUR + 2);
    await sweepAt(2 * HOUR);
    expect(lookups()).toHaveLength(read + 1);
    await sweepAt(2 * HOUR + 2);
    expect(lookups()).toHaveLength(read + 2);
    expect((await paymentOf(command.id)).review).toBe("refund_outside");
    expect(audited("payment.review")).toHaveLength(1);
  });

  it("waits before it asks again after an error that is not Stripe's, and goes on with the others", async () => {
    const { command, pi, p: open, read } = await unconfirmedOrphan();
    await realStripe.capture(pi.id, 700, "dashboard-capture-0011");
    copiesOf(open, 1);
    // The lookup itself throws something that is no answer of Stripe's.
    const broken: StripeApi = {
      ...realStripe,
      getPaymentIntent: async (id) => {
        if (id === pi.id) throw new TypeError("not a Stripe error");
        return realStripe.getPaymentIntent(id);
      },
    };
    expect(await sweepAt(HOUR + 1, { stripe: broken })).toEqual(NOTHING);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(`Payment sweep of ${open.id} failed`),
    );
    // The payment after it was still asked about.
    expect(askedSince(read)).toEqual(["pi_copy0"]);
    const p = await paymentOf(command.id);
    expect({ ...p, updatedAt: open.updatedAt }).toEqual(open);
    expect(p.updatedAt > open.updatedAt).toBe(true);
    await sweepAt(HOUR + 2);
    expect(lookups()).toHaveLength(read + 1);

    // After the wait, the write of the flag fails like a database that does not answer.
    const failingWrite = withFlagWrite(async () => {
      throw new Error("Database request failed");
    });
    await sweepPayments(
      deps({ now: inMinutes(2 * HOUR + 2), payments: failingWrite }),
    );
    expect(askedSince(read + 1)).toEqual([pi.id, "pi_copy0"]);
    const again = await paymentOf(command.id);
    expect(again.review).toBe("hold_unknown");
    expect(again.updatedAt > p.updatedAt).toBe(true);
    await sweepAt(2 * HOUR + 3);
    expect(lookups()).toHaveLength(read + 3);
    // And once the database answers, after the wait, it is flagged.
    await sweepAt(3 * HOUR + 3);
    expect((await paymentOf(command.id)).review).toBe("refund_outside");
    expect(audited("payment.review")).toHaveLength(1);
  });

  it("is recorded once when the webhook flags it between the sweep's last read and its write", async () => {
    const { command, pi } = await unconfirmedOrphan();
    await realStripe.capture(pi.id, 700, "dashboard-capture-0012");
    // The sweep has read the payment as still `hold_unknown`; the event is handled
    // before the sweep's write.
    const racing = withFlagWrite(async (write) => {
      expect(
        await handleEvent(
          capturableEvent({ ...pi, status: "requires_capture" }),
          deps(),
        ),
      ).toBe("handled");
      return write();
    });
    await sweepPayments(deps({ now: inMinutes(HOUR + 1), payments: racing }));
    const p = await paymentOf(command.id);
    expect(p.review).toBe("refund_outside");
    expect(p.error).toContain("Earlier review: hold_unknown, open");
    // One audit entry, the webhook's; the sweep's write found the review changed.
    expect(audited("payment.review")).toHaveLength(1);
    expect(audited("payment.review")[0].details).not.toHaveProperty("source");
  });

  it("is recorded once when the sweep flags it between the webhook's read and its write", async () => {
    const { command, pi } = await unconfirmedOrphan();
    await realStripe.capture(pi.id, 700, "dashboard-capture-0013");
    const racing = withFlagWrite(async (write) => {
      await sweepAt(HOUR + 1);
      return write();
    });
    const event = capturableEvent({ ...pi, status: "requires_capture" });
    // The webhook's write finds the review changed: the event is delivered again.
    await expect(
      handleEvent(event, deps({ now: inMinutes(HOUR + 1), payments: racing })),
    ).rejects.toThrow(/changed before that was recorded/);
    const p = await paymentOf(command.id);
    expect(p.review).toBe("refund_outside");
    expect(p.error).toContain("Earlier review: hold_unknown, open");
    expect(audited("payment.review")).toHaveLength(1);
    expect(audited("payment.review")[0].details).toMatchObject({
      source: "sweep",
      earlier_review: "hold_unknown",
    });
    // The second delivery finds it recorded and writes nothing.
    expect(await handleEvent(event, deps({ now: inMinutes(HOUR + 2) }))).toBe(
      "handled",
    );
    expect(await paymentOf(command.id)).toEqual(p);
    expect(audited("payment.review")).toHaveLength(1);
  });
});

describe("the read-only report of holds left behind", () => {
  it("lists them with payment, command, age and PaymentIntent, and changes nothing", async () => {
    const c = await leftBehind("timed_out");
    const p = await paymentOf(c.id);
    const snapshot = () =>
      JSON.stringify([
        [...payments.payments.values()],
        [...commands.commands.values()],
        peers.auditLog.length,
        stripe.state.calls.length,
      ]);
    const before = snapshot();

    const early = await listLeftBehind(deps({ now: inMinutes(10) }));
    expect(early).toHaveLength(1);
    expect(early[0]).toMatchObject({
      paymentId: p.id,
      commandId: c.id,
      status: "held",
      commandStatus: "timed_out",
      finishedAt: c.finishedAt,
      paymentIntentId: p.paymentIntentId,
      currency: "EUR",
      authorizedAmount: 2500,
      holdAmount: 2500,
      sweep: "waiting",
    });
    expect(early[0].ageSeconds).toBeGreaterThanOrEqual(599);
    expect(early[0].ageSeconds).toBeLessThan(700);
    expect(
      (await listLeftBehind(deps({ now: inMinutes(WAIT_MIN + 1) })))[0].sweep,
    ).toBe("due");
    expect(snapshot()).toBe(before);
  });

  it("leaves out payments with a session, a CDR, a queued release or an open start", async () => {
    // A hold kept for 30 minutes in the normal way (queued, no reason).
    const { command: waiting } = await tapStart();
    await cpo.sendCommandResult("TIMEOUT");
    expect((await paymentOf(waiting.id)).releaseAfter).not.toBeNull();
    expect(await listLeftBehind(deps({ now: inMinutes(5) }))).toEqual([]);

    const withSession = await leftBehind("succeeded");
    await commands.linkSession(
      withSession.id,
      "SESSION-R",
      new Date().toISOString(),
    );
    expect(await listLeftBehind(deps({ now: inMinutes(5) }))).toEqual([]);

    const withCdr = await leftBehind("failed");
    expect(await listLeftBehind(deps({ now: inMinutes(5) }))).toHaveLength(1);
    await storeCdr(withCdr);
    expect(await listLeftBehind(deps({ now: inMinutes(5) }))).toEqual([]);
  });

  it("leaves out a hold past its expiry, which the sweep marks expired", async () => {
    const c = await leftBehind("failed");
    const p = await paymentOf(c.id);
    const expiry = (Date.parse(p.holdExpiresAt!) - Date.now()) / MINUTE;
    expect(expiry).toBeGreaterThan(WAIT_MIN);
    expect(
      await listLeftBehind(deps({ now: inMinutes(expiry - 1) })),
    ).toHaveLength(1);
    expect(await listLeftBehind(deps({ now: inMinutes(expiry + 1) }))).toEqual(
      [],
    );
  });

  it("reads no more than one pass of the sweep does", async () => {
    await leftBehind("failed");
    expect(LEFT_BEHIND_LIMIT).toBe(100);
    const asked: [string, unknown][] = [];
    const counting = new Proxy(flaky(payments), {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        if (prop !== "listHeld" && prop !== "listPending") return v;
        return async (...args: unknown[]) => {
          asked.push([String(prop), args.at(-1)]);
          return (v as (...a: unknown[]) => unknown)(...args);
        };
      },
    });
    expect(
      await listLeftBehind(deps({ payments: counting, now: inMinutes(5) })),
    ).toHaveLength(1);
    expect(asked).toEqual([
      ["listHeld", LEFT_BEHIND_LIMIT],
      ["listPending", LEFT_BEHIND_LIMIT],
    ]);
  });
});
