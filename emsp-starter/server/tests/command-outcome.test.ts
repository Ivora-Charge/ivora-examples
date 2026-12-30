import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock(
  "next/headers",
  async () => (await import("./support/request")).nextHeaders,
);

import { driverPageAction } from "@/app/admin/drivers/actions";
import { RecentPayments } from "@/app/admin/drivers/[id]/driver-page";
import {
  lookupPaymentAction,
  paymentAuditAction,
} from "@/app/admin/payments/actions";
import { PaymentFacts } from "@/app/admin/payments/payment-facts";
import {
  commandOutcome,
  redactSecrets,
  DELIVERY_TEXT,
  REDACTED,
} from "@/lib/commands/outcome";
import { setCommandStoreForTests } from "@/lib/commands/registry";
import { MemoryCommandStore, type Command } from "@/lib/commands/store";
import { setAccountStoreForTests } from "@/lib/accounts/registry";
import { MemoryAccountStore } from "@/lib/accounts/store";
import { setDriverAppStoreForTests } from "@/lib/driver-app/registry";
import { MemoryDriverAppStore } from "@/lib/driver-app/store";
import { setPeerStoreForTests } from "@/lib/ocpi/registry";
import { MemoryPeerStore } from "@/lib/ocpi/store";
import { setPaymentStoreForTests } from "@/lib/payments/registry";
import { MemoryPaymentStore } from "@/lib/payments/store";
import { setSessionStoreForTests } from "@/lib/sessions/registry";
import { MemorySessionStore } from "@/lib/sessions/store";
import { setTokenStoreForTests } from "@/lib/tokens/registry";
import { MemoryTokenStore } from "@/lib/tokens/store";
import { resetAdminLimitForTests } from "@/lib/server/admin";
import { clearUserCacheForTests } from "@/lib/accounts/api";
import { LIVE_ENV } from "./support/network";
import { resetRequest, signInWithSecret } from "./support/request";

const saved = { ...process.env };
const SECRET = "s".repeat(32);
const DRIVER = "driver-outcome-1";
const PEER = "8b0f0b5e-3c47-4c1e-9d55-4f1f0f8d2b11";
const AUTH_HEADER = "Authorization: Token c2VjcmV0LXRva2VuLXZhbHVl";

const base = (over: Partial<Command>): Command => ({
  id: "00000000-0000-4000-8000-000000000001",
  type: "START_SESSION",
  driverRef: DRIVER,
  requestId: "req-00000001",
  peerId: PEER,
  toCountryCode: "NL",
  toPartyId: "CPO",
  locationId: "LOC1",
  evseUid: null,
  connectorId: null,
  sessionId: null,
  authorizationReference: null,
  status: "failed",
  responseResult: null,
  responseTimeoutS: null,
  result: null,
  lateResult: null,
  outcomeUncertain: false,
  peerMessage: "",
  error: "",
  holdRef: null,
  deadlineAt: "2026-12-01T00:10:00.000Z",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  sentAt: null,
  finishedAt: "2026-12-01T00:00:01.000Z",
  ...over,
});

describe("the outcome module", () => {
  // The admin's client components import it, and the stores are server-only: a runtime
  // import from one breaks the build, which these tests would not otherwise notice.
  it("imports only types", () => {
    const source = readFileSync(
      new URL("../lib/commands/outcome.ts", import.meta.url),
      "utf8",
    );
    const imports = source.match(/^import\b[^;]*;/gm) ?? [];
    expect(imports.length).toBeGreaterThan(0);
    for (const line of imports) expect(line).toMatch(/^import type\b/);
  });
});

describe("redactSecrets", () => {
  it("hides token-like values and keeps the rest of the text exactly", () => {
    expect(redactSecrets("POST cpo.example/commands answered 2001")).toBe(
      "POST cpo.example/commands answered 2001",
    );
    for (const text of [
      "Token c2VjcmV0LXRva2VuLXZhbHVl rejected",
      "sent Authorization: Token c2VjcmV0LXRva2VuLXZhbHVl",
      "Authorization=Basic c2VjcmV0",
      "Bearer abc.def-ghi failed",
      "api_key=hunter2hunter2 refused",
      `blob ${"A1b2".repeat(10)} end`,
    ]) {
      const out = redactSecrets(text);
      expect(out).toContain(REDACTED);
      expect(out).not.toMatch(/c2VjcmV0|abc\.def|hunter2|A1b2A1b2/);
    }
    const ids = `POST cpo.example/ocpi/cpo/2.2.1/commands/START_SESSION/${PEER} answered`;
    expect(redactSecrets(ids)).toBe(ids);
    const ours = "POST cpo.example/commands refused our token (HTTP 401)";
    expect(redactSecrets(ours)).toBe(ours);
    expect(redactSecrets("Token c2VjcmV0LXRva2VuLXZhbHVl rejected")).toBe(
      `Token ${REDACTED} rejected`,
    );
  });
});

describe("redactSecrets: quoted and JSON shapes", () => {
  it("hides a JSON token value, with or without a space after the colon", () => {
    expect(redactSecrets('body {"token":"abc123secretXYZ"}')).toBe(
      `body {"token":"${REDACTED}"}`,
    );
    expect(redactSecrets('{"token": "abc123secretXYZ", "x": 1}')).toBe(
      `{"token": "${REDACTED}", "x": 1}`,
    );
    expect(redactSecrets("{'api_key': 'hunter2'}")).toBe(
      `{'api_key': '${REDACTED}'}`,
    );
    expect(redactSecrets('"password": "two words"')).toBe(
      `"password": "${REDACTED}"`,
    );
  });

  it("hides a quoted value after Token or Bearer, however short", () => {
    expect(redactSecrets("Token 'abc123' rejected")).toBe(
      `Token '${REDACTED}' rejected`,
    );
    expect(redactSecrets('Bearer "xyz" failed')).toBe(
      `Bearer "${REDACTED}" failed`,
    );
  });

  it("hides a JSON or quoted Authorization header value", () => {
    for (const text of [
      '{"Authorization":"Token abc123secretXYZ"}',
      '{"Authorization": "Bearer abc123secretXYZ"}',
      "Authorization: 'Token abc123secretXYZ'",
      'Authorization: Token "abc123secretXYZ"',
    ]) {
      const out = redactSecrets(text);
      expect(out).toContain(REDACTED);
      expect(out).not.toContain("abc123secretXYZ");
    }
    expect(redactSecrets('{"Authorization":"Token abc123secretXYZ"}')).toBe(
      `{"Authorization":"${REDACTED}"}`,
    );
  });

  it("keeps plain words after Token, Bearer and Authorization", () => {
    for (const text of [
      "Token rejected",
      "Bearer missing",
      "Authorization failed",
      "POST cpo.example/commands refused our token (HTTP 401)",
    ])
      expect(redactSecrets(text)).toBe(text);
  });
});

describe("commandOutcome", () => {
  it("shows an open, sent command with no answer as waiting, not answered", () => {
    for (const status of ["sending", "claimed"] as const) {
      const out = commandOutcome(
        base({ status, sentAt: "2026-12-01T00:00:00Z", finishedAt: null }),
        "P",
      );
      expect(out.delivery).toBe("waiting");
      expect(DELIVERY_TEXT[out.delivery]).toBe("Sent, waiting for an answer");
    }
    // Once the CPO answers, it is answered even while still open.
    expect(
      commandOutcome(
        base({
          status: "accepted",
          sentAt: "2026-12-01T00:00:00Z",
          responseResult: "ACCEPTED",
          finishedAt: null,
        }),
        "P",
      ).delivery,
    ).toBe("answered");
  });

  it("reads 'refused: ' as not sent only in the client's own refusal shape", () => {
    const d = (error: string) =>
      commandOutcome(
        base({ status: "failed", sentAt: "2026-12-01T00:00:00Z", error }),
        "P",
      ).delivery;
    expect(
      d("POST cpo.example/ocpi/commands refused: address not allowed"),
    ).toBe("not_sent");
    // A CPO's status_message that happens to contain "refused: " was sent and answered.
    expect(
      d(
        "POST cpo.example/ocpi/commands failed with OCPI status 2001 (HTTP 200): Start refused: busy",
      ),
    ).toBe("answered");
    expect(d("CPO said start refused: connector busy")).toBe("answered");
  });

  it("tells not sent, sent with an answer, and uncertain apart", () => {
    const d = (c: Partial<Command>) => commandOutcome(base(c), "P").delivery;
    expect(d({ status: "hold_failed", error: "Card declined" })).toBe(
      "not_sent",
    );
    expect(
      d({
        status: "failed",
        sentAt: "2026-12-01T00:00:00Z",
        error: "POST cpo.example/x refused: address not allowed",
      }),
    ).toBe("not_sent");
    expect(
      d({
        status: "accepted",
        sentAt: "2026-12-01T00:00:00Z",
        responseResult: "ACCEPTED",
      }),
    ).toBe("answered");
    expect(
      d({
        status: "sending",
        sentAt: "2026-12-01T00:00:00Z",
        outcomeUncertain: true,
        error: "POST cpo.example/x timed out",
      }),
    ).toBe("uncertain");
    expect(d({ status: "timed_out", sentAt: "2026-12-01T00:00:00Z" })).toBe(
      "uncertain",
    );
  });
});

describe("a start's command outcome in the admin web", () => {
  let commands: MemoryCommandStore;
  let payments: MemoryPaymentStore;

  beforeEach(async () => {
    resetAdminLimitForTests();
    clearUserCacheForTests();
    for (const k of Object.keys(LIVE_ENV)) delete process.env[k];
    process.env.DEMO_MODE = "true";
    process.env.ADMIN_SECRET = SECRET;
    resetRequest();
    signInWithSecret();
    commands = new MemoryCommandStore();
    payments = new MemoryPaymentStore();
    setCommandStoreForTests(commands);
    setPaymentStoreForTests(payments);
    setPeerStoreForTests(new MemoryPeerStore());
    setAccountStoreForTests(new MemoryAccountStore());
    setTokenStoreForTests(new MemoryTokenStore());
    setSessionStoreForTests(new MemorySessionStore());
    setDriverAppStoreForTests(new MemoryDriverAppStore());
  });
  afterEach(() => {
    setCommandStoreForTests(undefined);
    setPaymentStoreForTests(undefined);
    for (const k of Object.keys(process.env))
      if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  });

  async function seed(over: Partial<Command>) {
    const c = base({ ...over, error: AUTH_HEADER + " " + (over.error ?? "") });
    commands.commands.set(c.id, c);
    await payments.insert(
      {
        commandId: c.id,
        driverRef: DRIVER,
        currency: "EUR",
        holdAmount: 2500,
        paymentMethodId: "pm_x",
      },
      "2026-12-01T00:00:00.000Z",
    );
    return c;
  }
  const form = (f: Record<string, string>) => {
    const d = new FormData();
    for (const [k, v] of Object.entries(f)) d.set(k, v);
    return d;
  };

  it("shows the charge's command on the payment page, without the secret", async () => {
    const c = await seed({
      status: "failed",
      sentAt: "2026-12-01T00:00:00Z",
      responseResult: "REJECTED",
      peerMessage: "Charger busy",
      error: "POST cpo.example/commands answered 2001",
    });
    const r = await lookupPaymentAction({}, form({ paymentId: c.id }));
    expect(r.ok).toBe(true);
    const cmd = r.payments![0].command!;
    expect(cmd).toMatchObject({
      status: "failed",
      delivery: "answered",
      party: "NL/CPO",
      responseResult: "REJECTED",
      peerMessage: "Charger busy",
    });
    expect(cmd.error).toContain("POST cpo.example/commands answered 2001");
    const html = renderToStaticMarkup(
      createElement(PaymentFacts, { p: r.payments![0] }),
    );
    expect(html).toContain("Sent: the CPO answered");
    expect(html).toContain("REJECTED");
    expect(html).toContain("Charger busy");
    expect(html).toContain("NL/CPO");
    expect(html).not.toContain("c2VjcmV0");
    expect(JSON.stringify(r)).not.toContain("c2VjcmV0");
    const audit = await paymentAuditAction({}, form({ paymentId: c.id }));
    expect(audit.payments![0].command?.status).toBe("failed");
  });

  it("shows an uncertain start on the driver's page, without the secret", async () => {
    await seed({
      status: "sending",
      sentAt: "2026-12-01T00:00:00Z",
      outcomeUncertain: true,
      error: "POST cpo.example/commands timed out",
    });
    const r = await driverPageAction({}, form({ driverRef: DRIVER }));
    expect(r.ok).toBe(true);
    const line = r.payments![0];
    expect(line.command).toMatchObject({
      delivery: "uncertain",
      outcomeUncertain: true,
    });
    expect(JSON.stringify(r)).not.toContain("c2VjcmV0");
    const html = renderToStaticMarkup(
      createElement(RecentPayments, {
        driverRef: DRIVER,
        payments: r.payments!,
      }),
    );
    expect(html).toContain("Sent, outcome uncertain");
    expect(html).toContain("timed out");
    expect(html).not.toContain("c2VjcmV0");
  });

  it("shows a start that was never sent, and does not change the command", async () => {
    const c = await seed({ status: "hold_failed", error: "Card declined" });
    const before = JSON.stringify(commands.commands.get(c.id));
    const r = await driverPageAction({}, form({ driverRef: DRIVER }));
    expect(r.payments![0].command).toMatchObject({
      delivery: "not_sent",
      status: "hold_failed",
    });
    expect(JSON.stringify(commands.commands.get(c.id))).toBe(before);
  });

  it("a failed command read leaves the payment and the driver page working", async () => {
    const c = await seed({});
    vi.spyOn(commands, "get").mockRejectedValue(new Error("db down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await lookupPaymentAction({}, form({ paymentId: c.id }));
    expect(r).toMatchObject({ ok: true });
    expect(r.payments![0].command).toBeNull();
    const d = await driverPageAction({}, form({ driverRef: DRIVER }));
    expect(d.ok).toBe(true);
    expect(d.payments![0].command).toBeNull();
    vi.restoreAllMocks();
  });

  it("adds no ungated server action", async () => {
    // Every export of a "use server" file is callable from a browser.
    const mod = await import("@/app/admin/payments/actions");
    expect(Object.keys(mod)).not.toContain("chargeOutcome");
  });

  it("stays behind the admin gate", async () => {
    resetRequest();
    const c = await seed({});
    const r = await lookupPaymentAction({}, form({ paymentId: c.id }));
    expect(r).toMatchObject({ ok: false, code: "signed_out" });
    expect(JSON.stringify(r)).not.toContain(DRIVER);
  });
});
