import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  AGREEMENT_MS,
  AGREEMENT_TEXTS,
  AGREEMENT_VERSION,
  agreementText,
  isAgreementVersion,
  restDeadline,
} from "@/lib/guests/agreement";

/**
 * The agreement of Charge the rest (Amendment 1, section 4). A released version is
 * never edited: the SHA-256 of its text is pinned here, so an edit fails the build. New
 * wording is a new version, with a new line below.
 */
const RELEASED: Record<string, string> = {
  "rest-1": "9fc57e95fbdf8e9958a81b8f64a9ed3290345577c7c536e64fbf0c2e3774d9ef",
};

const sha256 = (s: string) =>
  createHash("sha256").update(s, "utf8").digest("hex");

describe("the agreement texts", () => {
  it("every released version has its pinned text, and every text is released", () => {
    expect(Object.keys(AGREEMENT_TEXTS).sort()).toEqual(
      Object.keys(RELEASED).sort(),
    );
    for (const [version, text] of Object.entries(AGREEMENT_TEXTS))
      expect([version, sha256(text)]).toEqual([version, RELEASED[version]]);
  });

  it("the current version exists, and its text carries the network, the hold and the maximum", () => {
    expect(isAgreementVersion(AGREEMENT_VERSION)).toBe(true);
    expect(
      agreementText(AGREEMENT_VERSION, {
        network: "Example Charge",
        holdAmount: 2500,
        maxRest: 5000,
        currency: "EUR",
      }),
    ).toBe(
      "I agree that Example Charge saves this card and may charge it once more, without asking me again, for the part of this session's bill above €25.00: at most €50.00, within 7 days from now.",
    );
    // A version this server never had has no text: nothing is made up for it.
    expect(
      agreementText("rest-0", {
        network: "x",
        holdAmount: 1,
        maxRest: 1,
        currency: "EUR",
      }),
    ).toBeNull();
    expect(isAgreementVersion("toString")).toBe(false);
  });

  it("the deadline is the earlier of the hold's capture_before and 7 days from the agreement", () => {
    const agreed = "2026-12-01T10:00:00.000Z";
    expect(AGREEMENT_MS).toBe(7 * 86_400_000);
    expect(restDeadline(agreed, "2026-12-08T10:09:00.000Z")).toBe(
      "2026-12-08T10:00:00.000Z",
    );
    expect(restDeadline(agreed, "2026-12-06T10:09:00.000Z")).toBe(
      "2026-12-06T10:09:00.000Z",
    );
  });
});
