"use server";

import { guestDeps } from "@/lib/guests/deps";
import {
  adminGuestEmail,
  adminStopGuestCharge,
  blockFromCharge,
  findGuestCharges,
  guestBlocks,
  guestChargeDetail,
  liftGuestBlock,
  type GuestBlockRow,
  type GuestChargeDetail,
  type GuestChargeRow,
  type SupportOutcome,
} from "@/lib/guests/support";
import { paymentDeps } from "@/lib/payments/registry";
import { installDriverAppListeners } from "@/lib/driver-app/listen";
import { asAdmin as gate, field } from "@/lib/server/admin-action";

export type GuestSupportState = {
  ok?: boolean;
  message?: string;
  code?: string;
  nextStep?: string;
  rows?: GuestChargeRow[];
  detail?: GuestChargeDetail;
  blocks?: GuestBlockRow[];
};

const OPTIONS = {
  shown: () => false,
  fallback: "Something went wrong. Open the charge again before trying again.",
  what: "guest support",
};

const deps = (actor: string) => {
  // A stop made here acts on payments and demo charging like any other.
  installDriverAppListeners();
  return guestDeps(paymentDeps(actor));
};

/** Finds guest charges by a reference, or by the day and the charger. */
export async function findGuestChargesAction(
  _prev: GuestSupportState,
  form: FormData,
): Promise<GuestSupportState> {
  return gate(
    form,
    async (actor): Promise<GuestSupportState> => {
      const r = await findGuestCharges(
        {
          reference: field(form, "reference").slice(0, 80),
          day: field(form, "day"),
          charger: field(form, "charger").slice(0, 80),
        },
        deps(actor),
      );
      if (!r.ok) return r;
      return {
        ok: true,
        rows: r.rows,
        message: r.rows.length
          ? `${r.rows.length} guest charge(s)${r.more ? ", and there are more: narrow the search" : ""}.`
          : r.more
            ? "No match in the charges read, and there are more: narrow the search."
            : "No guest charge matches.",
      };
    },
    OPTIONS,
  );
}

/** One guest charge. */
export async function guestChargeAction(
  _prev: GuestSupportState,
  form: FormData,
): Promise<GuestSupportState> {
  return gate(
    form,
    async (actor): Promise<GuestSupportState> => {
      const detail = await guestChargeDetail(
        field(form, "chargeId").trim(),
        deps(actor),
      );
      return detail
        ? { ok: true, detail }
        : { ok: false, message: "No such guest charge." };
    },
    OPTIONS,
  );
}

/** An action on one charge, then the charge as it is now. */
async function onCharge(
  form: FormData,
  run: (
    chargeId: string,
    d: ReturnType<typeof deps>,
    actor: string,
  ) => Promise<SupportOutcome>,
): Promise<GuestSupportState> {
  return gate(
    form,
    async (actor): Promise<GuestSupportState> => {
      const chargeId = field(form, "chargeId").trim();
      const d = deps(actor);
      const r = await run(chargeId, d, actor);
      const detail = await guestChargeDetail(chargeId, d);
      return { ...r, ...(detail ? { detail } : {}) };
    },
    OPTIONS,
  );
}

export async function blockGuestAction(
  _prev: GuestSupportState,
  form: FormData,
): Promise<GuestSupportState> {
  return onCharge(form, (id, d, actor) =>
    blockFromCharge(id, field(form, "kind"), d, actor),
  );
}

export async function stopGuestAction(
  _prev: GuestSupportState,
  form: FormData,
): Promise<GuestSupportState> {
  return onCharge(form, (id, d, actor) =>
    adminStopGuestCharge(id, field(form, "requestId"), d, actor),
  );
}

export async function emailGuestAction(
  _prev: GuestSupportState,
  form: FormData,
): Promise<GuestSupportState> {
  const what = field(form, "what");
  return onCharge(form, async (id, d) =>
    what === "link" || what === "receipt"
      ? adminGuestEmail(id, what, d)
      : { ok: false, message: "Choose the link or the receipt." },
  );
}

/** The blocks in force. */
export async function guestBlocksAction(
  _prev: GuestSupportState,
  form: FormData,
): Promise<GuestSupportState> {
  return gate(
    form,
    async (actor): Promise<GuestSupportState> => ({
      ok: true,
      blocks: await guestBlocks(deps(actor)),
    }),
    OPTIONS,
  );
}

export async function liftBlockAction(
  _prev: GuestSupportState,
  form: FormData,
): Promise<GuestSupportState> {
  return gate(
    form,
    async (actor): Promise<GuestSupportState> => {
      const d = deps(actor);
      const r = await liftGuestBlock(field(form, "blockId").trim(), d, actor);
      return { ...r, blocks: await guestBlocks(d) };
    },
    OPTIONS,
  );
}
