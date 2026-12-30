import * as SecureStore from "expo-secure-store";

const KEY = "guest-secret";

/**
 * The guest's secret on a phone: the keychain (iOS) or keystore-backed storage
 * (Android), sent as `Authorization: Guest <secret>`. The server returns it once, to a
 * request with no Origin, and never again. The web build has none to keep: its secret
 * is an HttpOnly cookie that page script cannot read (`guest-secret.web.ts`).
 */
export async function loadGuestSecret(): Promise<string | null> {
  try {
    return await SecureStore.getItemAsync(KEY);
  } catch {
    return null;
  }
}

export async function saveGuestSecret(secret: string | null): Promise<void> {
  try {
    if (secret) await SecureStore.setItemAsync(KEY, secret);
    else await SecureStore.deleteItemAsync(KEY);
  } catch {}
}
