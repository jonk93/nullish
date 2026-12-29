import { describe, expect, spyOn, test } from "bun:test";
import { RouterContextProvider } from "react-router";
import { authCookieContext } from "../app/context/middlewares/cookie";
import { PurchasesServer } from "../app/context/server/purchases.server";
import {
  buildUseReconcileMovementWithInvoiceAction,
  buildUseReconcileMovementWithPurchaseAction,
} from "../app/context/form/reconcile-movement.form";
import { BankMovementsService } from "../app/lib/services/bank-movements.services";
import { canPayPurchase, purchaseDefaults } from "../app/lib/utils/purchase";
import {
  ATTACHMENT_MAX_SIZE,
  BankMovementStatus,
  PurchaseKind,
  PurchaseStatus,
} from "@usenullish/nullish-schema/db";
import { ApiSchema } from "@usenullish/nullish-schema/server";
import { JournalFileNotAcceptedError } from "../app/context/form/_journal-file.form";
import { commonPaymentRate } from "@usenullish/nullish-schema/services";
import { planPurchasePayment } from "../app/context/form/_purchase-payment";
import { readPurchaseFormFields, readPurchaseFormFile } from "../app/context/form/_purchase.form";
import { buildUseNewPurchaseAction } from "../app/context/form/new-purchase.form";
import { buildUsePurchaseEditAction } from "../app/context/form/purchase-edit.form";
import { PurchasesService } from "../app/lib/services/purchases.services";
import { encodeJsonBody } from "../app/lib/utils/json";

const purchaseForm = () => {
  const formData = new FormData();
  for (const [key, value] of Object.entries({
    kind: "invoice",
    supplier: "Supplier",
    issuedOn: "2026-03-29",
    dueOn: "2026-04-30",
    amount: "99.95",
    decimals: "2",
    currency: "CHF",
    exchangeRate: "1",
    expenseAccountId: crypto.randomUUID(),
  }))
    formData.set(key, value);
  return formData;
};

test("purchase list defaults to open and only drops the status when all is selected", async () => {
  const context = new RouterContextProvider();
  context.set(authCookieContext, "cookie");
  const service = PurchasesService.create();
  const list = spyOn(service, "list").mockResolvedValue({
    status: "success",
    result: { data: [] },
  });
  using _create = spyOn(PurchasesService, "create").mockReturnValue(service);
  const server = PurchasesServer.create();
  const load = (params: string) => {
    const url = new URL(`https://test.local/purchases${params}`);
    return server.listPurchases({
      context,
      pattern: "/purchases",
      url,
      request: new Request(url),
      params: { "org-id": "org" },
    });
  };
  await load("");
  expect(list.mock.calls[0]?.[0].filters?.status).toBe(PurchaseStatus.OPEN);
  await load("?status=all&search=test&offset=5&limit=5");
  expect(list.mock.calls[1]?.[0].filters).toEqual({
    status: undefined,
    search: "test",
    limit: 5,
    offset: 5,
  });
  await load("?status=settled");
  expect(list.mock.calls[2]?.[0].filters?.status).toBe(PurchaseStatus.SETTLED);
  await expect(load("?status=invalid")).rejects.toMatchObject({ init: { status: 400 } });
  await expect(load("?limit=101")).rejects.toMatchObject({ init: { status: 400 } });
  expect(list).toHaveBeenCalledTimes(3);
});

describe("purchase form", () => {
  test("a card uses the transaction day when present, while a transfer uses the booking day", () => {
    const bookedOn = new Date("2027-01-04");
    const valueOn = new Date("2026-12-31");
    const movement = {
      id: "movement",
      currency: "CHF",
      amount: -345n,
      status: BankMovementStatus.UNRECONCILED,
      bookedOn,
      valueOn,
      counterpartyName: "Merchant",
      description: null,
      walletEvent: null,
    };
    const card = { cardLast4: "1234", walletSavings: false };
    expect(purchaseDefaults(movement, card)).toMatchObject({
      supplier: "Merchant",
      issuedOn: valueOn,
      kind: PurchaseKind.PAID_EXPENSE,
      amount: 345n,
      movementId: movement.id,
    });
    expect(purchaseDefaults({ ...movement, valueOn: null }, card).issuedOn).toEqual(bookedOn);
    expect(purchaseDefaults(movement, { cardLast4: null }).issuedOn).toEqual(bookedOn);
    expect(canPayPurchase(movement, card)).toBe(true);
    expect(canPayPurchase({ ...movement, status: BankMovementStatus.RECONCILED }, card)).toBe(
      false,
    );
    expect(canPayPurchase({ ...movement, amount: 345n }, card)).toBe(false);
    expect(canPayPurchase({ ...movement, walletEvent: "Saved" }, card)).toBe(false);
    expect(canPayPurchase({ ...movement, walletEvent: "transfer" }, { walletSavings: true })).toBe(
      false,
    );
  });

  test("invalid calendar days, absent dates and unknown kinds are rejected", () => {
    const formData = purchaseForm();
    formData.set("issuedOn", "2026-02-29");
    expect(() => readPurchaseFormFields({ formData })).toThrow();
    formData.delete("issuedOn");
    expect(() => readPurchaseFormFields({ formData })).toThrow();
    formData.set("issuedOn", "2026-02-28");
    formData.set("kind", "other");
    expect(() => readPurchaseFormFields({ formData })).toThrow();
  });

  test("the document and due dates survive encoding on a daylight saving boundary", () => {
    const formData = purchaseForm();
    const body = readPurchaseFormFields({ formData });
    const schema = ApiSchema.Purchases.CreatePurchaseRequestSchema;
    const encoded = JSON.parse(encodeJsonBody({ schema, body }));
    expect(encoded.issuedOn).toEqual({ __date__: "2026-03-29" });
    expect(encoded.dueOn).toEqual({ __date__: "2026-04-30" });
    expect(schema.parse(encoded)).toEqual(body);
    formData.set("kind", "paid");
    expect(readPurchaseFormFields({ formData }).dueOn).toBeNull();
  });
  test("a missing optional file is distinct from an invalid upload", async () => {
    const formData = purchaseForm();
    expect(await readPurchaseFormFile({ formData })).toBeUndefined();
    for (const file of [
      new File(["%PDF-"], "file\u202e.pdf", { type: "application/pdf" }),
      new File([], "empty.pdf", { type: "application/pdf" }),
      new File(["other"], "other.txt", { type: "text/plain" }),
      new File([new Uint8Array(ATTACHMENT_MAX_SIZE + 1)], "large.pdf", { type: "application/pdf" }),
    ]) {
      formData.set("file", file);
      await expect(readPurchaseFormFile({ formData })).rejects.toBeInstanceOf(
        JournalFileNotAcceptedError,
      );
    }
  });
  test("the receipt, file and optional movement go in one request, returning conflicts to the form", async () => {
    const organizationId = crypto.randomUUID();
    const formData = purchaseForm();
    const movementId = crypto.randomUUID();
    formData.set("movementId", movementId);
    formData.set("file", new File(["%PDF-"], "receipt.pdf", { type: "application/pdf" }));
    const service = PurchasesService.create();
    const err = new Error("Movement already settled");
    const submit = spyOn(service, "submit").mockResolvedValue({ status: "error", err });
    using _create = spyOn(PurchasesService, "create").mockReturnValue(service);
    const action = buildUseNewPurchaseAction({ organizationId });
    expect(await action({ prevState: { name: "init" }, formData })).toEqual({ name: "error", err });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]?.[0]).toMatchObject({
      organizationId,
      purchase: {
        movementId,
        amount: 9995n,
        file: { fileName: "receipt.pdf", contentType: "application/pdf", content: "JVBERi0=" },
      },
    });
    formData.delete("movementId");
    await action({ prevState: { name: "init" }, formData });
    expect(submit.mock.calls[1]?.[0].purchase.movementId).toBeUndefined();
  });
  test("the update includes the edited revision", async () => {
    const service = PurchasesService.create();
    const update = spyOn(service, "update").mockResolvedValue({
      status: "error",
      err: new Error("Stale"),
    });
    using _create = spyOn(PurchasesService, "create").mockReturnValue(service);
    const purchaseId = crypto.randomUUID();
    const action = buildUsePurchaseEditAction({ purchaseId, version: 5 });
    await action({ prevState: { name: "init" }, formData: purchaseForm() });
    expect(update.mock.calls[0]?.[0]).toMatchObject({ purchaseId, values: { version: 5 } });
  });
});

describe("purchase payment preview and submission", () => {
  const euro = {
    purchase: { id: "eur", currency: "EUR", version: 2, amount: 100000n, exchangeRate: 0.95 },
    remaining: 100000n,
  };
  const franc = {
    purchase: { id: "chf", currency: "CHF", version: 3, amount: 10000n, exchangeRate: 1 },
    remaining: 10000n,
  };
  const payment = {
    movement: { amount: -9500n, currency: "CHF" },
    baseCurrency: "CHF",
    exchangeRate: 1,
    decimalsOf: (code?: string | null) => (code === "ZCHF" ? 18 : 2),
    items: [euro],
    amounts: {},
    choice: "account" as const,
  };

  test("invoice and purchase reconciliation keep the exchange rate and originating stream", async () => {
    const service = BankMovementsService.create();
    const reconcile = spyOn(service, "reconcile").mockResolvedValue({
      status: "error",
      err: new Error("Conflict"),
    });
    using _create = spyOn(BankMovementsService, "create").mockReturnValue(service);
    const bankMovementId = crypto.randomUUID();
    const invoiceId = crypto.randomUUID();
    const streamId = crypto.randomUUID();
    const formData = new FormData();
    formData.set("exchangeRate", "0.95");
    const args = { prevState: { name: "init" as const }, formData, context: { streamId } };
    await buildUseReconcileMovementWithInvoiceAction({ bankMovementId, invoiceId })(args);
    expect(reconcile.mock.calls[0]?.[0]).toEqual({
      bankMovementId,
      streamId,
      reconciliation: { type: "invoice", invoiceId, exchangeRate: 0.95 },
    });
    await buildUseReconcileMovementWithPurchaseAction({
      bankMovementId,
      payment: planPurchasePayment({ ...payment, amounts: { eur: "100" } }),
    })(args);
    expect(reconcile.mock.calls[1]?.[0]).toMatchObject({
      bankMovementId,
      streamId,
      reconciliation: { type: "purchases", exchangeRate: 1 },
    });
  });

  test("a foreign document requires an explicit positive amount in its own currency", () => {
    for (const amount of ["", "0", "1.001", "-2", "1e4", "1000.01"]) {
      expect(planPurchasePayment({ ...payment, amounts: { eur: amount } })).toBeUndefined();
    }
    expect(planPurchasePayment({ ...payment, amounts: { eur: "100" } })).toMatchObject({
      purchases: [{ purchaseId: "eur", version: 2, amount: 10000n }],
      outstanding: [90000n],
      fx: 0n,
      difference: 0n,
    });
    expect(planPurchasePayment({ ...payment, amounts: { eur: "1000" } })?.fx).toBe(-85500n);
  });

  test("a partial payment, a difference account, and a correction have distinct requests", () => {
    const input = { ...payment, items: [franc] };
    expect(planPurchasePayment({ ...input, choice: "part" })).toMatchObject({
      purchases: [{ purchaseId: "chf", version: 3, amount: 9500n }],
      outstanding: [500n],
      fx: 0n,
      difference: 0n,
    });
    expect(planPurchasePayment(input)).toMatchObject({
      purchases: [{ purchaseId: "chf", version: 3, amount: 10000n }],
      outstanding: [0n],
      fx: 0n,
      difference: -500n,
    });
    expect(planPurchasePayment({ ...input, choice: "correct" })?.purchases).toEqual([
      { purchaseId: "chf", version: 3, correct: true },
    ]);
  });

  test("a batch accounts for every document and keeps foreign exchange separate from the difference account", () => {
    const batch = { ...payment, items: [euro, franc] };
    expect(planPurchasePayment({ ...batch, amounts: { chf: "47.50" } })).toBeUndefined();
    expect(planPurchasePayment({ ...batch, amounts: { eur: "50", chf: "47.49" } })).toMatchObject({
      purchases: [
        { purchaseId: "eur", version: 2, amount: 5000n },
        { purchaseId: "chf", version: 3, amount: 4749n },
      ],
      outstanding: [95000n, 5251n],
      fx: 1n,
      difference: 0n,
    });
    expect(commonPaymentRate({ items: batch.items, currency: "CHF" })).toBeUndefined();
    expect(commonPaymentRate({ items: [euro], currency: "EUR" })).toBe(0.95);
  });

  test("an overpayment cannot be submitted without a difference account or an explicit correction", async () => {
    const service = BankMovementsService.create();
    const reconcile = spyOn(service, "reconcile").mockResolvedValue({
      status: "error",
      err: new Error("Conflict"),
    });
    using _create = spyOn(BankMovementsService, "create").mockReturnValue(service);
    const bankMovementId = crypto.randomUUID();
    const formData = new FormData();
    const pay = (choice: "correct" | "account") =>
      buildUseReconcileMovementWithPurchaseAction({
        bankMovementId,
        payment: planPurchasePayment({
          ...payment,
          items: [franc],
          movement: { ...payment.movement, amount: -10100n },
          choice,
        }),
      })({ prevState: { name: "init" }, formData });
    expect((await pay("account")).name).toBe("error");
    expect(reconcile).not.toHaveBeenCalled();
    const differenceAccountId = crypto.randomUUID();
    formData.set("differenceAccountId", differenceAccountId);
    await pay("account");
    expect(reconcile.mock.calls[0]?.[0].reconciliation).toMatchObject({
      differenceAccountId,
      purchases: [{ purchaseId: "chf", version: 3, amount: 10000n }],
    });
    await pay("correct");
    expect(reconcile.mock.calls[1]?.[0].reconciliation).toEqual({
      type: "purchases",
      exchangeRate: 1,
      purchases: [{ purchaseId: "chf", version: 3, correct: true }],
      differenceAccountId: undefined,
    });
  });

  test("the final payment accounts for previous rounding", () => {
    const item = {
      ...euro,
      purchase: { ...euro.purchase, amount: 2n, exchangeRate: 0.5 },
      remaining: 1n,
    };
    const plan = planPurchasePayment({
      ...payment,
      movement: { ...payment.movement, amount: -1n },
      items: [item],
      amounts: { eur: "0.01" },
    });
    expect(plan?.fx).toBe(1n);
  });

  test("high precision allocations survive the preview without a floating point conversion", () => {
    const token = {
      purchase: { ...franc.purchase, id: "token", currency: "ZCHF", amount: 100n * 10n ** 18n },
      remaining: 100n * 10n ** 18n,
    };
    const plan = planPurchasePayment({
      ...payment,
      items: [token],
      amounts: { token: "95.000000000000000001" },
    });
    expect(plan?.purchases[0]?.amount).toBe(95n * 10n ** 18n + 1n);
    expect(plan?.fx).toBe(0n);
  });
});
