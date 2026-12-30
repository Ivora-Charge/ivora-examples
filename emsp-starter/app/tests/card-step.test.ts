import { describe, expect, it } from "vitest";
import { cardStep, returnPath, withReturnedCard } from "../src/lib/card-step";

describe("what a driver's cards allow before a start", () => {
  const paying = { isDefault: true };
  const spare = { isDefault: false };

  it("starts when a card pays for charging", () => {
    expect(cardStep([spare, paying])).toBe("ready");
  });

  it("adds a card when there is none", () => {
    expect(cardStep([])).toBe("add");
  });

  it("chooses among saved cards when none pays", () => {
    expect(cardStep([spare, spare])).toBe("choose");
  });
});

describe("where Stripe's page comes back to", () => {
  it("is this page, with its own query and without an earlier return's", () => {
    expect(returnPath({ pathname: "/wallet", search: "" })).toBe("/wallet");
    expect(
      returnPath({
        pathname: "/wallet",
        search: "?card=added&checkout=cs_test_1",
      }),
    ).toBe("/wallet");
    expect(
      returnPath({
        pathname: "/charge/abc_-1",
        search: "?evse=E1&card=cancelled&base=2&ids=ZZ*MCK*E1%2CZZ*MCK*E2",
      }),
    ).toBe("/charge/abc_-1?evse=E1&base=2&ids=ZZ*MCK*E1%2CZZ*MCK*E2");
  });
});

describe("the cards after a return from Stripe's page", () => {
  const card = (id: string, isDefault = false) => ({
    id,
    brand: "visa",
    last4: "4242",
    expMonth: 12,
    expYear: 2099,
    isDefault,
  });

  it("lists the saved card and the card that pays, over a list read before", () => {
    const saved = card("pm_new", true);
    const result = {
      state: "saved" as const,
      card: saved,
      defaultPaymentMethodId: "pm_new",
    };
    expect(withReturnedCard([], result)).toEqual([saved]);
    expect(withReturnedCard([card("pm_new")], result)).toEqual([saved]);
    expect(withReturnedCard([card("pm_old", true)], null)).toEqual([
      card("pm_old", true),
    ]);
    // The driver had a card that pays: it still does.
    expect(
      withReturnedCard([card("pm_old", true)], {
        ...result,
        card: card("pm_new"),
        defaultPaymentMethodId: "pm_old",
      }),
    ).toEqual([card("pm_old", true), card("pm_new")]);
  });
});
