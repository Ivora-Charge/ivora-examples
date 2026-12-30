/**
 * The demo checkout heading: "Pay Ampleaf". With no name there is nothing to pay by
 * name, so it falls back to a plain "Pay for your charging session" instead of a
 * dangling "Pay ".
 */
export function payHeading(name: string | null | undefined): string {
  const n = name?.trim();
  return n ? `Pay ${n}` : "Pay for your charging session";
}
