/**
 * Just enough of Stripe's REST API, in process, for the payment tests: customers,
 * saved cards, SetupIntents and ephemeral keys, Checkout Sessions in setup mode, manual-capture PaymentIntents (hold,
 * capture, cancel, incremental authorization) and refunds. Mount it on the in-process
 * network as `api.stripe.com`: the server's own Stripe client talks to it over HTTP,
 * through `outboundFetch`, so nothing leaves the process.
 *
 * Like Stripe, a repeated Idempotency-Key replays the first answer, and the same key
 * with other parameters is refused (400 idempotency_error).
 *
 * Card behaviours, by payment method ID (attach one with `attachCard`):
 * - `pm_card_visa`: authorises; incremental authorization available.
 * - `pm_card_noincrement`: authorises; incremental authorization unavailable.
 * - `pm_card_declined`: 402 card_declined.
 * - `pm_card_insufficient`: 402 card_declined, decline_code insufficient_funds.
 * - `pm_card_expired`: 402 expired_card.
 * - `pm_card_sca`: 402 authentication_required (off-session 3-D Secure).
 *
 * The guest card step: Checkout Sessions in payment mode (manual capture, no Customer)
 * and unconfirmed PaymentIntents for the PaymentSheet; `guestPays` and `guestDeclined`
 * play the guest's part on Stripe's surface.
 *
 * Charge the rest: a card step that saves the card (`customer_creation: always` with
 * `setup_future_usage: off_session` on Checkout, or a Customer on the PaymentIntent)
 * attaches the card to a Customer when the guest pays; `guestPays(..., { later })` says
 * how that card answers the later off-session charge (`visa`, `declined`,
 * `insufficient`, `sca`, or `processing`). The second charge is a PaymentIntent
 * confirmed off-session with automatic capture; an amount under `minimumCharge` is
 * refused with `amount_too_small`. Customers can be deleted, and a Customer's
 * PaymentIntents listed.
 */
type Json = Record<string, unknown>;

export type StripeCall = {
  method: string;
  path: string;
  key: string | null;
  version: string | null;
  params: URLSearchParams;
};

type Intent = {
  id: string;
  object: "payment_intent";
  status: string;
  amount: number;
  amount_capturable: number;
  amount_received: number;
  currency: string;
  customer: string;
  payment_method: string;
  metadata: Record<string, string>;
  incremental: boolean;
  refunded: number;
  capture_method?: string;
  client_secret?: string | null;
  setup_future_usage?: string | null;
  /** The card's fingerprint (guest card steps). */
  fingerprint?: string;
  last_payment_error?: Json | null;
};

export function createMockStripe({ now = () => Date.now() } = {}) {
  let seq = 0;
  const id = (prefix: string) =>
    `${prefix}_${(++seq).toString(36)}${"x".repeat(4)}`;
  const state = {
    customers: new Map<string, Json>(),
    cards: new Map<string, { customer: string | null; behaviour: string }>(),
    intents: new Map<string, Intent>(),
    refunds: new Map<string, Json>(),
    /** Checkout Sessions (setup mode), with their SetupIntent once completed. */
    checkouts: new Map<string, Json & { setup_intent: Json | string | null }>(),
    /** Checkout Sessions in payment mode (the guest card step on the web). */
    guestCheckouts: new Map<string, Json & { payment_intent: string | null }>(),
    idempotency: new Map<
      string,
      { fingerprint: string; status: number; body: Json }
    >(),
    calls: [] as StripeCall[],
    /** Days a hold lasts (capture_before). */
    holdDays: 7,
    /** Stripe's minimum charge, minor units: a smaller off-session charge is refused. */
    minimumCharge: 50,
    /** Refuse every increment_authorization. */
    declineIncrements: false,
    /** The status a new refund gets (Stripe's: succeeded, pending, requires_action…). */
    refundStatus: "succeeded",
    /**
     * Failures to inject, first match first: drops the request, answers 5xx, or
     * refuses it (400 invalid_request_error, Stripe's answer to a request it can't do).
     */
    failures: [] as {
      path: RegExp;
      kind: "network" | "500" | "refused";
      times: number;
      after?: boolean;
    }[],
  };

  const metadataOf = (p: URLSearchParams) => {
    const out: Record<string, string> = {};
    for (const [k, v] of p) {
      const m = /^metadata\[(.+)\]$/.exec(k);
      if (m) out[m[1]] = v;
    }
    return out;
  };

  const charge = (pi: Intent) => ({
    id: `ch_${pi.id.slice(3)}`,
    object: "charge",
    payment_intent: pi.id,
    amount: pi.amount,
    amount_captured: pi.amount_received,
    amount_refunded: pi.refunded,
    currency: pi.currency,
    payment_method_details: {
      card: {
        brand: "visa",
        last4: "4242",
        ...(pi.fingerprint ? { fingerprint: pi.fingerprint } : {}),
        capture_before: Math.floor(now() / 1000) + state.holdDays * 86_400,
        incremental_authorization: {
          status: pi.incremental ? "available" : "unavailable",
        },
      },
    },
  });

  const view = (pi: Intent): Json => {
    const { incremental: _i, refunded: _r, fingerprint: _f, ...rest } = pi;
    return {
      ...rest,
      // A guest card step's PaymentIntent has no charge until the guest pays.
      latest_charge:
        pi.capture_method &&
        pi.status === "requires_payment_method" &&
        !pi.last_payment_error
          ? null
          : charge(pi),
    };
  };

  /** The values of `prefix[...]` keys, e.g. metadata[...]. */
  const nested = (p: URLSearchParams, prefix: string) => {
    const out: Record<string, string> = {};
    for (const [k, v] of p) {
      const m = new RegExp(`^${prefix}\\[([^\\]]+)\\]$`).exec(k);
      if (m) out[m[1]] = v;
    }
    return out;
  };

  const error = (
    status: number,
    type: string,
    code?: string,
    extra: Json = {},
  ) => ({
    status,
    body: { error: { type, code, message: "Mock Stripe error", ...extra } },
  });

  function route(
    method: string,
    path: string,
    p: URLSearchParams,
    version: string | null,
  ): { status: number; body: Json } {
    let m: RegExpExecArray | null;
    if (method === "POST" && path === "/v1/customers") {
      const c = {
        id: id("cus"),
        object: "customer",
        email: p.get("email"),
        metadata: metadataOf(p),
      };
      state.customers.set(c.id, c);
      return { status: 200, body: c };
    }
    if (method === "DELETE" && (m = /^\/v1\/customers\/([^/]+)$/.exec(path))) {
      if (!state.customers.delete(m[1]))
        return error(404, "invalid_request_error", "resource_missing");
      // Deleting a Customer removes its saved cards.
      for (const card of state.cards.values())
        if (card.customer === m[1]) card.customer = null;
      return {
        status: 200,
        body: { id: m[1], object: "customer", deleted: true },
      };
    }
    if (method === "GET" && path === "/v1/payment_intents") {
      const customer = p.get("customer");
      if (!customer || !state.customers.has(customer))
        return error(400, "invalid_request_error", "resource_missing");
      return {
        status: 200,
        body: {
          object: "list",
          data: [...state.intents.values()]
            .filter((pi) => pi.customer === customer)
            .reverse()
            .map(view),
        },
      };
    }
    if (method === "POST" && (m = /^\/v1\/customers\/([^/]+)$/.exec(path))) {
      const c = state.customers.get(m[1]);
      if (!c) return error(404, "invalid_request_error", "resource_missing");
      return { status: 200, body: c };
    }
    if (method === "POST" && path === "/v1/setup_intents") {
      const sid = id("seti");
      return {
        status: 200,
        body: {
          id: sid,
          object: "setup_intent",
          client_secret: `${sid}_secret_mock`,
          customer: p.get("customer"),
          status: "requires_payment_method",
          payment_method: null,
        },
      };
    }
    if (
      method === "POST" &&
      path === "/v1/checkout/sessions" &&
      p.get("mode") === "payment"
    ) {
      if (
        p.get("payment_intent_data[capture_method]") !== "manual" ||
        p.get("payment_method_types[0]") !== "card" ||
        p.has("payment_method_types[1]") ||
        p.has("customer")
      )
        return error(400, "invalid_request_error", "parameter_invalid");
      // The card is saved only with both: a Customer made by Checkout, and the
      // PaymentIntent set up for a later charge without the customer.
      const saveCard =
        p.get("payment_intent_data[setup_future_usage]") === "off_session";
      if (
        saveCard !== (p.get("customer_creation") === "always") ||
        (p.has("payment_intent_data[setup_future_usage]") && !saveCard)
      )
        return error(400, "invalid_request_error", "parameter_invalid");
      const expiresAt = Number(p.get("expires_at"));
      if (!(expiresAt >= Math.floor(now() / 1000) + 30 * 60))
        return error(400, "invalid_request_error", "parameter_invalid");
      const cid = `cs_test_${(++seq).toString(36)}${"x".repeat(8)}`;
      const session = {
        id: cid,
        object: "checkout.session",
        mode: "payment",
        status: "open",
        url: `https://checkout.stripe.com/c/pay/${cid}`,
        customer: null,
        customer_email: p.get("customer_email"),
        success_url: p.get("success_url"),
        cancel_url: p.get("cancel_url"),
        expires_at: expiresAt,
        metadata: nested(p, "metadata"),
        intent_metadata: nested(p, "payment_intent_data\\[metadata\\]"),
        amount: Number(p.get("line_items[0][price_data][unit_amount]")),
        currency: p.get("line_items[0][price_data][currency]"),
        submit_message: p.get("custom_text[submit][message]"),
        save_card: saveCard,
        setup_intent: null,
        payment_intent: null as string | null,
      };
      state.guestCheckouts.set(cid, session);
      return { status: 200, body: session };
    }
    if (
      method === "GET" &&
      (m = /^\/v1\/checkout\/sessions\/([^/]+)$/.exec(path)) &&
      state.guestCheckouts.has(m[1])
    ) {
      const session = state.guestCheckouts.get(m[1])!;
      const expanded = p
        .getAll("expand[0]")
        .includes("payment_intent.latest_charge");
      const pi = session.payment_intent
        ? state.intents.get(session.payment_intent)
        : null;
      return {
        status: 200,
        body: {
          ...session,
          payment_intent: pi ? (expanded ? view(pi) : pi.id) : null,
        },
      };
    }
    if (
      method === "POST" &&
      (m = /^\/v1\/checkout\/sessions\/([^/]+)\/expire$/.exec(path))
    ) {
      const session = state.guestCheckouts.get(m[1]);
      if (!session)
        return error(404, "invalid_request_error", "resource_missing");
      if (session.status !== "open")
        return error(
          400,
          "invalid_request_error",
          "checkout_session_unexpected_state",
        );
      session.status = "expired";
      return { status: 200, body: { ...session } };
    }
    if (
      method === "POST" &&
      path === "/v1/payment_intents" &&
      !p.has("confirm")
    ) {
      // The guest card step on phones: not confirmed; no Customer, except with the
      // card saved for a later charge (Charge the rest).
      const customer = p.get("customer");
      if (
        p.get("capture_method") !== "manual" ||
        p.get("payment_method_types[0]") !== "card" ||
        (customer !== null) !==
          (p.get("setup_future_usage") === "off_session") ||
        (customer !== null && !state.customers.has(customer))
      )
        return error(400, "invalid_request_error", "parameter_invalid");
      const pid = id("pi");
      const pi: Intent = {
        id: pid,
        object: "payment_intent",
        status: "requires_payment_method",
        amount: Number(p.get("amount")),
        amount_capturable: 0,
        amount_received: 0,
        currency: p.get("currency") ?? "",
        customer: customer ?? "",
        payment_method: "",
        metadata: metadataOf(p),
        incremental: false,
        refunded: 0,
        capture_method: "manual",
        client_secret: `${pid}_secret_mock`,
        setup_future_usage: customer ? "off_session" : null,
      };
      state.intents.set(pid, pi);
      return { status: 200, body: view(pi) };
    }
    if (method === "POST" && path === "/v1/checkout/sessions") {
      if (p.get("mode") !== "setup")
        return error(400, "invalid_request_error", "parameter_invalid");
      const customer = p.get("customer");
      if (!customer || !state.customers.has(customer))
        return error(400, "invalid_request_error", "resource_missing");
      const cid = `cs_test_${(++seq).toString(36)}${"x".repeat(8)}`;
      const sid = id("seti");
      const meta = (prefix: string) => {
        const out: Record<string, string> = {};
        for (const [k, v] of p) {
          const m = new RegExp(`^${prefix}\\[(.+)\\]$`).exec(k);
          if (m) out[m[1]] = v;
        }
        return out;
      };
      const session = {
        id: cid,
        object: "checkout.session",
        mode: "setup",
        status: "open",
        url: `https://checkout.stripe.com/c/pay/${cid}`,
        customer,
        success_url: p.get("success_url"),
        cancel_url: p.get("cancel_url"),
        metadata: meta("metadata"),
        setup_intent: {
          id: sid,
          object: "setup_intent",
          client_secret: `${sid}_secret_mock`,
          customer,
          status: "requires_payment_method",
          payment_method: null,
          metadata: meta("setup_intent_data\\[metadata\\]"),
        },
      };
      state.checkouts.set(cid, session);
      return { status: 200, body: { ...session, setup_intent: sid } };
    }
    if (
      method === "GET" &&
      (m = /^\/v1\/checkout\/sessions\/([^/]+)$/.exec(path))
    ) {
      const session = state.checkouts.get(m[1]);
      if (!session)
        return error(404, "invalid_request_error", "resource_missing");
      const expanded = p.getAll("expand[0]").includes("setup_intent");
      const si = session.setup_intent as Json;
      return {
        status: 200,
        body: { ...session, setup_intent: expanded ? si : si.id },
      };
    }
    if (method === "POST" && path === "/v1/ephemeral_keys") {
      if (!version)
        return error(400, "invalid_request_error", "missing_version");
      return {
        status: 200,
        body: {
          id: id("ephkey"),
          object: "ephemeral_key",
          secret: `ek_test_${seq}`,
        },
      };
    }
    if (
      method === "GET" &&
      (m = /^\/v1\/customers\/([^/]+)\/payment_methods$/.exec(path))
    ) {
      const data = [...state.cards]
        .filter(([, c]) => c.customer === m![1])
        .map(([pm, c]) => ({
          id: pm,
          object: "payment_method",
          type: "card",
          customer: c.customer,
          card: { brand: "visa", last4: "4242", exp_month: 12, exp_year: 2030 },
        }));
      return { status: 200, body: { object: "list", data } };
    }
    if ((m = /^\/v1\/payment_methods\/([^/]+)(\/detach)?$/.exec(path))) {
      const card = state.cards.get(m[1]);
      if (!card) return error(404, "invalid_request_error", "resource_missing");
      if (m[2] && method === "POST") card.customer = null;
      return {
        status: 200,
        body: {
          id: m[1],
          object: "payment_method",
          type: "card",
          customer: card.customer,
          card: { brand: "visa", last4: "4242", exp_month: 12, exp_year: 2030 },
        },
      };
    }
    if (method === "POST" && path === "/v1/payment_intents") {
      const pm = p.get("payment_method") ?? "";
      const card = state.cards.get(pm);
      if (!card || card.customer !== p.get("customer"))
        return error(400, "invalid_request_error", "resource_missing");
      if (
        !p.has("capture_method") &&
        p.get("confirm") === "true" &&
        p.get("off_session") === "true"
      ) {
        // The second charge of Charge the rest: off-session, captured at once.
        const amount = Number(p.get("amount"));
        if (amount < state.minimumCharge)
          return error(400, "invalid_request_error", "amount_too_small");
        const pi: Intent = {
          id: id("pi"),
          object: "payment_intent",
          status: "succeeded",
          amount,
          amount_capturable: 0,
          amount_received: amount,
          currency: p.get("currency") ?? "",
          customer: p.get("customer") ?? "",
          payment_method: pm,
          metadata: metadataOf(p),
          incremental: false,
          refunded: 0,
        };
        state.intents.set(pi.id, pi);
        if (card.behaviour === "processing") {
          Object.assign(pi, { status: "processing", amount_received: 0 });
          return { status: 200, body: view(pi) };
        }
        if (
          ["declined", "insufficient", "sca", "expired"].includes(
            card.behaviour,
          )
        ) {
          const code =
            card.behaviour === "sca"
              ? "authentication_required"
              : card.behaviour === "expired"
                ? "expired_card"
                : "card_declined";
          const decline_code =
            card.behaviour === "sca"
              ? "authentication_required"
              : card.behaviour === "insufficient"
                ? "insufficient_funds"
                : card.behaviour === "declined"
                  ? "generic_decline"
                  : undefined;
          // Stripe leaves a failed off-session charge in requires_payment_method.
          Object.assign(pi, {
            status: "requires_payment_method",
            amount_received: 0,
            last_payment_error: { code, decline_code },
          });
          return error(402, "card_error", code, {
            decline_code,
            payment_intent: view(pi),
          });
        }
        return { status: 200, body: view(pi) };
      }
      if (
        p.get("capture_method") !== "manual" ||
        p.get("confirm") !== "true" ||
        p.get("off_session") !== "true"
      )
        return error(400, "invalid_request_error", "parameter_invalid");
      const pi: Intent = {
        id: id("pi"),
        object: "payment_intent",
        status: "requires_capture",
        amount: Number(p.get("amount")),
        amount_capturable: Number(p.get("amount")),
        amount_received: 0,
        currency: p.get("currency") ?? "",
        customer: p.get("customer") ?? "",
        payment_method: pm,
        metadata: metadataOf(p),
        incremental:
          card.behaviour === "visa" &&
          p.get(
            "payment_method_options[card][request_incremental_authorization]",
          ) === "if_available",
        refunded: 0,
      };
      if (
        ["declined", "insufficient", "sca", "expired"].includes(card.behaviour)
      ) {
        pi.status =
          card.behaviour === "sca"
            ? "requires_action"
            : "requires_payment_method";
        pi.amount_capturable = 0;
        state.intents.set(pi.id, pi);
        return error(
          402,
          "card_error",
          card.behaviour === "sca"
            ? "authentication_required"
            : card.behaviour === "expired"
              ? "expired_card"
              : "card_declined",
          {
            decline_code:
              card.behaviour === "insufficient"
                ? "insufficient_funds"
                : undefined,
            payment_intent: view(pi),
          },
        );
      }
      state.intents.set(pi.id, pi);
      return { status: 200, body: view(pi) };
    }
    if (
      (m =
        /^\/v1\/payment_intents\/([^/]+)(?:\/(capture|cancel|increment_authorization))?$/.exec(
          path,
        ))
    ) {
      const pi = state.intents.get(m[1]);
      if (!pi) return error(404, "invalid_request_error", "resource_missing");
      const action = m[2];
      if (method === "GET") return { status: 200, body: view(pi) };
      if (action === "capture") {
        if (pi.status === "canceled")
          return error(
            400,
            "invalid_request_error",
            "charge_expired_for_capture",
          );
        if (pi.status !== "requires_capture")
          return error(
            400,
            "invalid_request_error",
            "payment_intent_unexpected_state",
          );
        const amount = Number(
          p.get("amount_to_capture") ?? pi.amount_capturable,
        );
        if (amount > pi.amount_capturable)
          return error(400, "invalid_request_error", "amount_too_large");
        Object.assign(pi, {
          status: "succeeded",
          amount_received: amount,
          amount_capturable: 0,
        });
        return { status: 200, body: view(pi) };
      }
      if (action === "cancel") {
        if (pi.status === "succeeded")
          return error(
            400,
            "invalid_request_error",
            "payment_intent_unexpected_state",
          );
        Object.assign(pi, { status: "canceled", amount_capturable: 0 });
        return { status: 200, body: view(pi) };
      }
      if (action === "increment_authorization") {
        if (pi.status !== "requires_capture" || !pi.incremental)
          return error(
            400,
            "invalid_request_error",
            "payment_intent_unexpected_state",
          );
        if (state.declineIncrements)
          return error(402, "card_error", "card_declined");
        const amount = Number(p.get("amount"));
        Object.assign(pi, { amount, amount_capturable: amount });
        return { status: 200, body: view(pi) };
      }
    }
    if (method === "POST" && path === "/v1/refunds") {
      const pi = state.intents.get(p.get("payment_intent") ?? "");
      if (!pi || pi.status !== "succeeded")
        return error(400, "invalid_request_error", "charge_not_refundable");
      const amount = Number(p.get("amount"));
      if (pi.refunded + amount > pi.amount_received)
        return error(400, "invalid_request_error", "amount_too_large");
      pi.refunded += amount;
      const r = {
        id: id("re"),
        object: "refund",
        amount,
        status: state.refundStatus,
        payment_intent: pi.id,
        metadata: metadataOf(p),
      };
      state.refunds.set(r.id, r);
      return { status: 200, body: r };
    }
    return error(404, "invalid_request_error", "unknown_route");
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method;
    const text = method === "POST" ? await request.text() : "";
    if (method !== "GET" && method !== "POST" && method !== "DELETE")
      return Response.json(error(405, "invalid_request_error").body, {
        status: 405,
      });
    const params =
      method === "POST" ? new URLSearchParams(text) : url.searchParams;
    const key = request.headers.get("idempotency-key");
    const version = request.headers.get("stripe-version");
    state.calls.push({ method, path: url.pathname, key, version, params });
    if (!/^Bearer sk_test_/.test(request.headers.get("authorization") ?? ""))
      return Response.json(error(401, "invalid_request_error").body, {
        status: 401,
      });
    const failure = state.failures.find(
      (f) => f.times > 0 && f.path.test(url.pathname),
    );
    if (failure && !failure.after) {
      failure.times--;
      if (failure.kind === "network") throw new TypeError("fetch failed");
      if (failure.kind === "refused") {
        const refused = error(
          400,
          "invalid_request_error",
          "parameter_invalid",
        );
        return Response.json(refused.body, { status: refused.status });
      }
      return Response.json({ error: { type: "api_error" } }, { status: 500 });
    }
    const fingerprint = `${method} ${url.pathname} ${text}`;
    let answer: { status: number; body: Json };
    const held = key ? state.idempotency.get(key) : undefined;
    if (held)
      answer =
        held.fingerprint === fingerprint
          ? held
          : error(400, "idempotency_error", "idempotency_key_in_use");
    else {
      answer = route(method, url.pathname, params, version);
      if (key && method === "POST" && answer.status !== 500)
        state.idempotency.set(key, { fingerprint, ...answer });
    }
    // A failure "after" the work: Stripe did it, but the answer is lost.
    if (failure?.after) {
      failure.times--;
      throw new TypeError("fetch failed");
    }
    return Response.json(answer.body, { status: answer.status });
  }

  return {
    state,
    handle,
    /** A Customer, as if made earlier. */
    customer(email = "driver@example.com") {
      const c = { id: id("cus"), object: "customer", email };
      state.customers.set(c.id, c);
      return c.id;
    },
    /** Saves a card on a customer: `pm_card_<behaviour>`, or a new ID per call. */
    attachCard(customer: string, behaviour = "visa", pm?: string) {
      const pmId = pm ?? `pm_card_${behaviour}${seq++}`;
      state.cards.set(pmId, { customer, behaviour });
      return pmId;
    },
    /**
     * The driver finishes Stripe's page: a card is saved on the session's Customer and
     * its SetupIntent succeeds (`attach: false`: the card is not on the Customer).
     */
    completeCheckout(checkoutId: string, { attach = true } = {}) {
      const session = state.checkouts.get(checkoutId)!;
      const si = session.setup_intent as Json;
      const pmId = `pm_card_visa${seq++}`;
      state.cards.set(pmId, {
        customer: attach ? (session.customer as string) : null,
        behaviour: "visa",
      });
      Object.assign(si, { status: "succeeded", payment_method: pmId });
      session.status = "complete";
      return { paymentMethod: pmId, setupIntent: si };
    },
    /**
     * The guest completes a card step on Stripe's surface (a Checkout page, or the
     * PaymentSheet confirming its PaymentIntent): the card authorises a manual-capture
     * hold. Returns the PaymentIntent, for the webhook's event.
     */
    guestPays(
      cardStepId: string,
      {
        fingerprint = "fpSampleCard0001",
        amount,
        later = "visa",
      }: {
        fingerprint?: string;
        amount?: number;
        /** How a card saved here answers the later off-session charge. */
        later?: string;
      } = {},
    ): Json {
      let pi: Intent;
      let saveCard = false;
      if (cardStepId.startsWith("cs_")) {
        const session = state.guestCheckouts.get(cardStepId)!;
        saveCard = session.save_card === true;
        if (session.payment_intent)
          pi = state.intents.get(session.payment_intent)!;
        else {
          pi = {
            id: id("pi"),
            object: "payment_intent",
            status: "requires_payment_method",
            amount: amount ?? (session.amount as number),
            amount_capturable: 0,
            amount_received: 0,
            currency: session.currency as string,
            customer: "",
            payment_method: "",
            metadata: session.intent_metadata as Record<string, string>,
            incremental: false,
            refunded: 0,
            capture_method: "manual",
          };
          state.intents.set(pi.id, pi);
          session.payment_intent = pi.id;
        }
        session.status = "complete";
        if (saveCard && !pi.customer) {
          // Checkout makes the Customer when the page is confirmed, and keeps the
          // email typed on it there.
          const c = {
            id: id("cus"),
            object: "customer",
            email: session.customer_email ?? "typed-on-checkout@example.com",
          };
          state.customers.set(c.id, c);
          session.customer = c.id;
          Object.assign(pi, {
            customer: c.id,
            setup_future_usage: "off_session",
          });
        }
      } else {
        pi = state.intents.get(cardStepId)!;
        saveCard = pi.setup_future_usage === "off_session";
      }
      const pm = `pm_card_guest${seq++}`;
      // Saved on the Customer only when the card step asked for it.
      state.cards.set(pm, {
        customer: saveCard ? pi.customer : null,
        behaviour: saveCard ? later : "visa",
      });
      Object.assign(pi, {
        status: "requires_capture",
        amount_capturable: pi.amount,
        payment_method: pm,
        fingerprint,
        last_payment_error: null,
      });
      return view(pi);
    },
    /** A card is declined on the card step; it stays open. Returns the PaymentIntent. */
    guestDeclined(cardStepId: string): Json {
      let pi: Intent;
      if (cardStepId.startsWith("cs_")) {
        const session = state.guestCheckouts.get(cardStepId)!;
        if (!session.payment_intent) {
          pi = {
            id: id("pi"),
            object: "payment_intent",
            status: "requires_payment_method",
            amount: session.amount as number,
            amount_capturable: 0,
            amount_received: 0,
            currency: session.currency as string,
            customer: "",
            payment_method: "",
            metadata: session.intent_metadata as Record<string, string>,
            incremental: false,
            refunded: 0,
            capture_method: "manual",
          };
          state.intents.set(pi.id, pi);
          session.payment_intent = pi.id;
        } else pi = state.intents.get(session.payment_intent)!;
      } else pi = state.intents.get(cardStepId)!;
      pi.last_payment_error = {
        code: "card_declined",
        decline_code: "generic_decline",
      };
      pi.status = "requires_payment_method";
      return view(pi);
    },
    guestCheckout: (id: string) => state.guestCheckouts.get(id),
    /** The page's time ran out. */
    expireCheckout(checkoutId: string) {
      state.checkouts.get(checkoutId)!.status = "expired";
    },
    /** The card network drops a hold, as after 7 days. */
    expire(paymentIntentId: string) {
      const pi = state.intents.get(paymentIntentId)!;
      Object.assign(pi, { status: "canceled", amount_capturable: 0 });
    },
    intent: (pid: string) => state.intents.get(pid),
    /** The PaymentIntents made as second charges (`kind: rest`), oldest first. */
    restIntents: () =>
      [...state.intents.values()].filter((pi) => pi.metadata.kind === "rest"),
    /** How a saved card answers from now on (see `guestPays`' `later`). */
    setCard(pm: string, behaviour: string) {
      state.cards.get(pm)!.behaviour = behaviour;
    },
    callsTo: (path: RegExp, method = "POST") =>
      state.calls.filter((c) => c.method === method && path.test(c.path)),
  };
}

export type MockStripe = ReturnType<typeof createMockStripe>;
