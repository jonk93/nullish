import { describe, expect, spyOn, test } from "bun:test";
import { DateCodec } from "@usenullish/nullish-common";
import { INVOICE_LINE_VAT_TYPES, VatPaymentMethod, VatType } from "@usenullish/nullish-schema/db";
import { InvoiceFormFieldsSchema } from "../app/context/form/_invoice.form";
import { buildUseNewLineAction } from "../app/context/form/new-line.form";
import { readJournalPostingFormFields } from "../app/context/form/_journal.form";
import { LinesService } from "../app/lib/services/invoices+lines.services";
import { isInvoiceVatRateUsableOn, isVatRateUsableOn } from "../app/kit/utils/vat-rates.utils";

describe("invoice settlement", () => {
  const date = DateCodec.parse({ __date__: "2027-01-01" });
  const args = {
    date,
    periods: [{ id: "2027", startOn: date, endOn: new Date("2027-12-31") }],
    vatMethods: [{ periodId: "2027", paymentMethod: VatPaymentMethod.EFFECTIVE }],
  };

  test.each(["Europe/Zurich", "America/New_York"])(
    "uses the issue day on the first day of the VAT period in %s",
    (timezone) => {
      const previous = process.env.TZ;
      try {
        process.env.TZ = timezone;
        const input = InvoiceFormFieldsSchema.shape.issueOn.parse("2027-01-01");
        expect(DateCodec.encode(input)).toEqual({ __date__: "2027-01-01" });
        const current = { type: VatType.SALES_TAX_DUE, startOn: date, endOn: null };
        const expired = {
          ...current,
          startOn: new Date("2026-01-01"),
          endOn: new Date("2026-12-31"),
        };
        const allowedTypes = INVOICE_LINE_VAT_TYPES;
        expect(isVatRateUsableOn({ ...args, allowedTypes, rate: current })).toBeTrue();
        expect(isVatRateUsableOn({ ...args, allowedTypes, rate: expired })).toBeFalse();
        expect(
          isVatRateUsableOn({
            ...args,
            allowedTypes,
            rate: { ...current, type: VatType.NET_RATE_TAX },
          }),
        ).toBeFalse();
      } finally {
        if (previous === undefined) delete process.env.TZ;
        else process.env.TZ = previous;
      }
    },
  );

  test("only lines may use a non-consideration code", () => {
    const rate = { type: VatType.NON_CONSIDERATION, startOn: date, endOn: null };
    expect(isInvoiceVatRateUsableOn({ ...args, rate })).toBeFalse();
    expect(isVatRateUsableOn({ ...args, rate, allowedTypes: INVOICE_LINE_VAT_TYPES })).toBeTrue();
  });

  test("submits the selected credit and its account on the set-off", async () => {
    const invoiceId = crypto.randomUUID();
    const setOffPostingId = crypto.randomUUID();
    const accountId = crypto.randomUUID();
    const formData = new FormData();
    for (const [key, value] of Object.entries({
      type: "setoff",
      description: "Advance",
      quantity: "1",
      unitPrice: "10.15",
      decimals: "2",
      accountId,
      setOffPostingId,
    }))
      formData.set(key, value);
    const service = LinesService.create();
    const submit = spyOn(service, "submit").mockResolvedValue({
      status: "error",
      err: new Error("Test"),
    });
    using _create = spyOn(LinesService, "create").mockReturnValue(service);
    await buildUseNewLineAction({ invoiceId })({ prevState: { name: "init" }, formData });
    expect(submit.mock.calls[0]?.[0]).toMatchObject({
      invoiceId,
      line: { type: "setoff", quantity: 1, unitPrice: 1015n, accountId, setOffPostingId },
    });
  });

  test("assigns the client only to the journal credit", () => {
    const formData = new FormData();
    const clientId = crypto.randomUUID();
    for (const [key, value] of Object.entries({
      "debit.accountId": crypto.randomUUID(),
      "credit.accountId": crypto.randomUUID(),
      "credit.clientId": clientId,
      amount: "200",
      decimals: "2",
    }))
      formData.set(`postings[0].${key}`, value);
    const row = { formData, row: 0 };
    expect(readJournalPostingFormFields({ ...row, side: "credit" })?.clientId).toBe(clientId);
    expect(readJournalPostingFormFields({ ...row, side: "debit" })?.clientId).toBeNull();
  });
});
