import "server-only";
import { config } from "@/lib/server/config";
import { isDemo } from "@/lib/server/demo";
import { MemoryGuestStore, type GuestStore } from "./store";
import { SupabaseGuestStore } from "./store-supabase";

const holder = globalThis as unknown as {
  __emspDemoGuests?: MemoryGuestStore;
  __emspGuestStoreOverride?: GuestStore;
};

/**
 * The guest store in use: Supabase in live mode; in demo mode a memory store, for as
 * long as the server process runs.
 */
export function guestStore(): GuestStore {
  if (holder.__emspGuestStoreOverride) return holder.__emspGuestStoreOverride;
  if (isDemo()) return (holder.__emspDemoGuests ??= new MemoryGuestStore());
  return new SupabaseGuestStore(
    config.supabaseUrl,
    config.supabaseServiceRoleKey,
  );
}

/** Tests only: use `store` instead, or go back to the default with undefined. */
export function setGuestStoreForTests(store: GuestStore | undefined) {
  holder.__emspGuestStoreOverride = store;
}
