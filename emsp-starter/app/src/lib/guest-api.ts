import { ApiError, DEMO_STATUS, request, SAMPLE_LOCATIONS } from "./api";
import { isOfflineDemo } from "./config";
import { createDemoGuest } from "./guest-demo";
import { loadGuestSecret, saveGuestSecret } from "./guest-secret";
import type {
  AgreementGiven,
  DemoCardAction,
  GuestChargeView,
  GuestLink,
  GuestQuote,
  GuestReceipt,
  GuestSession,
  GuestStarted,
} from "./guest";
import type { CommandView, ProblemReport } from "./charging";
import { createDemoCharging } from "./demo-charge";

void DEMO_STATUS;

/*
 * Guest charging: a driver charges and pays without an account. The server knows the
 * guest by a secret kept on the device (an HttpOnly cookie on the web, the keychain or
 * keystore on phones) and a charge's holder by the token in its link; the app only asks
 * and shows. In the offline demo every call runs on the device (guest-demo.ts) and sends
 * nothing.
 */
const demo = createDemoGuest(
  SAMPLE_LOCATIONS,
  createDemoCharging(SAMPLE_LOCATIONS),
);

const enc = encodeURIComponent;

/** The guest's own credentials, or a charge link's token (its holder's, view-stop-receipt). */
async function call<T>(
  path: string,
  init: { method?: "GET" | "POST"; body?: unknown; link?: string | null } = {},
): Promise<T> {
  const { link, ...rest } = init;
  if (link)
    return request<T>(path, { ...rest, authorization: `Guest-Link ${link}` });
  const secret = await loadGuestSecret();
  return request<T>(path, {
    ...rest,
    ...(secret ? { authorization: `Guest ${secret}` } : { credentials: true }),
  });
}

/**
 * Makes sure this device has a guest: the one it already has, or a new one. On the web
 * the cookie must stick: the guest is read back, and if the browser dropped it (storage
 * blocked, or the app and the API on different sites) this throws `no_storage` before
 * any card page opens. Phones keep the secret the server returns once.
 */
export async function ensureGuest(): Promise<void> {
  if (isOfflineDemo()) return demo.ensure();
  const made = await call<{ id: string; secret?: string }>("/api/v1/guest", {
    method: "POST",
    body: {},
  });
  if (made.secret) await saveGuestSecret(made.secret);
  try {
    await call("/api/v1/guest");
  } catch (e) {
    if (e instanceof ApiError && e.code === "unauthorized")
      throw new ApiError("no_storage", "The device kept no guest.");
    throw e;
  }
}

export function getGuestQuote(
  locationId: string,
  evseUid: string,
  connectorId: string,
): Promise<GuestQuote> {
  if (isOfflineDemo()) return demo.quote(locationId, evseUid, connectorId);
  const q = new URLSearchParams({ locationId, evseUid, connectorId });
  return call<GuestQuote>(`/api/v1/guest/quote?${q}`);
}

export type GuestStartInput = {
  requestId: string;
  locationId: string;
  evseUid: string;
  connectorId: string;
  email?: string;
  mode: string;
  limitMultiple: number;
  /** Charge the rest only: the agreement the guest ticked (see `agreementFor`). */
  agreement?: AgreementGiven;
};

/** The first step of a start: claims the charge and opens the card step. */
export function startGuestCharge(
  input: GuestStartInput,
): Promise<GuestStarted> {
  if (isOfflineDemo()) return demo.start(input);
  return call<GuestStarted>("/api/v1/guest/charges", {
    method: "POST",
    body: input,
  });
}

export async function getGuestCharge(
  id: string,
  link?: string | null,
): Promise<GuestChargeView> {
  if (isOfflineDemo()) return demo.charge(id);
  return call<GuestChargeView>(`/api/v1/guest/charges/${enc(id)}`, { link });
}

export function listGuestCharges(): Promise<{
  charges: { id: string; createdAt: string; hasEmail: boolean }[];
}> {
  if (isOfflineDemo()) return demo.list();
  return call("/api/v1/guest/charges");
}

/** Back from Stripe's page: asks the server whether the hold is there. */
export function confirmGuestCardStep(id: string): Promise<{
  charge: GuestChargeView;
}> {
  if (isOfflineDemo()) return demo.confirm(id);
  return call(`/api/v1/guest/charges/${enc(id)}/card-step/confirm`, {
    method: "POST",
    body: {},
  });
}

/** Ends the card step: never starts a charge. */
export function cancelGuestCardStep(id: string): Promise<{
  charge: GuestChargeView;
}> {
  if (isOfflineDemo()) return demo.cancel(id);
  return call(`/api/v1/guest/charges/${enc(id)}/card-step/cancel`, {
    method: "POST",
    body: {},
  });
}

/** The labelled demo card step's buttons (demo mode only). */
export function demoGuestCardStep(
  id: string,
  action: DemoCardAction,
): Promise<{ charge: GuestChargeView; bank?: boolean }> {
  if (isOfflineDemo()) return demo.card(id, action);
  return call(`/api/v1/guest/charges/${enc(id)}/card-step/demo`, {
    method: "POST",
    body: { action },
  });
}

export function getGuestSession(
  id: string,
  link?: string | null,
): Promise<GuestSession> {
  if (isOfflineDemo()) return demo.session(id);
  return call<GuestSession>(`/api/v1/guest/charges/${enc(id)}/session`, {
    link,
  });
}

export function stopGuestCharge(
  id: string,
  requestId: string,
  link?: string | null,
): Promise<{ state: string; command: CommandView }> {
  if (isOfflineDemo()) return demo.stop(id);
  return call(`/api/v1/guest/charges/${enc(id)}/stop`, {
    method: "POST",
    body: { requestId },
    link,
  });
}

export async function getGuestReceipt(
  id: string,
  link?: string | null,
): Promise<GuestReceipt> {
  if (isOfflineDemo()) return demo.receipt(id);
  return (
    await call<{ receipt: GuestReceipt }>(
      `/api/v1/guest/charges/${enc(id)}/receipt`,
      { link },
    )
  ).receipt;
}

/** Emails the receipt again, to the saved address only. */
export async function emailGuestReceipt(
  id: string,
  link?: string | null,
): Promise<{ sent: boolean; demo: boolean }> {
  if (isOfflineDemo()) return { sent: false, demo: true };
  const res = await call<{ sent: boolean; demo: boolean } | undefined>(
    `/api/v1/guest/charges/${enc(id)}/receipt/email`,
    { method: "POST", body: {}, link },
  );
  return res ?? { sent: true, demo: false };
}

/** Saves the charge's email; once the hold is placed its link is sent to it. */
export async function setGuestEmail(
  id: string,
  email: string,
): Promise<{ saved: boolean; sent: boolean; demo: boolean }> {
  if (isOfflineDemo()) return demo.email(id, email);
  return call(`/api/v1/guest/charges/${enc(id)}/email`, {
    method: "POST",
    body: { email },
  });
}

export function getGuestLink(id: string): Promise<GuestLink> {
  if (isOfflineDemo()) return demo.link(id);
  return call<GuestLink>(`/api/v1/guest/charges/${enc(id)}/link`);
}

/** "Replace the link" and "Turn the link off": either ends every link given out. */
export function changeGuestLink(
  id: string,
  action: "replace" | "off",
): Promise<GuestLink> {
  if (isOfflineDemo()) return demo.changeLink(id, action);
  return call<GuestLink>(`/api/v1/guest/charges/${enc(id)}/link`, {
    method: "POST",
    body: { action },
  });
}

/** A problem with this charge, for the network's admins (three a charge). */
export function reportGuestProblem(
  id: string,
  report: Pick<ProblemReport, "category" | "message" | "photo">,
): Promise<{ id: string }> {
  if (isOfflineDemo()) return demo.report(id, report);
  return call(`/api/v1/guest/charges/${enc(id)}/problems`, {
    method: "POST",
    body: report,
  });
}

/**
 * This device's recent guest charges, each with its page's reading, newest first. A
 * charge the server no longer shows (a 404) is left out. At most `max` are read.
 */
export async function recentGuestCharges(max = 8): Promise<GuestSession[]> {
  // A device with no guest yet has no charges: the server's 401 is an empty list.
  const { charges } = await listGuestCharges().catch((e: unknown) => {
    if (e instanceof ApiError && e.code === "unauthorized")
      return { charges: [] };
    throw e;
  });
  const read = await Promise.all(
    charges.slice(0, max).map((c) => getGuestSession(c.id).catch(() => null)),
  );
  return read.filter((s): s is GuestSession => s !== null);
}

/**
 * The id of this device's open charge at a place, if it has one: scanning or typing a
 * charger's ID where this device has a charge open resumes it. A code printed on a
 * charger is public and grants nothing, so another device sees only the connector's
 * status.
 */
export async function openGuestChargeAt(
  locationId: string,
): Promise<string | null> {
  const open = (await recentGuestCharges(3)).find(
    (s) =>
      s.charge.state !== "ended" &&
      s.place?.id === locationId &&
      !(s.payment && s.session && !s.session.open),
  );
  return open?.charge.id ?? null;
}
