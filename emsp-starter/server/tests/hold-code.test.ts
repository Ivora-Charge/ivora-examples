import { describe, expect, it } from "vitest";
import { HOLD_CODES, holdError, parseHoldError } from "@/lib/commands/pre-auth";

describe("a refused hold's code in the stored text", () => {
  it("round-trips every code and keeps the English text", () => {
    for (const code of HOLD_CODES)
      expect(parseHoldError(holdError(code, "Some words."))).toEqual({
        code,
        text: "Some words.",
      });
  });

  it("reads a text stored before the codes (or with an unknown one) as no code", () => {
    for (const old of [
      "Payments are paused on this network right now. Try again later.",
      "[nonsense] Words.",
      "",
    ])
      expect(parseHoldError(old)).toEqual({ code: null, text: old });
  });

  it("stays within the 300 characters the column takes", () => {
    expect(holdError("error", "x".repeat(400))).toHaveLength(300);
  });
});
