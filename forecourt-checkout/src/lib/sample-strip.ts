/**
 * The "sample app" strip: for the template publisher's own demo deployments only.
 *
 * Off unless DEMO_STRIP_URL is set to an https: or mailto: link. A fork that never
 * sets it renders no strip and no link. Anything else (empty, http:, a typo) is
 * treated as unset, so a bad value hides the strip rather than showing a broken link.
 */
export function sampleStripUrl(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const raw = env.DEMO_STRIP_URL?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol === "https:" && url.hostname) return url.href;
    if (url.protocol === "mailto:" && url.pathname) return url.href;
  } catch {
    // Not a URL: treat as unset.
  }
  return null;
}
