"use server";

import { guestDeps } from "@/lib/guests/deps";
import { saveGuestSettings } from "@/lib/guests/settings";
import { isSettlementMode } from "@/lib/guests/store";
import {
  guestHealth,
  guestSummary,
  modeChangeText,
  type GuestHealthEntry,
  type GuestSummary,
} from "@/lib/guests/support";
import { paymentDeps } from "@/lib/payments/registry";
import { asAdmin as gate, field } from "@/lib/server/admin-action";
import { peerLabels } from "../sessions/rows";
import { MODE_NAMES } from "./names";

export type SettingsState = {
  ok?: boolean;
  message?: string;
  code?: string;
  nextStep?: string;
  summary?: GuestSummary;
  /** Peer names, by ID, for the running cost by operator. */
  peers?: Record<string, string>;
  /** A change of mode asks once more, in these words; nothing is saved yet. */
  confirm?: { mode: string; limitMultiple: string; text: string };
};

const OPTIONS = {
  shown: () => false,
  fallback: "Something went wrong. Reload the page to see what is saved.",
  what: "guest charging settings",
};

const deps = (actor: string) => guestDeps(paymentDeps(actor));

async function read(actor: string): Promise<SettingsState> {
  return {
    ok: true,
    summary: await guestSummary(deps(actor)),
    peers: Object.fromEntries(await peerLabels()),
  };
}

/** What Settings shows. */
export async function settingsAction(
  _prev: SettingsState,
  form: FormData,
): Promise<SettingsState> {
  return gate(form, read, OPTIONS);
}

/**
 * Saves the settlement mode and the session limit, compare-and-set on the revision the
 * page showed and audited with the old and new values. A change of a saved mode is
 * asked once more first.
 */
export async function saveSettingsAction(
  _prev: SettingsState,
  form: FormData,
): Promise<SettingsState> {
  return gate(
    form,
    async (actor): Promise<SettingsState> => {
      const mode = field(form, "mode");
      const multiple = field(form, "limitMultiple").trim();
      const rev = field(form, "rev");
      if (!isSettlementMode(mode))
        return { ok: false, message: "Choose a settlement mode." };
      if (!/^[2-5]$/.test(multiple))
        return {
          ok: false,
          message: "The session limit is a whole number from 2 to 5.",
        };
      if (!/^\d{1,15}$/.test(rev))
        return { ok: false, message: "Reload the page." };
      const d = deps(actor);
      const summary = await guestSummary(d);
      const saved = summary.settings.settlementMode;
      const option = summary.options.find((o) => o.mode === mode);
      if (!option?.available)
        return {
          ok: false,
          message: option?.note ?? "This mode is not available.",
          code: "mode_not_available",
          nextStep: "Choose another mode.",
        };
      if (saved && saved !== mode && field(form, "confirmed") !== mode)
        return {
          ok: true,
          confirm: {
            mode,
            limitMultiple: multiple,
            text: modeChangeText(
              saved,
              mode,
              Number(multiple),
              summary.holds,
              summary.runningCharges,
              MODE_NAMES,
            ),
          },
        };
      const r = await saveGuestSettings(
        {
          rev: Number(rev),
          mode,
          limitMultiple: Number(multiple),
          actor,
        },
        d.guests,
      );
      if (!r.ok)
        return {
          ok: false,
          message:
            r.error === "changed"
              ? "Another admin saved first. Nothing was changed."
              : r.error === "mode_not_available"
                ? "Charge the rest is not available in this version."
                : "These settings are not valid.",
          code: r.error,
          nextStep: "Reload the page to see what is saved, then save again.",
        };
      return {
        ...(await read(actor)),
        message: "Saved. It applies to guest charges started from now on.",
      };
    },
    OPTIONS,
  );
}

export type GuestHealthState = {
  ok?: boolean;
  message?: string;
  entries?: GuestHealthEntry[];
  peers?: Record<string, string>;
};

/** What guest charging wants a person to look at, for Setup and Health. */
export async function guestHealthAction(
  _prev: GuestHealthState,
  form: FormData,
): Promise<GuestHealthState> {
  return gate(
    form,
    async (actor): Promise<GuestHealthState> => ({
      ok: true,
      entries: await guestHealth(deps(actor)),
      peers: Object.fromEntries(await peerLabels()),
    }),
    OPTIONS,
  );
}
