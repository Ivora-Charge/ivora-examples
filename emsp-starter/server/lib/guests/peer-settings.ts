import "server-only";
import type { Peer, PeerStore } from "@/lib/ocpi/store";

/**
 * A peer's two guest token settings (Amendment 1a, section 4), as the admin chooses them:
 *
 * - Push guest tokens before start: follow the kind of peer (a roaming hub yes, a direct
 *   CPO no), always push, or never push.
 * - Guest token type: AD_HOC_USER, or APP_USER for a peer that refuses the first.
 *
 * Saved by compare-and-set on the peer's revision and audited with the old and new
 * values in the same write (PeerStore.setGuestTokenSettings). A change applies to later
 * guest charges only: each charge fixes both when it is made (lib/guests/token.ts).
 */
export const GUEST_PUSH_CHOICES = ["follow", "push", "no_push"] as const;
export type GuestPushChoice = (typeof GUEST_PUSH_CHOICES)[number];
export const GUEST_TOKEN_TYPES = ["AD_HOC_USER", "APP_USER"] as const;
export type GuestTokenTypeChoice = (typeof GUEST_TOKEN_TYPES)[number];

export const guestPushChoice = (
  p: Pick<Peer, "guestTokenPush">,
): GuestPushChoice =>
  p.guestTokenPush === true
    ? "push"
    : p.guestTokenPush === false
      ? "no_push"
      : "follow";

export type GuestTokenSaveOutcome =
  | { ok: true; peer: Peer }
  | {
      ok: false;
      /** changed: the peer changed since it was read (or is gone); read again. */
      error: "invalid" | "changed";
    };

export async function saveGuestTokenSettings(
  input: { peerId: string; rev: number; push: unknown; type: unknown },
  deps: { store: PeerStore; actor: string },
): Promise<GuestTokenSaveOutcome> {
  if (
    !Number.isInteger(input.rev) ||
    input.rev < 0 ||
    !(GUEST_PUSH_CHOICES as readonly unknown[]).includes(input.push) ||
    !(GUEST_TOKEN_TYPES as readonly unknown[]).includes(input.type)
  )
    return { ok: false, error: "invalid" };
  const peer = await deps.store.setGuestTokenSettings({
    peerId: input.peerId,
    ifRev: input.rev,
    push:
      input.push === "push" ? true : input.push === "no_push" ? false : null,
    type: input.type as GuestTokenTypeChoice,
    actor: deps.actor,
  });
  return peer ? { ok: true, peer } : { ok: false, error: "changed" };
}
