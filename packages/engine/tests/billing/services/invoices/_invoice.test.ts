import { describe, expect, test } from "bun:test";
import { SystemAccountPurpose, VatRemunerationMethod } from "@usenullish/nullish-schema/db";
import {
  InvoiceService,
  type InvoiceServiceArgs,
} from "../../../../src/billing/services/invoices/_invoice";

type Account = { accountId: string };
type Posting = { accountId: string; debit: bigint; credit: bigint; vatRateId?: string | null };

class TestInvoiceService extends InvoiceService {
  constructor(args: InvoiceServiceArgs) {
    super(args);
  }

  assertInvoiceStatus(args: { invoice: { id: string; status: string }; status: string }): void {
    return this._assertInvoiceStatus(args as never);
  }

  assertAndMapVatSystemAccounts(args: {
    systemAccounts: Partial<Record<string, Account | undefined>>;
    methods: { remunerationMethod: string } | undefined;
    invoice: { id: string; vatRateId: string | null };
    postings: { invoice: Posting[] };
    organizationId: string;
  }): unknown {
    return this._assertAndMapVatSystemAccounts(args as never);
  }

  shareVatRateId(args: {
    invoice: { vatRateId: string | null };
    vatRateId: string | null;
  }): unknown {
    return this._shareVatRateId(args as never);
  }

  assertAndMapInvoiceData(args: {
    invoiceAccounts: { receivable: Account };
    invoice: { id: string; vatRateId: string | null };
    postings: { invoice: Posting[]; payments: Posting[] };
    vatAccounts:
      | { type: "no-vat" | "vat-agreed" }
      | { type: "vat-received"; accounts: { remunerationReceived: Account; taxDue: Account } };
  }): unknown {
    return this._assertAndMapInvoiceData(args as never);
  }
}

const service = new TestInvoiceService({
  db: {} as unknown as InvoiceServiceArgs["db"],
  userId: "test-user" as InvoiceServiceArgs["userId"],
  invoiceId: "test-invoice" as InvoiceServiceArgs["invoiceId"],
});

describe("InvoiceService", () => {
  describe("_assertInvoiceStatus", () => {
    test("does not throw when the status matches", () => {
      expect(() =>
        service.assertInvoiceStatus({ invoice: { id: "inv-1", status: "draft" }, status: "draft" }),
      ).not.toThrow();
    });

    test("throws when the status differs", () => {
      expect(() =>
        service.assertInvoiceStatus({ invoice: { id: "inv-1", status: "open" }, status: "draft" }),
      ).toThrow();
    });
  });

  describe("_assertAndMapVatSystemAccounts", () => {
    const methods = (remunerationMethod: VatRemunerationMethod) => ({ remunerationMethod });
    const accounts = {
      [SystemAccountPurpose.VAT_REMUNERATION_RECEIVED]: { accountId: "rr" },
      [SystemAccountPurpose.VAT_TAX_DUE]: { accountId: "td" },
    };

    test("returns no-vat when neither the invoice nor its postings carry a vat rate", () => {
      const result = service.assertAndMapVatSystemAccounts({
        systemAccounts: {},
        methods: methods(VatRemunerationMethod.RECEIVED),
        invoice: { id: "inv-1", vatRateId: null },
        postings: { invoice: [{ accountId: "ar", debit: 1000n, credit: 0n }] },
        organizationId: "org-1",
      });

      expect(result).toEqual({ type: "no-vat" });
    });

    test("throws when there are no VAT methods but the invoice carries a vat rate", () => {
      expect(() =>
        service.assertAndMapVatSystemAccounts({
          systemAccounts: {},
          methods: undefined,
          invoice: { id: "inv-1", vatRateId: "rate-1" },
          postings: { invoice: [] },
          organizationId: "org-1",
        }),
      ).toThrow();
    });

    test("returns vat-agreed on the agreed remuneration method, without VAT accounts", () => {
      const result = service.assertAndMapVatSystemAccounts({
        systemAccounts: {},
        methods: methods(VatRemunerationMethod.AGREED),
        invoice: { id: "inv-1", vatRateId: "rate-1" },
        postings: { invoice: [] },
        organizationId: "org-1",
      });

      expect(result).toEqual({ type: "vat-agreed" });
    });

    test.each([SystemAccountPurpose.VAT_REMUNERATION_RECEIVED, SystemAccountPurpose.VAT_TAX_DUE])(
      "throws on the received method when the %s account is missing",
      (purpose) => {
        expect(() =>
          service.assertAndMapVatSystemAccounts({
            systemAccounts: { ...accounts, [purpose]: undefined },
            methods: methods(VatRemunerationMethod.RECEIVED),
            invoice: { id: "inv-1", vatRateId: "rate-1" },
            postings: { invoice: [] },
            organizationId: "org-1",
          }),
        ).toThrow();
      },
    );

    test("maps both accounts on the received method", () => {
      const result = service.assertAndMapVatSystemAccounts({
        systemAccounts: accounts,
        methods: methods(VatRemunerationMethod.RECEIVED),
        invoice: { id: "inv-1", vatRateId: "rate-1" },
        postings: { invoice: [] },
        organizationId: "org-1",
      });

      expect(result).toEqual({
        type: "vat-received",
        accounts: { remunerationReceived: { accountId: "rr" }, taxDue: { accountId: "td" } },
      });
    });

    test("maps the accounts of an invoice without a rate whose lines have one", () => {
      const result = service.assertAndMapVatSystemAccounts({
        systemAccounts: accounts,
        methods: methods(VatRemunerationMethod.RECEIVED),
        invoice: { id: "inv-1", vatRateId: null },
        postings: {
          invoice: [{ accountId: "ar", debit: 1081n, credit: 0n, vatRateId: "rate-1" }],
        },
        organizationId: "org-1",
      });

      expect(result).toMatchObject({ type: "vat-received" });
    });
  });

  describe("_shareVatRateId", () => {
    test("leaves the postings of the share at the rate of the invoice without a rate", () => {
      expect(
        service.shareVatRateId({ invoice: { vatRateId: "rate-1" }, vatRateId: "rate-1" }),
      ).toBeNull();
      expect(service.shareVatRateId({ invoice: { vatRateId: null }, vatRateId: null })).toBeNull();
    });

    test("gives the postings of another share its rate", () => {
      expect(
        service.shareVatRateId({ invoice: { vatRateId: "rate-1" }, vatRateId: "rate-2" }),
      ).toBe("rate-2");
      expect(service.shareVatRateId({ invoice: { vatRateId: null }, vatRateId: "rate-2" })).toBe(
        "rate-2",
      );
    });
  });

  describe("_assertAndMapInvoiceData", () => {
    const invoice = { id: "inv-1", vatRateId: "rate-1" };
    const noVat = { due: 0n, alreadyReceivedAmount: 0n };

    test("computes the invoice total and already-paid amount from the receivable postings", () => {
      const result = service.assertAndMapInvoiceData({
        invoiceAccounts: { receivable: { accountId: "ar" } },
        invoice,
        postings: {
          invoice: [
            { accountId: "ar", debit: 1000n, credit: 0n },
            { accountId: "revenue", debit: 0n, credit: 1000n },
          ],
          payments: [
            { accountId: "ar", debit: 0n, credit: 400n },
            { accountId: "bank", debit: 400n, credit: 0n },
            { accountId: "ar", debit: 0n, credit: 100n },
          ],
        },
        vatAccounts: { type: "vat-agreed" },
      });

      expect(result).toEqual({
        invoiceTotal: 1000n,
        alreadyReceivedPaymentsTotal: 500n,
        shares: [
          {
            vatRateId: "rate-1",
            total: 1000n,
            setOff: 0n,
            alreadyReceivedPaymentsTotal: 500n,
            vat: noVat,
          },
        ],
        vat: null,
      });
    });

    test.each(["no-vat", "vat-agreed"] as const)("returns no VAT for %s", (type) => {
      const result = service.assertAndMapInvoiceData({
        invoiceAccounts: { receivable: { accountId: "ar" } },
        invoice,
        postings: {
          invoice: [{ accountId: "ar", debit: 1000n, credit: 0n }],
          payments: [],
        },
        vatAccounts: { type },
      });

      expect(result).toMatchObject({
        invoiceTotal: 1000n,
        alreadyReceivedPaymentsTotal: 0n,
        vat: null,
      });
    });

    test("throws when the receivable posting is missing", () => {
      expect(() =>
        service.assertAndMapInvoiceData({
          invoiceAccounts: { receivable: { accountId: "ar" } },
          invoice,
          postings: {
            invoice: [{ accountId: "revenue", debit: 0n, credit: 1000n }],
            payments: [],
          },
          vatAccounts: { type: "vat-agreed" },
        }),
      ).toThrow();
    });

    const accounts = {
      remunerationReceived: { accountId: "rr" },
      taxDue: { accountId: "td" },
    };

    test("computes vat due and already-received amounts for vat-received", () => {
      const result = service.assertAndMapInvoiceData({
        invoiceAccounts: { receivable: { accountId: "ar" } },
        invoice,
        postings: {
          invoice: [
            { accountId: "ar", debit: 1080n, credit: 0n },
            { accountId: "revenue", debit: 0n, credit: 1000n },
            { accountId: "rr", debit: 0n, credit: 80n },
          ],
          payments: [
            { accountId: "ar", debit: 0n, credit: 540n },
            { accountId: "td", debit: 0n, credit: 40n, vatRateId: "rate-1" },
          ],
        },
        vatAccounts: { type: "vat-received", accounts },
      });

      expect(result).toEqual({
        invoiceTotal: 1080n,
        alreadyReceivedPaymentsTotal: 540n,
        shares: [
          {
            vatRateId: "rate-1",
            total: 1080n,
            setOff: 0n,
            alreadyReceivedPaymentsTotal: 540n,
            vat: { due: 80n, alreadyReceivedAmount: 40n },
          },
        ],
        vat: { accounts },
      });
    });

    test("reads one share per VAT rate, what the set-offs settled deducted", () => {
      const result = service.assertAndMapInvoiceData({
        invoiceAccounts: { receivable: { accountId: "ar" } },
        invoice,
        postings: {
          invoice: [
            { accountId: "ar", debit: 1081n, credit: 0n },
            { accountId: "ar", debit: 513n, credit: 0n, vatRateId: "rate-2" },
            { accountId: "ar", debit: 0n, credit: 200n },
            { accountId: "ar", debit: 0n, credit: 95n, vatRateId: "rate-2" },
            { accountId: "rr", debit: 0n, credit: 66n },
            { accountId: "rr", debit: 0n, credit: 11n, vatRateId: "rate-2" },
            { accountId: "liability", debit: 295n, credit: 0n },
          ],
          payments: [
            { accountId: "ar", debit: 0n, credit: 100n },
            { accountId: "ar", debit: 0n, credit: 50n, vatRateId: "rate-2" },
            { accountId: "td", debit: 0n, credit: 7n, vatRateId: "rate-1" },
            { accountId: "td", debit: 0n, credit: 1n, vatRateId: "rate-2" },
          ],
        },
        vatAccounts: { type: "vat-received", accounts },
      });

      expect(result).toEqual({
        invoiceTotal: 1299n,
        alreadyReceivedPaymentsTotal: 150n,
        shares: [
          {
            vatRateId: "rate-1",
            total: 881n,
            setOff: 200n,
            alreadyReceivedPaymentsTotal: 100n,
            vat: { due: 66n, alreadyReceivedAmount: 7n },
          },
          {
            vatRateId: "rate-2",
            total: 418n,
            setOff: 95n,
            alreadyReceivedPaymentsTotal: 50n,
            vat: { due: 11n, alreadyReceivedAmount: 1n },
          },
        ],
        vat: { accounts },
      });
    });
  });
});
