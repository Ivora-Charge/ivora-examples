import "server-only";
import { z } from "zod";
import { HOST_ROLE, ROLES } from "@/lib/roles";
import { isUsableDriverName } from "../env";

export const emailInput = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .pipe(z.email({ error: "Enter a valid email address." }));

/** 12 to 72 bytes: long enough for staff who control chargers, within bcrypt's limit. */
export const passwordInput = z
  .string()
  .min(12, { error: "Use at least 12 characters." })
  .refine((p) => Buffer.byteLength(p, "utf8") <= 72, {
    error: "Use at most 72 bytes.",
  });

export const roleInput = z.enum(ROLES, { error: "Choose a role." });

/** An invite's role: an operator role, or a host user (with a host). */
export const inviteRoleInput = z.enum([...ROLES, HOST_ROLE], {
  error: "Choose a role.",
});

export const userIdInput = z.uuid({ error: "Unknown staff member." });

export const idInput = z.uuid({ error: "Unknown record." });

/** 32 random bytes, base64url: 43 characters. */
export const inviteTokenInput = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/, { error: "This invite link is not valid." });

/** Supabase's hashed sign-in token. */
export const linkTokenInput = z.string().regex(/^[A-Za-z0-9_-]{32,256}$/, {
  error: "This sign-in link is not valid.",
});

export const RESERVED_NAME_ERROR =
  "Enter your own business name, not the kit's placeholder.";

export const operatorNameInput = z
  .string()
  .trim()
  .min(1, { error: "Enter your business name." })
  .max(80, { error: "Use at most 80 characters." })
  // Drivers see and pay this name: not the kit's template brand or placeholder.
  .refine(isUsableDriverName, { error: RESERVED_NAME_ERROR });

/** The first validation message, for the form. */
export function firstIssue(e: z.ZodError): string {
  return e.issues[0]?.message ?? "Check the form and try again.";
}
