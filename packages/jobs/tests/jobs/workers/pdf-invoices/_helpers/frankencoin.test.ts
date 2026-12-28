import { describe, expect, test } from "bun:test";
import { buildFrankencoinPayment } from "../../../../../src/jobs/workers/pdf-invoices/_helpers/frankencoin";

const invoice = { currency: "CHF", paymentReference: "00291736501928374615" };
const wallet = {
  currency: "ZCHF",
  walletSavings: false,
  walletAddress: "0x963ec454423cd543db08bc38fc7b3036b425b301",
  walletChainId: 10 as const,
};

const build = (args: Partial<Parameters<typeof buildFrankencoinPayment>[0]> = {}) =>
  buildFrankencoinPayment({ invoice, wallet, remaining: 125050n, ...args });

describe("buildFrankencoinPayment", () => {
  test("links to the Frankencoin app with the recipient, chain, amount and reference", () => {
    const payment = build();

    expect(payment?.url).toBe(
      "https://app.frankencoin.com/transfer?recipient=0x963ec454423cd543db08bc38fc7b3036b425b301&chain=optimism&amount=1250500000000000000000&reference=00291736501928374615",
    );
    expect(payment).toMatchObject({
      amount: 1250500000000000000000n,
      address: wallet.walletAddress,
      chain: "Optimism",
      reference: "00291736501928374615",
    });
  });

  test("encodes the link as a QR code", () => {
    const qr = build()?.qr;

    expect(qr).toStartWith("<svg");
    expect(qr).toContain("<path");
  });

  test("comes with the coin, sized by its container", () => {
    const icon = build()?.icon;

    expect(icon).toStartWith('<svg width="100%" height="100%" viewBox="0 0 128 128"');
  });

  test("keeps the amount of an invoice in ZCHF", () => {
    expect(build({ invoice: { ...invoice, currency: "ZCHF" }, remaining: 7n })?.amount).toBe(7n);
  });

  test.each([
    ["an invoice in another currency", { invoice: { ...invoice, currency: "EUR" } }],
    ["an invoice without reference", { invoice: { ...invoice, paymentReference: null } }],
    ["a bank account", { wallet: { ...wallet, walletAddress: null, walletChainId: null } }],
    ["a savings wallet", { wallet: { ...wallet, walletSavings: true } }],
    ["an account in another currency", { wallet: { ...wallet, currency: "EUR" } }],
    ["the zero address", { wallet: { ...wallet, walletAddress: `0x${"0".repeat(40)}` } }],
    ["an invoice with nothing due", { remaining: 0n }],
    ["an overpaid invoice", { remaining: -1n }],
  ])("returns nothing for %s", (_, args) => {
    expect(build(args)).toBeNull();
  });
});
