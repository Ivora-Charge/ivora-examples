/**
 * Keeps a driver token UID out of error text and logs: an OCPI Tokens URL ends in the
 * UID, and a peer's message may repeat it. The marker takes its place; everything else
 * (method, host, module, HTTP and OCPI status) stays.
 */
export const UID_MARKER = "<uid>";

const literal = (s: string) => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

/**
 * `text` without `uid`: in any case (OCPI IDs are case-insensitive), URL-encoded, or
 * written with spaces, colons or hyphens between its characters (as card UIDs and
 * UUIDs often are).
 */
export function redactUid(text: string, uid: string): string {
  if (!uid) return text;
  return text
    .replace(new RegExp(literal(encodeURIComponent(uid)), "gi"), UID_MARKER)
    .replace(
      new RegExp([...uid].map(literal).join("[\\s:-]?"), "gi"),
      UID_MARKER,
    );
}

/** A Tokens Receiver path with its last segment, the UID, replaced. */
export function redactLastSegment(pathname: string, uid: string): string {
  const at = pathname.lastIndexOf("/") + 1;
  return pathname.slice(at).toLowerCase() ===
    encodeURIComponent(uid).toLowerCase()
    ? `${pathname.slice(0, at)}${UID_MARKER}`
    : pathname;
}

/** Our own OCPI path for a log: the UID in `/tokens/{uid}/authorize` replaced. */
export function redactTokensPath(pathname: string): string {
  return pathname.replace(/(\/tokens\/)[^/]+/i, `$1${UID_MARKER}`);
}
