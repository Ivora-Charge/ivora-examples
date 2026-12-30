/**
 * A guest's driver reference: `guest:<uuid>`. Every module can tell a guest from an
 * account by the reference alone, without a lookup, and must fail closed on one: a guest
 * is never an account (no row in emsp_drivers, no saved card, no push tokens), and
 * anything that would treat it as one refuses instead.
 *
 * No `server-only` here: the admin's pages label guest references too.
 */
export const GUEST_REF_PREFIX = "guest:";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * True for any reference that starts with `guest:`, well formed or not, so a malformed
 * one is refused as a guest rather than read as an account.
 */
export function isGuestRef(ref: string | null | undefined): boolean {
  return typeof ref === "string" && ref.startsWith(GUEST_REF_PREFIX);
}

/** The driver reference of guest `id`. */
export function guestRef(id: string): string {
  const v = id.toLowerCase();
  if (!UUID.test(v)) throw new Error("A guest ID is a UUID.");
  return `${GUEST_REF_PREFIX}${v}`;
}

/** The guest ID in a well-formed guest reference; null for anything else. */
export function guestIdOf(ref: string | null | undefined): string | null {
  if (!isGuestRef(ref)) return null;
  const id = ref!.slice(GUEST_REF_PREFIX.length);
  return UUID.test(id) ? id : null;
}

/** True for a UUID in lower or upper case (a guest or charge ID in a path). */
export const isUuid = (v: string) => UUID.test(v.toLowerCase());
