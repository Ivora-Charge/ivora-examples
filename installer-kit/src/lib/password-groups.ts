/**
 * A password in 4-character groups for reading and typing into a charger.
 * The wizard renders each group as its own element spaced by CSS, so the
 * text (and a selection) stays the raw value; Copy copies the raw value too.
 */
export function passwordGroups(password: string, size = 4): string[] {
  const groups: string[] = [];
  for (let i = 0; i < password.length; i += size)
    groups.push(password.slice(i, i + size));
  return groups;
}
