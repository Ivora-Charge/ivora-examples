import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Server actions read the request's cookies (the admin sessions); tests set them here.
vi.mock(
  "next/headers",
  async () => (await import("./support/request")).nextHeaders,
);

import {
  blockGuestAction,
  emailGuestAction,
  findGuestChargesAction,
  guestBlocksAction,
  guestChargeAction,
  liftBlockAction,
  stopGuestAction,
} from "@/app/admin/guests/actions";
import { borneAction } from "@/app/admin/payments/actions";
import {
  guestHealthAction,
  saveSettingsAction,
  settingsAction,
} from "@/app/admin/settings/actions";
import { SettingsForm } from "@/app/admin/settings/settings-admin";
import { ADMIN_COOKIE } from "@/lib/accounts/admin-session";
import { clearUserCacheForTests } from "@/lib/accounts/api";
import type { AuthProvider } from "@/lib/accounts/auth";
import {
  setAccountStoreForTests,
  setAuthProviderForTests,
} from "@/lib/accounts/registry";
import { MemoryAccountStore } from "@/lib/accounts/store";
import {
  reconcileWithPayments,
  reconciliationCsv,
} from "@/lib/admin/reconciliation";
import { setPreAuthForTests } from "@/lib/commands/pre-auth";
import { setCommandStoreForTests } from "@/lib/commands/registry";
import { MemoryCommandStore } from "@/lib/commands/store";
import { setDriverAppStoreForTests } from "@/lib/driver-app/registry";
import { MemoryDriverAppStore } from "@/lib/driver-app/store";
import {
  historyRoute,
  sessionRoute as accountSessionRoute,
} from "@/lib/driver-app/routes";
import {
  chargeReference,
  GUEST_STOPS_PER_WINDOW,
  resetGuestStopLimitForTests,
} from "@/lib/guests/after";
import {
  changeLinkRoute,
  emailRoute,
  guestProblemRoute,
  GUEST_CHANGES_PER_WINDOW,
  linkRoute,
  receiptEmailRoute,
  resetGuestChangeLimitForTests,
  receiptRoute,
  sessionRoute,
  stopRoute,
} from "@/lib/guests/after-routes";
import {
  resetGuestLimitsForTests,
  WRONG_SECRETS_PER_CLIENT,
} from "@/lib/guests/api";
import {
  SESSION_LIMIT_REASON,
  NOT_STOPPED_ERROR,
} from "@/lib/guests/limit-stop";
import { EMAIL_CAPS } from "@/lib/guests/email";
import { linkToken } from "@/lib/guests/link";
import { guestRef } from "@/lib/guests/ref";
import { setGuestStoreForTests } from "@/lib/guests/registry";
import {
  cardStepRoute,
  getGuestChargeRoute,
  getGuestRoute,
  listGuestChargesRoute,
  resetGuestQuoteLimitsForTests,
  startChargeRoute,
} from "@/lib/guests/routes";
import { hashGuestSecret, newGuestSecret } from "@/lib/guests/secret";
import {
  resetGuestChargingCache,
  saveGuestSettings,
} from "@/lib/guests/settings";
import {
  guestDeps,
  startGuestCharge,
  type GuestStartDeps,
  type StartInput,
} from "@/lib/guests/start";
import { MemoryGuestStore } from "@/lib/guests/store";
import { setLocationStoreForTests } from "@/lib/locations/registry";
import { locationAppId } from "@/lib/locations/search";
import { MemoryLocationStore } from "@/lib/locations/store";
import { createMockCpo, type MockCpo } from "@/lib/mock-cpo";
import type { ClientOptions } from "@/lib/ocpi/client";
import { connectToCpo } from "@/lib/ocpi/handshake";
import { setPeerStoreForTests } from "@/lib/ocpi/registry";
import { MemoryPeerStore, type Peer } from "@/lib/ocpi/store";
import { installPaymentListeners } from "@/lib/payments/listen";
import {
  paymentDeps,
  setPaymentStoreForTests,
  setStripeForTests,
} from "@/lib/payments/registry";
import { MemoryPaymentStore } from "@/lib/payments/store";
import { stripeClient, type PaymentIntent } from "@/lib/payments/stripe";
import { handleEvent } from "@/lib/payments/webhook";
import { DemoOutbox, setMailerForTests } from "@/lib/receipts/mailer";
import { resetAdminLimitForTests } from "@/lib/server/admin";
import { setSessionStoreForTests } from "@/lib/sessions/registry";
import { MemorySessionStore } from "@/lib/sessions/store";
import { setTokenStoreForTests } from "@/lib/tokens/registry";
import { MemoryTokenStore } from "@/lib/tokens/store";
import { createMockStripe, type MockStripe } from "./support/mock-stripe";
import { requestCookies, resetRequest } from "./support/request";
import {
  emspHandler,
  inProcessNetwork,
  installNetwork,
  LIVE_ENV,
  uninstallNetwork,
} from "./support/network";

/**
 * Guest charging, build 4: after the start, on the server (design/guest-charging, "The
 * session page and finding it again", "Who may do what", decisions 9, 10 and 14;
 * Amendment 1 sections 9 and 12, N7): the session, stop and receipt, the charge link
 * and its scope and lifetime, the email and its caps, a guest's problem report, and
 * the admin's support behind its role checks. Stripe and the CPO are in-process mocks
 * and no email leaves the process.
 */
import { cdrForSession } from "@/lib/mock-cpo/sample-data";
const KEY = "sk_test_mock0123456789";
const APP = "https://drive.example.test";
const client: ClientOptions = { retries: 0, timeoutMs: 500 };
const saved = { ...process.env };

let peers: MemoryPeerStore;
let tokens: MemoryTokenStore;
let locations: MemoryLocationStore;
let commands: MemoryCommandStore;
let sessions: MemorySessionStore;
let payments: MemoryPaymentStore;
let guests: MemoryGuestStore;
let stripe: MockStripe;
let cpo: MockCpo;
let one: Peer;
let net: ReturnType<typeof inProcessNetwork>;
let unlisten: () => void;
let outbox: DemoOutbox;
let driverApp: MemoryDriverAppStore;
let accounts: MemoryAccountStore;

beforeEach(async () => {
  Object.assign(process.env, LIVE_ENV, {
    STRIPE_SECRET_KEY: KEY,
    STRIPE_PUBLISHABLE_KEY: "pk_test_mock0123",
    GUEST_CHARGING: "on",
    DRIVER_APP_URL: APP,
  });
  for (const k of [
    "DEMO_MODE",
    "HOLD_AMOUNTS",
    "STRIPE_INCREMENTAL_AUTH",
    "APP_ORIGINS",
    "TRUSTED_PROXY_HEADER",
  ])
    delete process.env[k];
  peers = new MemoryPeerStore();
  tokens = new MemoryTokenStore(peers);
  locations = new MemoryLocationStore();
  commands = new MemoryCommandStore();
  sessions = new MemorySessionStore();
  payments = new MemoryPaymentStore(() => sessions.cdrs.values());
  guests = new MemoryGuestStore();
  guests.links = {
    command: (id) => commands.commands.get(id),
    paymentStatus: (id) =>
      [...payments.payments.values()].find((p) => p.commandId === id)?.status,
    tokenActive: (id) => tokens.tokens.get(id)?.status === "active",
  };
  tokens.guestPushPeer = (tokenId) => {
    const c = [...guests.charges.values()].find((x) => x.tokenId === tokenId);
    return c?.tokenPushAt
      ? (commands.commands.get(c.commandId)?.peerId ?? null)
      : null;
  };
  setPeerStoreForTests(peers);
  setTokenStoreForTests(tokens);
  setLocationStoreForTests(locations);
  setCommandStoreForTests(commands);
  setSessionStoreForTests(sessions);
  accounts = new MemoryAccountStore();
  setAccountStoreForTests(accounts);
  setPaymentStoreForTests(payments);
  setGuestStoreForTests(guests);
  outbox = new DemoOutbox();
  setMailerForTests(outbox);
  driverApp = new MemoryDriverAppStore();
  setDriverAppStoreForTests(driverApp);
  resetGuestStopLimitForTests();
  resetGuestChangeLimitForTests();
  setPreAuthForTests(undefined);
  resetGuestChargingCache();
  resetGuestLimitsForTests();
  resetGuestQuoteLimitsForTests();
  stripe = createMockStripe();
  net = inProcessNetwork({
    "emsp.example.test": emspHandler,
    "mock-cpo.example.test": (r) => cpo.handle(r),
    "api.stripe.com": (r) => stripe.handle(r),
  });
  cpo = createMockCpo({ transport: net.transport });
  installNetwork(net.transport);
  setStripeForTests(stripeClient(KEY, { retryDelayMs: 0 }));
  unlisten = installPaymentListeners();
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
  await payments.markSwept(now);
  await saveGuestSettings(
    { rev: 0, mode: "stop_at_hold", limitMultiple: 3, actor: "admin:test" },
    guests,
  );
});

afterEach(() => {
  unlisten();
  uninstallNetwork();
  setPeerStoreForTests(undefined);
  setTokenStoreForTests(undefined);
  setLocationStoreForTests(undefined);
  setCommandStoreForTests(undefined);
  setSessionStoreForTests(undefined);
  setAccountStoreForTests(undefined);
  setPaymentStoreForTests(undefined);
  setGuestStoreForTests(undefined);
  setMailerForTests(undefined);
  setStripeForTests(undefined);
  setDriverAppStoreForTests(undefined);
  setAuthProviderForTests(undefined);
  resetRequest();
  process.env = { ...saved };
  vi.restoreAllMocks();
});

const LOC1 = () =>
  locationAppId({
    peerId: one.id,
    countryCode: "ZZ",
    partyId: "MCK",
    id: "LOC1",
  });

/** The deps of the guest start, at `at` (default now). */
const gdeps = (at?: Date): GuestStartDeps => ({
  ...guestDeps(paymentDeps("test")),
  guests,
  ...(at ? { now: () => at } : {}),
});

async function newGuest() {
  const secret = newGuestSecret();
  const guest = await guests.createGuest({
    secretHash: hashGuestSecret(secret),
    clientHash: null,
    now: new Date().toISOString(),
  });
  return { guest, secret };
}

let seq = 0;
const requestId = () => `greq-${String(++seq).padStart(6, "0")}`;

const startInput = (
  guestId: string,
  over: Partial<StartInput> = {},
): StartInput => ({
  guestId,
  requestId: requestId(),
  locationId: LOC1(),
  evseUid: "LOC1-1",
  connectorId: "1",
  shown: { mode: "stop_at_hold", limitMultiple: 3 },
  kind: "checkout",
  clientHash: null,
  ...over,
});

/** A guest presses "Continue to card": the first step, which must succeed. */
async function tap(over: Partial<StartInput> = {}, guestId?: string) {
  const id = guestId ?? (await newGuest()).guest.id;
  const r = await startGuestCharge(startInput(id, over), gdeps());
  if (!r.ok) throw new Error(`refused: ${r.code} ${r.message}`);
  return { guestId: id, ...r, commandId: r.charge.id };
}

/** A Stripe event, through the webhook's handler. */
let evt = 0;
const webhook = (type: string, object: unknown) =>
  handleEvent(
    {
      id: `evt_${++evt}guest`,
      type,
      data: { object: object as Record<string, unknown> },
    },
    paymentDeps("webhook"),
  );

const cardStepIdOf = async (commandId: string) =>
  (await guests.getChargeById(commandId))!.cardStepId!;
const paymentOf = async (commandId: string) =>
  (await payments.getByCommand(commandId))!;
const commandOf = async (commandId: string) => (await commands.get(commandId))!;
const starts = () =>
  cpo.state.commands.filter((c) => c.type === "START_SESSION");
const nothingCreated = () => {
  expect(commands.commands.size).toBe(0);
  expect(payments.payments.size).toBe(0);
  expect(guests.charges.size).toBe(0);
  expect(stripe.callsTo(/^\/v1\//)).toEqual([]);
};

/** The guest pays on Stripe's page and the hold's event comes. */
async function pays(commandId: string, fingerprint = "fpSampleCard0001") {
  const pi = stripe.guestPays(await cardStepIdOf(commandId), { fingerprint });
  await webhook("payment_intent.amount_capturable_updated", pi);
  return pi as unknown as PaymentIntent;
}

async function charging(over: Partial<StartInput> = {}) {
  const r = await tap(over);
  await pays(r.commandId);
  await cpo.sendCommandResult("ACCEPTED");
  const session = cpo.sessionForCommand({ id: `GS-${seq}`, at: new Date() });
  await cpo.putSession(session, { push: true });
  return { ...r, session };
}

const stops = () => cpo.state.commands.filter((c) => c.type === "STOP_SESSION");

const BASE = "https://emsp.example.test/api/v1/guest/charges";
const DAY = 86_400_000;

type Auth = { secret?: string; link?: string; origin?: string | null };
function req(
  path: string,
  auth: Auth,
  body?: unknown,
  extra: Record<string, string> = {},
) {
  const headers: Record<string, string> = { ...extra };
  if (auth.secret) headers.Authorization = `Guest ${auth.secret}`;
  if (auth.link) headers.Authorization = `Guest-Link ${auth.link}`;
  if (auth.origin) headers.Origin = auth.origin;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return new Request(`${BASE}/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function secretOf(guestId: string) {
  const secret = newGuestSecret();
  guests.guests.get(guestId)!.secretHash = hashGuestSecret(secret);
  return secret;
}

const chargeRecord = async (id: string) => (await guests.getChargeById(id))!;
const linkOf = async (id: string) =>
  linkToken(id, (await chargeRecord(id)).linkVersion)!;

/** A charge with a running session, with its guest's secret and its link token. */
async function running(over: Partial<StartInput> = {}) {
  const r = await charging(over);
  return {
    ...r,
    id: r.commandId,
    secret: await secretOf(r.guestId),
    link: await linkOf(r.commandId),
  };
}

/** The operator ends the session and bills it. */
async function bill(g: Awaited<ReturnType<typeof running>>, inclVat = 18) {
  const total = {
    excl_vat: Math.round((inclVat / 1.21) * 100) / 100,
    incl_vat: inclVat,
  };
  const at = new Date().toISOString();
  const done = {
    ...g.session,
    status: "COMPLETED" as const,
    kwh: 25,
    total_cost: total,
    end_date_time: at,
    last_updated: at,
  };
  await cpo.putSession(done, { push: true });
  await cpo.postCdr(cdrForSession(done, cpo.state.locations[0]), {
    push: true,
  });
}

const mails = () => outbox.sent;
const json = async (r: Response | Promise<Response>) => {
  const res = await r;
  return { status: res.status, body: (await res.json()) as any };
};

describe("link scope (decision 9): one charge, view, stop and receipt, nothing else", () => {
  it("opens its own charge: the charge, the session and the receipt, without the email", async () => {
    const g = await running({ email: "driver@example.com" });
    const auth = { link: g.link };
    const view = await json(getGuestChargeRoute(req(g.id, auth), g.id));
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({
      id: g.id,
      reference: chargeReference(g.id),
    });
    expect(view.body).not.toHaveProperty("hasEmail");
    const s = await json(sessionRoute(req(`${g.id}/session`, auth), g.id));
    expect(s.status).toBe(200);
    expect(s.body).toMatchObject({
      via: "link",
      session: { open: true },
      stop: { allowed: true, requested: null },
      payment: {
        settlementMode: "stop_at_hold",
        holdAmount: 2500,
        limitAmount: 7500,
        charges: { rest: null },
      },
      receipt: false,
    });
    expect(s.body.charge).not.toHaveProperty("hasEmail");
    expect(JSON.stringify(s.body)).not.toContain("driver@example.com");
    expect(
      (await receiptRoute(req(`${g.id}/receipt`, auth), g.id)).status,
    ).toBe(409);
    await bill(g);
    const r = await json(receiptRoute(req(`${g.id}/receipt`, auth), g.id));
    expect(r.status).toBe(200);
    expect(r.body.receipt).toMatchObject({
      chargeId: g.id,
      charged: 1800,
      held: 2500,
      settlementMode: "stop_at_hold",
      limitAmount: 7500,
      costSource: "bill",
      charges: { hold: { charged: 1800 }, rest: null },
      shortfallText: null,
    });
    expect(JSON.stringify(r.body)).not.toContain("driver@example.com");
  });

  it("opens no other charge: another guest's, or the same guest's other one, is a 404 on every link route", async () => {
    const a = await running();
    const b = await running({ evseUid: "LOC1-1" });
    for (const [route, path, body] of [
      [getGuestChargeRoute, "", undefined],
      [sessionRoute, "/session", undefined],
      [stopRoute, "/stop", { requestId: "link-stop-0001" }],
      [receiptRoute, "/receipt", undefined],
      [receiptEmailRoute, "/receipt/email", {}],
    ] as const) {
      const res = await route(
        req(`${b.id}${path}`, { link: a.link }, body),
        b.id,
      );
      expect(res.status, path).toBe(404);
    }
    expect(stops()).toEqual([]);
    // And a guest on its device sees no other guest's charge.
    for (const route of [sessionRoute, receiptRoute, linkRoute]) {
      const res = await route(req(`${b.id}/x`, { secret: a.secret }), b.id);
      expect(res.status).toBe(404);
    }
    for (const route of [
      stopRoute,
      receiptEmailRoute,
      emailRoute,
      changeLinkRoute,
      guestProblemRoute,
    ]) {
      const res = await route(
        req(
          `${b.id}/x`,
          { secret: a.secret },
          {
            requestId: "dev-stop-0001",
            email: "x@example.com",
            action: "off",
            category: "other",
            message: "no",
          },
        ),
        b.id,
      );
      expect(res.status).toBe(404);
    }
    expect(stops()).toEqual([]);
    expect((await chargeRecord(b.id)).linkVersion).toBe(1);
    expect(driverApp.reports.size).toBe(0);
  });

  it("does nothing else: no email change, link, report, card step, list, guest or start; no account route", async () => {
    const g = await running();
    const auth = { link: g.link };
    for (const res of [
      await emailRoute(
        req(`${g.id}/email`, auth, { email: "thief@example.com" }),
        g.id,
      ),
      await linkRoute(req(`${g.id}/link`, auth), g.id),
      await changeLinkRoute(
        req(`${g.id}/link`, auth, { action: "replace" }),
        g.id,
      ),
      await guestProblemRoute(
        req(`${g.id}/problems`, auth, { category: "other", message: "x" }),
        g.id,
      ),
      await cardStepRoute(
        req(`${g.id}/card-step/cancel`, auth, {}),
        g.id,
        "cancel",
      ),
      await listGuestChargesRoute(req("", auth)),
      await getGuestRoute(req("", auth)),
      await startChargeRoute(req("", auth, {})),
    ])
      expect(res.status).toBe(401);
    expect(
      (await accountSessionRoute(req(`${g.id}/session`, auth), g.id)).status,
    ).toBe(401);
    expect((await historyRoute(req("", auth))).status).toBe(401);
    const c = await chargeRecord(g.id);
    expect(c).toMatchObject({ email: null, linkVersion: 1, problemReports: 0 });
  });

  it("counts wrong link tokens, and still accepts a right one", async () => {
    process.env.TRUSTED_PROXY_HEADER = "x-real-ip";
    const g = await running();
    const wrong = { link: "A".repeat(43) };
    const at = { "x-real-ip": "203.0.113.7" };
    for (let i = 0; i < WRONG_SECRETS_PER_CLIENT; i++)
      expect(
        (await sessionRoute(req(`${g.id}/session`, wrong, undefined, at), g.id))
          .status,
      ).toBe(404);
    expect(
      (await sessionRoute(req(`${g.id}/session`, wrong, undefined, at), g.id))
        .status,
    ).toBe(429);
    expect(
      (
        await sessionRoute(
          req(`${g.id}/session`, { link: g.link }, undefined, at),
          g.id,
        )
      ).status,
    ).toBe(200);
  });

  it("a browser's stop with a link still needs an allowed origin", async () => {
    const g = await running();
    const res = await stopRoute(
      req(
        `${g.id}/stop`,
        { link: g.link, origin: "https://evil.example" },
        { requestId: "link-stop-0001" },
      ),
      g.id,
    );
    expect(res.status).toBe(403);
    expect(stops()).toEqual([]);
  });

  it("replacing the link ends the old one; turning it off ends both, until a new one is asked for", async () => {
    const g = await running();
    const device = { secret: g.secret };
    const first = await json(linkRoute(req(`${g.id}/link`, device), g.id));
    expect(first.body.link).toMatchObject({
      state: "on",
      url: `${APP}/c/${g.id}#${g.link}`,
    });
    const second = await json(
      changeLinkRoute(req(`${g.id}/link`, device, { action: "replace" }), g.id),
    );
    const token = second.body.link.url.split("#")[1];
    expect(token).not.toBe(g.link);
    expect(
      (await sessionRoute(req(`${g.id}/session`, { link: g.link }), g.id))
        .status,
    ).toBe(404);
    expect(
      (await sessionRoute(req(`${g.id}/session`, { link: token }), g.id))
        .status,
    ).toBe(200);
    const off = await json(
      changeLinkRoute(req(`${g.id}/link`, device, { action: "off" }), g.id),
    );
    expect(off.body.link).toEqual({ state: "off", url: null, expiresAt: null });
    expect(
      (await sessionRoute(req(`${g.id}/session`, { link: token }), g.id))
        .status,
    ).toBe(404);
    expect(
      (
        await sessionRoute(
          req(`${g.id}/session`, { link: await linkOf(g.id) }),
          g.id,
        )
      ).status,
    ).toBe(404);
    const again = await json(
      changeLinkRoute(req(`${g.id}/link`, device, { action: "replace" }), g.id),
    );
    expect(again.body.link.state).toBe("on");
  });

  it("limits how often a charge's link is replaced, and never refuses turning it off", async () => {
    const g = await running();
    const change = (action: string) =>
      changeLinkRoute(
        req(`${g.id}/link`, { secret: g.secret }, { action }),
        g.id,
      );
    for (let i = 0; i < GUEST_CHANGES_PER_WINDOW; i++)
      expect((await change("replace")).status).toBe(200);
    expect((await change("replace")).status).toBe(429);
    expect((await change("off")).status).toBe(200);
  });

  it("has no link before a hold is placed", async () => {
    const r = await tap();
    const secret = await secretOf(r.guestId);
    const state = await json(
      linkRoute(req(`${r.commandId}/link`, { secret }), r.commandId),
    );
    expect(state.body.link.state).toBe("no_hold");
    expect(
      (
        await sessionRoute(
          req(`${r.commandId}/session`, { link: await linkOf(r.commandId) }),
          r.commandId,
        )
      ).status,
    ).toBe(404);
  });
});

describe("link expiry (decision 10)", () => {
  const open = async (id: string, token: string) =>
    json(receiptRoute(req(`${id}/receipt`, { link: token }), id));
  const age = async (
    id: string,
    days: { settled?: number; started?: number },
  ) => {
    const p = await paymentOf(id);
    const stored = payments.payments.get(p.id)!;
    if (days.settled !== undefined)
      stored.settledAt = new Date(
        Date.now() - days.settled * DAY,
      ).toISOString();
    if (days.started !== undefined)
      guests.charges.get(id)!.createdAt = new Date(
        Date.now() - days.started * DAY,
      ).toISOString();
  };

  it("works 30 days after settlement, then answers link_expired; the device keeps the receipt", async () => {
    const g = await running();
    await bill(g);
    expect((await paymentOf(g.id)).settledAt).not.toBeNull();
    await age(g.id, { settled: 29.9 });
    expect((await open(g.id, g.link)).status).toBe(200);
    await age(g.id, { settled: 30.1 });
    // A later write to the payment does not give the link more time.
    const p = await paymentOf(g.id);
    await payments.transition(
      p.id,
      [p.status],
      { error: "looked up" },
      new Date().toISOString(),
    );
    const gone = await open(g.id, g.link);
    expect(gone).toMatchObject({ status: 410, body: { code: "link_expired" } });
    expect(
      (
        await stopRoute(
          req(
            `${g.id}/stop`,
            { link: g.link },
            { requestId: "link-stop-0001" },
          ),
          g.id,
        )
      ).status,
    ).toBe(410);
    expect(
      (
        await receiptEmailRoute(
          req(`${g.id}/receipt/email`, { link: g.link }, {}),
          g.id,
        )
      ).status,
    ).toBe(410);
    expect(
      (await receiptRoute(req(`${g.id}/receipt`, { secret: g.secret }), g.id))
        .status,
    ).toBe(200);
    const state = await json(
      linkRoute(req(`${g.id}/link`, { secret: g.secret }), g.id),
    );
    expect(state.body.link.state).toBe("expired");
  });

  it("never lasts past 90 days from the start, settled late or not at all", async () => {
    const g = await running();
    await age(g.id, { started: 89.9 });
    expect(
      (await sessionRoute(req(`${g.id}/session`, { link: g.link }), g.id))
        .status,
    ).toBe(200);
    await age(g.id, { started: 90.1 });
    expect(
      (await sessionRoute(req(`${g.id}/session`, { link: g.link }), g.id))
        .status,
    ).toBe(410);
    await bill(g);
    await age(g.id, { settled: 1, started: 90.1 });
    expect((await open(g.id, g.link)).status).toBe(410);
  });

  it("lasts as long as the payment is under review", async () => {
    const g = await running();
    // Above the hold: captured, and reviewed.
    await bill(g, 30);
    expect((await paymentOf(g.id)).review).toBe("cdr_above_hold");
    await age(g.id, { settled: 200, started: 200 });
    const r = await open(g.id, g.link);
    expect(r.status).toBe(200);
    expect(r.body.receipt.shortfallText).toContain(
      "The network is checking this payment",
    );
    const p = await paymentOf(g.id);
    await payments.transition(
      p.id,
      [p.status],
      { reviewedAt: new Date().toISOString() },
      new Date().toISOString(),
    );
    expect((await open(g.id, g.link)).status).toBe(410);
  });
});

describe("the session, the cost and the stop", () => {
  it("says whether the cost is the operator's or an estimate; the stop reason at the limit", async () => {
    const g = await running();
    const device = { secret: g.secret };
    const { total_cost: _none, ...silent } = g.session;
    void _none;
    await cpo.putSession(
      { ...silent, kwh: 10, last_updated: new Date().toISOString() },
      { push: true },
    );
    const estimated = await json(
      sessionRoute(req(`${g.id}/session`, device), g.id),
    );
    expect(estimated.body.cost).toMatchObject({
      reported: false,
      currency: "EUR",
    });
    expect(estimated.body.via).toBe("device");
    expect(estimated.body.charge.hasEmail).toBe(false);
    await cpo.putSession(
      {
        ...g.session,
        kwh: 100,
        total_cost: { excl_vat: 60, incl_vat: 70 },
        last_updated: new Date(Date.now() + 1000).toISOString(),
      },
      { push: true },
    );
    const reported = await json(
      sessionRoute(req(`${g.id}/session`, device), g.id),
    );
    expect(reported.body.cost).toMatchObject({ amount: 7000, reported: true });
    expect((await paymentOf(g.id)).stopReason).toBe(SESSION_LIMIT_REASON);
    expect(reported.body.stop.requested).toBe(SESSION_LIMIT_REASON);
    expect(reported.body.payment.stopCode).toBe(SESSION_LIMIT_REASON);
  });

  it("a link holder stops the charge, once for a request ID, audited as the link", async () => {
    const g = await running();
    const stop = () =>
      json(
        stopRoute(
          req(
            `${g.id}/stop`,
            { link: g.link },
            { requestId: "link-stop-0001" },
          ),
          g.id,
        ),
      );
    expect((await stop()).status).toBe(201);
    expect(await stop()).toMatchObject({
      status: 200,
      body: { state: "replayed" },
    });
    expect(stops()).toHaveLength(1);
    expect(
      peers.auditLog.some(
        (e) => e.actor === `guest-link:${g.id}` && e.action === "command.claim",
      ),
    ).toBe(true);
  });

  it("refuses the server's own request IDs, a charge with no session, and one that ended", async () => {
    const g = await running();
    const device = { secret: g.secret };
    const p = await paymentOf(g.id);
    expect(
      (
        await stopRoute(
          req(`${g.id}/stop`, device, { requestId: `guest-stop:${p.id}:1` }),
          g.id,
        )
      ).status,
    ).toBe(400);
    await bill(g);
    expect(
      await json(
        stopRoute(
          req(`${g.id}/stop`, device, { requestId: "dev-stop-0001" }),
          g.id,
        ),
      ),
    ).toMatchObject({ status: 409, body: { code: "not_running" } });
    const r = await tap();
    await pays(r.commandId, "fpOtherCard00001");
    const secret = await secretOf(r.guestId);
    expect(
      await json(
        stopRoute(
          req(
            `${r.commandId}/stop`,
            { secret },
            { requestId: "dev-stop-0002" },
          ),
          r.commandId,
        ),
      ),
    ).toMatchObject({ status: 409, body: { code: "not_started" } });
    expect(stops()).toEqual([]);
  });

  it("limits the stop requests of one charge", async () => {
    cpo.answerCommands({ result: "REJECTED", timeout: 30 });
    cpo.answerCommands({ result: "ACCEPTED", timeout: 30 });
    const g = await running();
    cpo.answerCommands({ result: "REJECTED", timeout: 30 });
    const statuses: number[] = [];
    for (let i = 0; i <= GUEST_STOPS_PER_WINDOW; i++)
      statuses.push(
        (
          await stopRoute(
            req(
              `${g.id}/stop`,
              { link: g.link },
              { requestId: `link-stop-1${i}00` },
            ),
            g.id,
          )
        ).status,
      );
    expect(statuses.at(-1)).toBe(429);
    expect(stops()).toHaveLength(GUEST_STOPS_PER_WINDOW);
  });
});

describe("the email and its caps", () => {
  const add = (g: { id: string; secret: string }, email: string) =>
    json(
      emailRoute(req(`${g.id}/email`, { secret: g.secret }, { email }), g.id),
    );

  it("an address typed before the card gets the link only once the hold exists", async () => {
    const r = await tap({ email: "early@example.com" });
    expect(mails()).toEqual([]);
    const secret = await secretOf(r.guestId);
    const changed = await add({ id: r.commandId, secret }, "typed@example.com");
    expect(changed.body).toMatchObject({
      saved: true,
      sent: false,
      reason: "after_hold",
    });
    expect(mails()).toEqual([]);
    await pays(r.commandId);
    expect(mails()).toHaveLength(1);
    expect(mails()[0]).toMatchObject({ to: "typed@example.com" });
    expect(mails()[0].text).toContain(
      `${APP}/c/${r.commandId}#${await linkOf(r.commandId)}`,
    );
    expect((await chargeRecord(r.commandId)).emailSends).toBe(1);
    // The webhook again sends nothing more.
    await pays(r.commandId).catch(() => {});
    expect(mails()).toHaveLength(1);
  });

  it("no hold, no mail: a card step that ended is refused", async () => {
    const r = await tap();
    const secret = await secretOf(r.guestId);
    await cardStepRoute(
      req(`${r.commandId}/card-step/cancel`, { secret }, {}),
      r.commandId,
      "cancel",
    );
    expect(
      await add({ id: r.commandId, secret }, "late@example.com"),
    ).toMatchObject({ status: 409, body: { code: "no_hold" } });
    expect((await chargeRecord(r.commandId)).email).toBeNull();
    expect(mails()).toEqual([]);
  });

  it("at most two link emails a charge, to one address at a time; the audit log never holds it", async () => {
    const g = await running();
    expect((await add(g, "one@example.com")).body).toMatchObject({
      saved: true,
    });
    await add(g, "two@example.com");
    const third = await add(g, "three@example.com");
    expect(third.body).toMatchObject({
      saved: true,
      sent: false,
      reason: "limit",
    });
    expect(mails().map((m) => m.to)).toEqual([
      "one@example.com",
      "two@example.com",
    ]);
    expect((await chargeRecord(g.id)).email).toBe("three@example.com");
    expect(JSON.stringify(peers.auditLog)).not.toContain("@example.com");
  });

  it("3 link emails an address a day, whichever charge, in any spelling", async () => {
    const a = await running();
    const b = await running();
    await add(a, "same@example.com");
    await add(a, "SAME@example.com");
    await add(b, "same@example.com");
    expect((await add(b, "Same@Example.com")).body.reason).toBe("limit");
    expect(mails()).toHaveLength(3);
  });

  it("50 link emails an hour in total", async () => {
    const g = await running();
    for (let i = 0; i < EMAIL_CAPS.link.total; i++)
      guests.emailLog.push({
        commandId: crypto.randomUUID(),
        kind: "link",
        addressHash: `other${i}`,
        at: new Date().toISOString(),
      });
    expect((await add(g, "one@example.com")).body.reason).toBe("limit");
    expect(mails()).toEqual([]);
    // An hour later there is room again.
    for (const e of guests.emailLog)
      e.at = new Date(Date.now() - 3_700_000).toISOString();
    expect((await add(g, "one@example.com")).body.reason).toBeUndefined();
    expect(mails()).toHaveLength(1);
  });

  it("refuses a bad address, and says when email is not set up", async () => {
    const g = await running();
    expect((await add(g, "not an address")).status).toBe(400);
    expect((await add(g, "a@b.com\r\nBcc: x@example.com")).status).toBe(400);
    setMailerForTests(null);
    expect((await add(g, "one@example.com")).status).toBe(503);
    expect((await chargeRecord(g.id)).email).toBeNull();
  });

  it("without an app address there is no link to send, and the receipt carries none", async () => {
    const g = await running({ kind: "sheet" });
    delete process.env.DRIVER_APP_URL;
    expect((await add(g, "one@example.com")).body).toMatchObject({
      saved: true,
      sent: false,
      reason: "no_link",
    });
    await bill(g);
    expect(mails()).toHaveLength(1);
    expect(mails()[0].subject).toContain("receipt");
    expect(mails()[0].text).not.toContain("/c/");
  });

  it("the receipt goes to the saved address when the payment settles, with the same link", async () => {
    const g = await running({ email: "driver@example.com" });
    await bill(g);
    const receipt = mails().at(-1)!;
    expect(receipt.to).toBe("driver@example.com");
    expect(receipt.subject).toContain("receipt");
    expect(receipt.text).toContain("Charged to your card: €18.00");
    expect(receipt.text).toContain(`${APP}/c/${g.id}#${g.link}`);
    expect(mails()).toHaveLength(2);
  });

  it("a turned-off link is in no receipt; no address, no receipt", async () => {
    const a = await running({ email: "driver@example.com" });
    await changeLinkRoute(
      req(`${a.id}/link`, { secret: a.secret }, { action: "off" }),
      a.id,
    );
    await bill(a);
    expect(mails().at(-1)!.text).not.toContain("/c/");
    const b = await running();
    const before = mails().length;
    await bill(b);
    expect(mails()).toHaveLength(before);
  });

  it("a covered shortfall is said in the guest's words, in the receipt and its email", async () => {
    await saveGuestSettings(
      { rev: 1, mode: "cover_rest", limitMultiple: 3, actor: "admin:test" },
      guests,
    );
    const g = await running({
      email: "driver@example.com",
      shown: { mode: "cover_rest", limitMultiple: 3 },
    });
    await bill(g, 38.12);
    expect(mails().at(-1)!.text).toContain(
      "You paid the €25.00 held. The network covers the rest, €13.12.",
    );
    const r = await json(
      receiptRoute(req(`${g.id}/receipt`, { secret: g.secret }), g.id),
    );
    expect(r.body.receipt).toMatchObject({
      settlementMode: "cover_rest",
      shortfallReason: "covered",
      shortfall: 1312,
    });
  });

  it("a copy of the receipt goes to the saved address only, 3 a charge a day", async () => {
    const g = await running({ email: "saved@example.com" });
    await bill(g);
    const before = mails().length;
    const copy = () =>
      receiptEmailRoute(
        req(
          `${g.id}/receipt/email`,
          { link: g.link },
          { email: "other@example.com" },
        ),
        g.id,
      );
    for (let i = 0; i < EMAIL_CAPS.copy.perCharge; i++)
      expect((await copy()).status).toBe(202);
    expect((await copy()).status).toBe(429);
    expect(
      mails()
        .slice(before)
        .map((m) => m.to),
    ).toEqual(Array(3).fill("saved@example.com"));
    expect(new Set(mails().map((m) => m.idempotencyKey)).size).toBe(
      mails().length,
    );
  });

  it("no copy without a saved address", async () => {
    const g = await running();
    await bill(g);
    expect(
      await json(
        receiptEmailRoute(
          req(`${g.id}/receipt/email`, { link: g.link }, {}),
          g.id,
        ),
      ),
    ).toMatchObject({ status: 409, body: { code: "no_email" } });
    expect(mails()).toEqual([]);
  });
});

describe("report a problem (decision 14)", () => {
  const report = (
    g: { id: string; secret: string },
    body: Record<string, unknown>,
  ) =>
    json(
      guestProblemRoute(
        req(`${g.id}/problems`, { secret: g.secret }, body),
        g.id,
      ),
    );

  it("is about the charge's own charger, three times a charge", async () => {
    const g = await running();
    const first = await report(g, {
      category: "stopped_early",
      message: "It stopped.",
      locationId: "elsewhere",
    });
    expect(first.status).toBe(201);
    expect(await driverApp.getReport(first.body.id)).toMatchObject({
      driverRef: guestRef(g.guestId),
      commandId: g.id,
      locationId: LOC1(),
      evseUid: "LOC1-1",
      category: "stopped_early",
    });
    expect(
      (await report(g, { category: "nonsense", message: "x" })).status,
    ).toBe(400);
    await report(g, { category: "other", message: "again" });
    await report(g, { category: "other", message: "and again" });
    expect(
      (await report(g, { category: "other", message: "four" })).status,
    ).toBe(429);
    expect(driverApp.reports.size).toBe(3);
    expect(JSON.stringify(peers.auditLog)).not.toContain("It stopped.");
  });

  it("takes a photo only once a hold was placed", async () => {
    const r = await tap();
    const secret = await secretOf(r.guestId);
    const photo = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]).toString(
      "base64",
    );
    expect(
      (
        await report(
          { id: r.commandId, secret },
          { category: "damaged", message: "x", photo },
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await report(
          { id: r.commandId, secret },
          { category: "payment", message: "x" },
        )
      ).status,
    ).toBe(201);
    await pays(r.commandId);
    expect(
      (
        await report(
          { id: r.commandId, secret },
          { category: "damaged", message: "x", photo },
        )
      ).status,
    ).toBe(201);
  });
});

const ADMIN_ID = "9c1c4c1e-8c47-4f5e-9d55-0f1f0f8d2b99";
function signIn(role: "admin" | "viewer") {
  resetRequest();
  clearUserCacheForTests();
  resetAdminLimitForTests();
  setAuthProviderForTests({
    getUser: async () => ({ id: ADMIN_ID, email: "admin@example.com" }),
  } as unknown as AuthProvider);
  accounts.admins.set(ADMIN_ID, role);
  requestCookies.set(ADMIN_COOKIE, `token-${role}`);
}
const form = (fields: Record<string, string> = {}) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

describe("admin support behind role checks", () => {
  it("nobody signed in and a read-only viewer are refused every action, and nothing changes", async () => {
    const g = await running({ email: "driver@example.com" });
    await guests.block({
      kind: "guest",
      subject: g.guestId,
      reason: "admin",
      paymentId: null,
      actor: "admin:x",
    });
    const block = guests.blocks[0].id;
    const before = mails().length;
    const settings = structuredClone(guests.settings);
    const actions = [
      [findGuestChargesAction, { reference: g.id }],
      [guestChargeAction, { chargeId: g.id }],
      [blockGuestAction, { chargeId: g.id, kind: "card" }],
      [stopGuestAction, { chargeId: g.id, requestId: crypto.randomUUID() }],
      [emailGuestAction, { chargeId: g.id, what: "link" }],
      [guestBlocksAction, {}],
      [liftBlockAction, { blockId: block }],
      [settingsAction, {}],
      [
        saveSettingsAction,
        {
          rev: "1",
          mode: "cover_rest",
          limitMultiple: "5",
          confirmed: "cover_rest",
        },
      ],
      [guestHealthAction, {}],
      [borneAction, {}],
    ] as const;
    for (const [who, code] of [
      ["nobody", "signed_out"],
      ["viewer", "read_only"],
    ] as const) {
      if (who === "viewer") signIn("viewer");
      else resetRequest();
      process.env.ADMIN_SECRET = "s".repeat(32);
      for (const [action, fields] of actions) {
        const r = await action({}, form(fields as Record<string, string>));
        expect(r).toMatchObject({ ok: false, code });
        expect(JSON.stringify(r)).not.toContain(g.id);
      }
    }
    expect(stops()).toEqual([]);
    expect(mails()).toHaveLength(before);
    expect(guests.blocks).toHaveLength(1);
    expect(guests.blocks[0].liftedAt).toBeNull();
    expect(guests.settings).toEqual(settings);
  });

  it("an admin finds a charge by reference, or by day and charger; the address is masked and no link shown", async () => {
    const g = await running({ email: "driver@example.com" });
    signIn("admin");
    for (const reference of [
      g.id,
      chargeReference(g.id),
      guestRef(g.guestId),
      (await paymentOf(g.id)).id,
    ]) {
      const r = await findGuestChargesAction({}, form({ reference }));
      expect(
        r.rows?.map((x) => x.commandId),
        reference,
      ).toEqual([g.id]);
    }
    const day = new Date().toISOString().slice(0, 10);
    const evseId = cpo.state.locations[0].evses![0].evse_id!;
    expect(
      (await findGuestChargesAction({}, form({ day, charger: evseId }))).rows,
    ).toHaveLength(1);
    expect(
      (await findGuestChargesAction({}, form({ day, charger: "nowhere" })))
        .rows,
    ).toEqual([]);
    expect((await findGuestChargesAction({}, form({}))).ok).toBe(false);
    const { detail } = await guestChargeAction({}, form({ chargeId: g.id }));
    expect(detail).toMatchObject({
      email: "d***@example.com",
      link: "on",
      canStop: true,
    });
    expect(detail!.payment!.paymentIntentId).toMatch(/^pi_/);
    expect(JSON.stringify(detail)).not.toContain(g.link);
    expect(JSON.stringify(detail)).not.toContain("driver@example.com");
  });

  it("an admin stops a session once for a request, audited with the admin", async () => {
    const g = await running();
    signIn("admin");
    const requestId = crypto.randomUUID();
    for (let i = 0; i < 2; i++)
      expect(
        (await stopGuestAction({}, form({ chargeId: g.id, requestId }))).ok,
      ).toBe(true);
    expect(stops()).toHaveLength(1);
    expect(
      peers.auditLog.find((e) => e.action === "guest.admin_stop")?.actor,
    ).toBe(`admin:${ADMIN_ID}`);
  });

  it("an admin blocks a card, which refuses its next hold, and lifts the block", async () => {
    const g = await running();
    signIn("admin");
    const done = await blockGuestAction(
      {},
      form({ chargeId: g.id, kind: "card" }),
    );
    expect(done.ok).toBe(true);
    expect(
      done.detail!.subjects.find((s) => s.kind === "card")!.block,
    ).toMatchObject({ reason: "admin" });
    expect(
      (await blockGuestAction({}, form({ chargeId: g.id, kind: "card" }))).ok,
    ).toBe(false);
    const next = await tap();
    await pays(next.commandId);
    expect((await chargeRecord(next.commandId)).endReason).toBe("card_blocked");
    const { blocks } = await guestBlocksAction({}, form());
    expect(blocks).toHaveLength(1);
    expect(
      (await liftBlockAction({}, form({ blockId: blocks![0].id }))).blocks,
    ).toEqual([]);
    expect(peers.auditLog.map((e) => e.action)).toEqual(
      expect.arrayContaining(["guest.blocked", "guest.unblocked"]),
    );
  });

  it("an admin sends the link and the receipt to the saved address only, counted apart from the guest's", async () => {
    const g = await running({ email: "driver@example.com" });
    await bill(g);
    signIn("admin");
    const before = mails().length;
    expect(
      (
        await emailGuestAction(
          {},
          form({ chargeId: g.id, what: "link", email: "other@example.com" }),
        )
      ).ok,
    ).toBe(true);
    expect(
      (await emailGuestAction({}, form({ chargeId: g.id, what: "receipt" })))
        .ok,
    ).toBe(true);
    expect(
      mails()
        .slice(before)
        .map((m) => m.to),
    ).toEqual(["driver@example.com", "driver@example.com"]);
    expect((await chargeRecord(g.id)).emailSends).toBe(1);
  });

  it("Health lists a session that did not stop, and Stop at the hold where no cost is reported", async () => {
    const g = await running();
    const p = await paymentOf(g.id);
    await payments.transition(
      p.id,
      ["held"],
      { error: NOT_STOPPED_ERROR },
      new Date().toISOString(),
    );
    for (const s of sessions.sessions.values()) s.costFirstSeenAt = null;
    signIn("admin");
    const { entries } = await guestHealthAction({}, form());
    expect(entries?.map((e) => e.kind)).toEqual([
      "not_stopped",
      "no_running_cost",
    ]);
    expect(entries![0].commandId).toBe(g.id);
  });

  it("Borne by you: the payments, their totals and the reconciliation column", async () => {
    const g = await running();
    await bill(g, 30);
    signIn("admin");
    const r = await borneAction({}, form({ days: "30" }));
    expect(r.payments).toHaveLength(1);
    expect(r.borne).toEqual([
      expect.objectContaining({ currency: "EUR", amount: 500, payments: 1 }),
    ]);
    const day = new Date().toISOString().slice(0, 10);
    const report = await reconcileWithPayments(
      { from: day, to: day },
      { sessions, payments },
    );
    expect(report.days[0].borneAmount).toBe(500);
    const [head, row] = reconciliationCsv(report, new Map()).split("\r\n");
    expect(
      head.endsWith(
        ",guest_shortfall_borne,second_charge,second_charge_refunded",
      ),
    ).toBe(true);
    expect(row.endsWith(",5.00,0.00,0.00")).toBe(true);
  });
});

describe("Settings", () => {
  const save = (fields: Record<string, string>) =>
    saveSettingsAction({}, form(fields));

  it("shows the figures; a change of mode asks once more, in the words of what changes for money", async () => {
    const g = await running();
    await bill(g, 30);
    await running();
    signIn("admin");
    const { summary } = await settingsAction({}, form());
    expect(summary).toMatchObject({
      settings: { settlementMode: "stop_at_hold", limitMultiple: 3, rev: 1 },
      month: { charges: 2, aboveHold: 1 },
      runningCharges: 1,
      guestCharging: true,
    });
    const asked = await save({
      rev: "1",
      mode: "cover_rest",
      limitMultiple: "3",
    });
    expect(asked.confirm?.text).toContain("about €50.00");
    expect(asked.confirm?.text).toContain(
      "The 1 guest charge running now keeps Stop at the hold.",
    );
    expect(guests.settings.settlementMode).toBe("stop_at_hold");
    const done = await save({
      rev: "1",
      mode: "cover_rest",
      limitMultiple: "3",
      confirmed: "cover_rest",
    });
    expect(done.ok).toBe(true);
    expect(guests.settings).toMatchObject({
      settlementMode: "cover_rest",
      rev: 2,
      savedBy: `admin:${ADMIN_ID}`,
    });
    expect(
      await save({ rev: "1", mode: "cover_rest", limitMultiple: "4" }),
    ).toMatchObject({ ok: false, code: "changed" });
    expect(
      (await save({ rev: "2", mode: "cover_rest", limitMultiple: "6" })).ok,
    ).toBe(false);
  });

  it("Charge the rest can be chosen and saved, now that its second charge is built", async () => {
    signIn("admin");
    const { summary } = await settingsAction({}, form());
    const html = renderToStaticMarkup(
      createElement(SettingsForm, {
        summary: summary!,
        onSend: async () => {},
      }),
    );
    expect(html).not.toContain("Not available in this version");
    // It says what a deployment must set for it.
    expect(html).toContain("GUEST_TERMS_URL");
    const radios = html.match(/<input type="radio"[^>]*>/g)!;
    expect(radios).toHaveLength(3);
    expect(radios.filter((r) => r.includes("disabled"))).toEqual([]);
    // N4: Stop at the hold can be saved from the first charge, and says what A7 does.
    expect(html).toContain("Available from the first charge.");
    expect(
      await save({
        rev: "1",
        mode: "charge_rest",
        limitMultiple: "3",
        confirmed: "charge_rest",
      }),
    ).toMatchObject({ ok: true });
    expect(guests.settings.settlementMode).toBe("charge_rest");
  });

  it("preselects Charge the rest while no mode is saved, and saves nothing by itself", async () => {
    guests.settings = { ...guests.settings, settlementMode: null };
    signIn("admin");
    const { summary } = await settingsAction({}, form());
    const html = renderToStaticMarkup(
      createElement(SettingsForm, {
        summary: summary!,
        onSend: async () => {},
      }),
    );
    const radios = html.match(/<input type="radio"[^>]*>/g)!;
    expect(radios.filter((r) => r.includes("checked"))).toEqual([
      expect.stringContaining('value="charge_rest"'),
    ]);
    // Preselected is not saved: guest charging stays off until the operator saves.
    expect(guests.settings.settlementMode).toBeNull();
  });
});
