import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAccountStoreForTests } from "@/lib/accounts/registry";
import { MemoryAccountStore } from "@/lib/accounts/store";
import { startSession, type CommandDeps } from "@/lib/commands/manage";
import { setPreAuthForTests } from "@/lib/commands/pre-auth";
import { setCommandStoreForTests } from "@/lib/commands/registry";
import { MemoryCommandStore } from "@/lib/commands/store";
import { setLocationStoreForTests } from "@/lib/locations/registry";
import { locationAppId } from "@/lib/locations/search";
import { MemoryLocationStore } from "@/lib/locations/store";
import { createMockCpo, type MockCpo } from "@/lib/mock-cpo";
import type { ClientOptions } from "@/lib/ocpi/client";
import { connectToCpo } from "@/lib/ocpi/handshake";
import { setPeerStoreForTests } from "@/lib/ocpi/registry";
import { MemoryPeerStore, type Peer } from "@/lib/ocpi/store";
import {
  setPaymentStoreForTests,
  setStripeForTests,
} from "@/lib/payments/registry";
import { MemoryPaymentStore } from "@/lib/payments/store";
import { stripeClient } from "@/lib/payments/stripe";
import { createAppToken } from "@/lib/tokens/manage";
import { setTokenStoreForTests } from "@/lib/tokens/registry";
import { MemoryTokenStore } from "@/lib/tokens/store";
import {
  POST as startPOST,
  maxDuration as startMax,
} from "@/app/api/v1/charges/route";
import { maxDuration as stopMax } from "@/app/api/v1/charges/[id]/stop/route";
import { createMockStripe } from "./support/mock-stripe";
import {
  emspHandler,
  inProcessNetwork,
  installNetwork,
  LIVE_ENV,
  uninstallNetwork,
} from "./support/network";

/**
 * The start route's time budget. The card hold and START_SESSION run inside one request,
 * so the route sets its own `maxDuration`, and a start stays a short, fixed chain of
 * calls: one Stripe hold, one START_SESSION and a bounded number of database calls,
 * counted here with a mocked Stripe and CPO.
 */

// The same limit as app/api/cron/ocpi-sync/route.ts: Vercel's default with Fluid compute.
const ROUTE_MAX_S = 300;

const T0 = new Date("2026-10-21T10:00:00Z");
const DRIVER = "driver-1";
const client: ClientOptions = { retries: 0, timeoutMs: 500 };
const saved = { ...process.env };

let peers: MemoryPeerStore;
let tokens: MemoryTokenStore;
let locations: MemoryLocationStore;
let commands: MemoryCommandStore;
let accounts: MemoryAccountStore;
let payments: MemoryPaymentStore;
let cpo: MockCpo;
let one: Peer;
let dbCalls = 0;
let stripeCalls = 0;
let cpoCalls = 0;

/** Counts every method call on a store: each is one database round trip at most. */
function counted<T extends object>(store: T): T {
  return new Proxy(store, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        dbCalls++;
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

beforeEach(async () => {
  Object.assign(process.env, LIVE_ENV, {
    STRIPE_SECRET_KEY: "sk_test_mock0123456789",
  });
  for (const k of ["DEMO_MODE", "HOLD_AMOUNTS", "STRIPE_INCREMENTAL_AUTH"])
    delete process.env[k];
  peers = new MemoryPeerStore();
  tokens = new MemoryTokenStore(peers);
  locations = new MemoryLocationStore();
  commands = new MemoryCommandStore();
  accounts = new MemoryAccountStore();
  payments = new MemoryPaymentStore();
  setPeerStoreForTests(peers);
  setTokenStoreForTests(tokens);
  setLocationStoreForTests(locations);
  setCommandStoreForTests(commands);
  setAccountStoreForTests(accounts);
  setPaymentStoreForTests(payments);
  setPreAuthForTests(undefined);
  const stripe = createMockStripe();
  const net = inProcessNetwork({
    "emsp.example.test": emspHandler,
    "mock-cpo.example.test": (r) => {
      cpoCalls++;
      return cpo.handle(r);
    },
    "api.stripe.com": (r) => {
      stripeCalls++;
      return stripe.handle(r);
    },
  });
  cpo = createMockCpo({ transport: net.transport });
  installNetwork(net.transport);
  setStripeForTests(
    stripeClient("sk_test_mock0123456789", { retryDelayMs: 0 }),
  );
  vi.spyOn(console, "error").mockImplementation(() => {});

  one = await connectToCpo(
    {
      label: "Mock CPO",
      versionsUrl: cpo.urls.versions,
      tokenA: cpo.issueTokenA(),
    },
    { store: peers, client },
  );
  await locations.saveTariffs(one.id, cpo.state.tariffs, T0.toISOString());
  await locations.saveLocations(one.id, cpo.state.locations, T0.toISOString());
  await createAppToken(
    { driverRef: DRIVER },
    { tokens, peers, client, actor: "test" },
  );
  const now = new Date().toISOString();
  await accounts.ensureDriver(DRIVER, "driver1@example.com", now);
  const customer = stripe.customer("driver1@example.com");
  await accounts.setCustomer(DRIVER, customer, now);
  const card = stripe.attachCard(customer, "visa");
  await accounts.updateDriver(DRIVER, { defaultPaymentMethodId: card }, now);
  await payments.markSwept(now);
  dbCalls = stripeCalls = cpoCalls = 0;
});

afterEach(() => {
  uninstallNetwork();
  for (const set of [
    setPeerStoreForTests,
    setTokenStoreForTests,
    setLocationStoreForTests,
    setCommandStoreForTests,
    setAccountStoreForTests,
    setPaymentStoreForTests,
    setStripeForTests,
  ] as ((s: undefined) => void)[])
    set(undefined);
  process.env = { ...saved };
  vi.restoreAllMocks();
});

const deps = (): CommandDeps => ({
  commands: counted(commands),
  peers: counted(peers),
  tokens: counted(tokens),
  locations: counted(locations),
  client,
  now: () => T0,
});

const tap = () =>
  startSession(
    {
      driverRef: DRIVER,
      requestId: "req-timing-1",
      locationId: locationAppId({
        peerId: one.id,
        countryCode: "ZZ",
        partyId: "MCK",
        id: "LOC1",
      }),
      evseUid: "LOC1-1",
      connectorId: "1",
    },
    deps(),
  );

describe("the start route's time budget", () => {
  it("sets an explicit maxDuration on the start and stop routes", () => {
    expect(typeof startPOST).toBe("function");
    expect(startMax).toBe(ROUTE_MAX_S);
    expect(stopMax).toBe(ROUTE_MAX_S);
  });

  it("makes one Stripe call, one CPO call and a bounded number of database calls", async () => {
    // Payment stores are read through the registry, not through deps: count them too.
    setAccountStoreForTests(counted(accounts));
    setPaymentStoreForTests(counted(payments));
    const { state, command } = await tap();
    expect(state).toBe("created");
    expect(command.status).toBe("accepted");

    // One Stripe hold (the success path), one START_SESSION.
    expect(stripeCalls).toBe(1);
    expect(cpoCalls).toBe(1);
    // A start is a short chain of database calls (13 today); a change that doubles it
    // adds network round trips to every start, so it fails here first.
    expect(dbCalls).toBeGreaterThan(10);
    expect(dbCalls).toBeLessThanOrEqual(25);
  });
});
