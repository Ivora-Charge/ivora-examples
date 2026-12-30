/**
 * The web build keeps no guest secret: the server sets it as an HttpOnly cookie, which
 * the browser sends by itself to the guest routes (the app calls them with credentials)
 * and no script can read. Phones keep theirs in the keychain (`guest-secret.ts`).
 */
export async function loadGuestSecret(): Promise<string | null> {
  return null;
}

export async function saveGuestSecret(_secret: string | null): Promise<void> {}
