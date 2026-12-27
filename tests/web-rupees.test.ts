/** FIN-MDM-04 web: limits and delegations typed in rupees reach the core as exact whole paise. */
import { describe, expect, it } from "vitest";
import { rupeesToPaise } from "../apps/web/src/lib/rupees.ts";

describe("FIN-MDM-04 rupees to paise", () => {
  it("reads Indian grouping, a rupee sign and up to two decimals exactly", () => {
    expect(rupeesToPaise("2,00,000")).toBe("20000000");
    expect(rupeesToPaise("₹ 25,000.5")).toBe("2500050");
    expect(rupeesToPaise("0.07")).toBe("7");
    expect(rupeesToPaise("9999999999999999.99")).toBe("999999999999999999");
  });
  it("refuses anything that is not an amount of rupees", () => {
    for (const bad of ["", "-100", "1.234", "1e5", "abc", "12,34.5.6", "1/2"]) expect(rupeesToPaise(bad)).toBeNull();
  });
});
