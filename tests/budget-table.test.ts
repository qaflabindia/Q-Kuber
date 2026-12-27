import { describe, expect, it } from "vitest";
import { addYears, monthsOf } from "../modules/planning/src/service.ts";

describe("budget version table (whole year, month by month)", () => {
  it("lists every month of a fiscal year", () => {
    expect(monthsOf("2027-04-01", "2028-03-31")).toEqual(["2027-04", "2027-05", "2027-06", "2027-07", "2027-08", "2027-09", "2027-10", "2027-11", "2027-12", "2028-01", "2028-02", "2028-03"]);
    expect(monthsOf("2026-01-01", "2026-12-31")).toHaveLength(12);
  });
  it("moves a date by whole years for the reference year", () => {
    expect(addYears("2027-04-01", -2)).toBe("2025-04-01");
    expect(addYears("2028-02-29", -1)).toBe("2027-02-28");
  });
});
