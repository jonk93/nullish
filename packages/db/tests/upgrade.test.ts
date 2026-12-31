import { describe, expect, test } from "bun:test";
import { planUpgrade, upgradeDatabase } from "../src/upgrade";

const first = { name: "20261229110856_upstream", hash: "a" };
const second = { name: "20261229154600_fork", hash: "b" };
const third = { name: "20261231173026_invoice", hash: "c" };
const files = [first, second, third];

describe("database upgrade", () => {
  test("includes pending migrations on both sides of the last applied timestamp", () => {
    expect(planUpgrade({ files, history: [second] })).toEqual({
      applied: 1,
      pending: [first.name, third.name],
    });
  });

  test("accepts a completed history in fork application order", () => {
    expect(planUpgrade({ files, history: [second, first, third] })).toEqual({
      applied: 3,
      pending: [],
    });
  });

  test("rejects changed SQL, missing files, duplicate names and incomplete history", () => {
    for (const history of [
      [{ ...first, hash: "changed" }],
      [{ ...second, name: "unknown" }],
      [second, second],
      [{ ...first, name: null }],
      [],
    ]) {
      expect(() => planUpgrade({ files, history })).toThrow();
    }
  });

  test("verifies a freshly migrated database without applying anything", async () => {
    const plan = await upgradeDatabase({ apply: false });
    expect(plan.applied).toBeGreaterThan(0);
    expect(plan.pending).toEqual([]);
  });
});
