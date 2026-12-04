import "server-only";
import type { CommandDeps } from "@/lib/commands/manage";
import { releaseHold } from "@/lib/payments/hold";
import { commandDepsOf } from "@/lib/payments/listen";
import type { PaymentDeps } from "@/lib/payments/registry";
import { guestStore } from "./registry";
import type { GuestStore } from "./store";

export type GuestStartDeps = PaymentDeps & { guests: GuestStore };

/** The deps of the guest start from the payment deps. */
export function guestDeps(deps: PaymentDeps): GuestStartDeps {
  return { ...deps, guests: deps.guests ?? guestStore() };
}

/** The command deps a guest start uses: its release is the same payments' release. */
export function guestCommandDeps(deps: GuestStartDeps): CommandDeps {
  return {
    ...commandDepsOf(deps),
    guests: deps.guests,
    now: deps.now,
    actor: deps.actor ?? "guest",
    preAuth: {
      // A guest's hold is never placed here: it comes from the card step.
      hold: async () => ({
        ok: false,
        code: "error",
        reason: "Not a guest start.",
      }),
      release: (c, why) => releaseHold(c, why, deps),
    },
  };
}
