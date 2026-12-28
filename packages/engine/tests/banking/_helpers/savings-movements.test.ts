import { afterEach, describe, expect, test } from "bun:test";
import {
  savingsDedupeHash,
  toSavingsMovements,
} from "../../../src/banking/_helpers/savings-movements";
import type { FrankencoinSavingsActivity } from "../../../src/banking/_helpers/frankencoin";

const walletAddress = "0x963ec454423cd543db08bc38fc7b3036b425b301";
const moduleAddress = "0x27d9ad987bde08a0d083ef7e0e4043c857a17b38";
const txHash = `0x${"b".repeat(64)}`;
const word = (value: bigint) => value.toString(16).padStart(64, "0");
const interest = {
  address: moduleAddress,
  topics: [
    "0x9bbd517758fbae61197f1c1c04c8614064e89512dbaf4350dcdf76fcaa5e2161",
    `0x${word(BigInt(walletAddress))}`,
  ],
  data: `0x${word(10n)}${word(2n)}`,
};
const activities: FrankencoinSavingsActivity[] = [
  {
    kind: "Saved",
    module: moduleAddress,
    count: 1n,
    created: 10n,
    amount: 100n,
    balance: 100n,
    txHash: `0x${"a".repeat(64)}`,
  },
  {
    kind: "InterestCollected",
    module: moduleAddress,
    count: 2n,
    created: 20n,
    amount: 10n,
    balance: 110n,
    txHash,
  },
  {
    kind: "Withdrawn",
    module: moduleAddress,
    count: 3n,
    created: 20n,
    amount: 108n,
    balance: 2n,
    txHash,
  },
];

describe("referral interest", () => {
  const key = "NULLISH_FRANKENCOIN_RPC_URL_1";
  const original = process.env[key];
  let server: ReturnType<typeof Bun.serve> | undefined;

  const receipt = (logs: readonly unknown[]) => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ result: { transactionHash: txHash, status: "0x1", logs } }),
    });
    process.env[key] = server.url.toString();
  };

  const read = () => toSavingsMovements({ chainId: 1, walletAddress, activities, from: 0 });

  afterEach(() => {
    server?.stop(true);
    server = undefined;
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  });

  test("subtracts the fee once and leaves zero after a full withdrawal", async () => {
    receipt([{ ...interest, address: walletAddress }, interest]);
    expect((await read()).map(({ amount, balance }) => [amount, balance])).toEqual([
      [100n, 100n],
      [8n, 108n],
      [-108n, 0n],
    ]);
  });

  test("accepts collections of the same amount and fee in one transaction", async () => {
    receipt([interest, interest]);
    expect((await read()).map(({ amount }) => amount)).toEqual([100n, 8n, -108n]);
  });

  test("does not read the fees again of what was imported or precedes the last sync", async () => {
    delete process.env[key];
    const [, collected] = activities;
    if (collected === undefined) throw new Error("Missing fixture");

    const movements = await toSavingsMovements({
      chainId: 1,
      walletAddress,
      activities,
      from: 20,
      resume: {
        balance: 108n,
        imported: new Map([[savingsDedupeHash({ chainId: 1, ...collected }), 8n]]),
      },
    });

    expect(movements.map(({ amount, balance }) => [amount, balance])).toEqual([
      [8n, 108n],
      [-108n, 0n],
    ]);
  });

  test("does not assume zero fees without an RPC endpoint", async () => {
    delete process.env[key];
    await expect(read()).rejects.toThrow(key);
  });

  test.each([
    { name: "missing event", logs: [] },
    {
      name: "collections of the same amount with different fees",
      logs: [interest, { ...interest, data: `0x${word(10n)}${word(3n)}` }],
    },
    { name: "different account", logs: [{ ...interest, topics: [interest.topics[0], txHash] }] },
    { name: "different gross amount", logs: [{ ...interest, data: `0x${word(9n)}${word(2n)}` }] },
    { name: "excess fee", logs: [{ ...interest, data: `0x${word(10n)}${word(11n)}` }] },
  ])("refuses $name", async ({ logs }) => {
    receipt(logs);
    await expect(read()).rejects.toThrow("verify");
  });
});
