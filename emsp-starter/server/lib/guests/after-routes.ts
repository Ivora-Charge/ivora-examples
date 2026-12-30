import "server-only";
import { body } from "@/lib/accounts/api";
import {
  largeBody,
  PROBLEM_BODY_MAX,
  problemContent,
} from "@/lib/driver-app/routes";
import { driverAppStore } from "@/lib/driver-app/registry";
import type { DriverAppStore } from "@/lib/driver-app/store";
import { locationAppId } from "@/lib/locations/search";
import { isDemo } from "@/lib/server/demo";
import { rateLimit } from "@/lib/server/rate-limit";
import { logText } from "@/lib/server/log-error";
import { withCharge } from "./access";
import { guestReceipt, guestSessionAnswer, stopGuestCharge } from "./after";
import { guestJson } from "./api";
import { holdPlaced, linkState } from "./charge-link";
import type { GuestStartDeps } from "./deps";
import { sendLinkEmail, sendReceiptCopy, type EmailOutcome } from "./email";
import { guestRef } from "./ref";
import { startDeps, type GuestRouteDeps } from "./routes";
import { guestEmail } from "./start";
import type { GuestCharge } from "./store";

/**
 * The guest endpoints after the start. `device`: the guest on its device; `link`: also
 * the holder of that charge's link.
 *
 *   GET  /api/v1/guest/charges/{id}/session        device, link
 *   POST /api/v1/guest/charges/{id}/stop           device, link   { requestId }
 *   GET  /api/v1/guest/charges/{id}/receipt        device, link
 *   POST /api/v1/guest/charges/{id}/receipt/email  device, link   to the saved address
 *   POST /api/v1/guest/charges/{id}/email          device         { email }
 *   GET  /api/v1/guest/charges/{id}/link           device         the charge's link
 *   POST /api/v1/guest/charges/{id}/link           device         { action: replace|off }
 *   POST /api/v1/guest/charges/{id}/problems       device         3 a charge
 */
export type AfterRouteDeps = GuestRouteDeps & { app?: DriverAppStore };

const access = (deps: AfterRouteDeps, link: boolean, change = false) => ({
  link,
  change,
  deps: (actor: string) => startDeps(deps, actor),
});

const refused = (
  request: Request,
  r: { status: number; code: string; message: string },
) => guestJson(request, { error: r.message, code: r.code }, r.status);

export const sessionRoute = (
  request: Request,
  id: string,
  deps: AfterRouteDeps = {},
) =>
  withCharge(request, id, access(deps, true), async (a) =>
    guestJson(request, await guestSessionAnswer(a.charge, a.via, a.deps)),
  );

export const stopRoute = (
  request: Request,
  id: string,
  deps: AfterRouteDeps = {},
) =>
  withCharge(request, id, access(deps, true, true), async (a) => {
    const input = await body(request);
    if (!input)
      return guestJson(request, { error: "Send a JSON object." }, 400);
    const r = await stopGuestCharge(
      a.charge,
      String(input.requestId ?? ""),
      a.deps,
      a.actor,
    );
    if (!r.ok) return refused(request, r);
    const { ok: _ok, ...outcome } = r;
    void _ok;
    return guestJson(request, outcome, r.state === "created" ? 201 : 200);
  });

const NO_RECEIPT =
  "The receipt is not ready yet: it comes when the operator sends the final bill.";

export const receiptRoute = (
  request: Request,
  id: string,
  deps: AfterRouteDeps = {},
) =>
  withCharge(request, id, access(deps, true), async (a) => {
    const r = await guestReceipt(a.charge, a.deps);
    return r
      ? guestJson(request, { receipt: r.view })
      : guestJson(request, { error: NO_RECEIPT, code: "not_ready" }, 409);
  });

/** What an email that was asked for answers when it did not go. */
const NOT_SENT: Record<
  Exclude<EmailOutcome, "sent">,
  { status: number; message: string }
> = {
  no_hold: {
    status: 409,
    message: "No card hold was placed for this charge.",
  },
  no_email: { status: 409, message: "No email address is saved." },
  no_link: { status: 409, message: "This charge has no working link." },
  not_set_up: {
    status: 503,
    message: "Email is not set up on this network.",
  },
  limit: { status: 429, message: "Too many emails sent. Try again later." },
  failed: { status: 502, message: "The email could not be sent." },
};

export const receiptEmailRoute = (
  request: Request,
  id: string,
  deps: AfterRouteDeps = {},
) =>
  withCharge(request, id, access(deps, true, true), async (a) => {
    // Whatever the request says, the copy goes to the saved address alone.
    const r = await guestReceipt(a.charge, a.deps);
    if (!r)
      return guestJson(request, { error: NO_RECEIPT, code: "not_ready" }, 409);
    const outcome = await sendReceiptCopy(a.charge.commandId, r.cdr, a.deps);
    if (outcome !== "sent")
      return refused(request, { ...NOT_SENT[outcome], code: outcome });
    return guestJson(request, { sent: !isDemo(), demo: isDemo() }, 202);
  });

async function audit(
  deps: GuestStartDeps,
  action: string,
  charge: GuestCharge,
  details: Record<string, unknown> = {},
) {
  try {
    await deps.peers.audit({
      actor: deps.actor ?? "guest",
      action,
      subjectId: charge.commandId,
      details,
    });
  } catch (e) {
    console.error(`Audit of charge ${charge.commandId} failed: ${logText(e)}`);
  }
}

/**
 * Changes of a charge's email or link in ten minutes (per server instance): each one is
 * written and audited, so a device cannot fill the log.
 */
export const GUEST_CHANGES_PER_WINDOW = 20;
const changes = rateLimit({
  limit: GUEST_CHANGES_PER_WINDOW,
  windowMs: 10 * 60_000,
});
export const resetGuestChangeLimitForTests = () => changes.reset();

function tooManyChanges(request: Request, commandId: string) {
  const wait = changes.check(commandId);
  return wait === null
    ? null
    : guestJson(
        request,
        { error: "Too many changes. Try again later.", code: "limit" },
        429,
        { "Retry-After": String(wait) },
      );
}

/**
 * Adds or changes the charge's email. Before the hold the address is only saved: its
 * link email goes once the hold exists. After it, the link is emailed at once, within
 * the caps; the receipt goes to the saved address when the payment settles.
 */
export const emailRoute = (
  request: Request,
  id: string,
  deps: AfterRouteDeps = {},
) =>
  withCharge(request, id, access(deps, false, true), async (a) => {
    const input = await body(request);
    const email = guestEmail(input?.email);
    if (email === null || email === "invalid")
      return guestJson(
        request,
        { error: "Check the email address.", code: "invalid" },
        400,
      );
    const d = a.deps;
    const c = await d.commands.get(a.charge.commandId);
    const p = await d.payments.getByCommand(a.charge.commandId);
    if (!holdPlaced(p) && c?.status !== "claimed")
      return refused(request, { ...NOT_SENT.no_hold, code: "no_hold" });
    if (!d.mailer)
      return refused(request, { ...NOT_SENT.not_set_up, code: "not_set_up" });
    const tooMany = tooManyChanges(request, a.charge.commandId);
    if (tooMany) return tooMany;
    const saved = await d.guests.setEmail(
      a.charge.commandId,
      email,
      (d.now?.() ?? new Date()).toISOString(),
    );
    if (!saved) return guestJson(request, { error: "Not found." }, 404);
    // Never the address in the log.
    await audit(d, "guest.email_saved", saved);
    const outcome: EmailOutcome | "after_hold" = holdPlaced(p)
      ? await sendLinkEmail(saved.commandId, d)
      : "after_hold";
    return guestJson(request, {
      saved: true,
      sent: outcome === "sent" && !isDemo(),
      ...(outcome === "sent" ? {} : { reason: outcome }),
      demo: isDemo(),
    });
  });

async function linkAnswer(charge: GuestCharge, d: GuestStartDeps) {
  const p = await d.payments.getByCommand(charge.commandId);
  return {
    link: linkState(charge, p, d.now?.() ?? new Date()),
    hasEmail: charge.email !== null,
    demo: isDemo(),
  };
}

export const linkRoute = (
  request: Request,
  id: string,
  deps: AfterRouteDeps = {},
) =>
  withCharge(request, id, access(deps, false), async (a) =>
    guestJson(request, await linkAnswer(a.charge, a.deps)),
  );

/** "Replace the link" and "Turn the link off": either ends every link given out. */
export const changeLinkRoute = (
  request: Request,
  id: string,
  deps: AfterRouteDeps = {},
) =>
  withCharge(request, id, access(deps, false, true), async (a) => {
    const input = await body(request);
    const action = input?.action;
    if (action !== "replace" && action !== "off")
      return guestJson(request, { error: "Choose replace or off." }, 400);
    // Turning a leaked link off is never refused.
    const tooMany =
      action === "off" ? null : tooManyChanges(request, a.charge.commandId);
    if (tooMany) return tooMany;
    const changed = await a.deps.guests.changeLink(
      a.charge.commandId,
      a.charge.linkVersion,
      action === "off",
      (a.deps.now?.() ?? new Date()).toISOString(),
    );
    if (!changed)
      return refused(request, {
        status: 409,
        code: "changed",
        message: "The link was changed just now. Look again.",
      });
    await audit(a.deps, "guest.link_changed", changed, {
      action,
      version: changed.linkVersion,
    });
    return guestJson(request, await linkAnswer(changed, a.deps));
  });

/** Reports a guest may make about one charge. */
export const GUEST_REPORTS_PER_CHARGE = 3;

/** "Report a problem" from the guest's own charge (decision 14). */
export const guestProblemRoute = (
  request: Request,
  id: string,
  deps: AfterRouteDeps = {},
) =>
  withCharge(request, id, access(deps, false, true), async (a) => {
    const input = await largeBody(request, PROBLEM_BODY_MAX);
    if (input === "too_large")
      return guestJson(
        request,
        { error: "The photo is too large (1 MB at most)." },
        413,
      );
    if (!input)
      return guestJson(request, { error: "Send a JSON object." }, 400);
    const content = problemContent(input);
    if ("error" in content)
      return guestJson(request, { error: content.error }, content.status);
    const d = a.deps;
    const c = await d.commands.get(a.charge.commandId);
    if (!c?.locationId) return guestJson(request, { error: "Not found." }, 404);
    // A photo is kept only for a charge a card authorised.
    if (
      content.photo &&
      !holdPlaced(await d.payments.getByCommand(a.charge.commandId))
    )
      return refused(request, {
        status: 409,
        code: "no_hold",
        message: "A photo can be added once the card hold is placed.",
      });
    const now = (d.now?.() ?? new Date()).toISOString();
    if (
      !(await d.guests.claimReport(
        a.charge.commandId,
        GUEST_REPORTS_PER_CHARGE,
        now,
      ))
    )
      return refused(request, {
        status: 429,
        code: "limit",
        message:
          "This charge has had its three reports. Write to the network's support.",
      });
    const report = await (deps.app ?? driverAppStore()).addReport(
      {
        driverRef: guestRef(a.charge.guestId),
        commandId: a.charge.commandId,
        locationId: locationAppId({
          peerId: c.peerId,
          countryCode: c.toCountryCode,
          partyId: c.toPartyId,
          id: c.locationId,
        }),
        evseUid: c.evseUid,
        category: content.category,
        message: content.message,
        photoType: content.photo?.type ?? null,
        photoBase64: content.photo?.base64 ?? null,
      },
      now,
    );
    await audit(d, "guest.problem_reported", a.charge, {
      report_id: report.id,
      category: report.category,
    });
    return guestJson(request, { id: report.id, demo: isDemo() }, 201);
  });
