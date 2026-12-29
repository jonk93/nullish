import { describe, expect, test } from "bun:test";
import { CARD_IMPORT_MAX_TRANSACTIONS } from "@usenullish/nullish-schema/db";
import { parseCardCsv } from "../../../src/banking/_helpers/card-csv";

const day = (date: string): Date => new Date(`${date}T00:00:00Z`);

describe("banking/_helpers/card-csv", () => {
  test("reads the UBS export, with its separator line, debit and credit columns", () => {
    const content = [
      "sep=;",
      "Kontonummer;Kartennummer;Konto-/Karteninhaber;Einkaufsdatum;Buchungstext;Branche;Betrag;Originalwährung;Kurs;Währung;Belastung;Gutschrift;Buchung",
      "1234 5678;4000 XXXX XXXX 1234;TEST CUSTOMER;03.11.2026;Hotel Example Berlin;Hotels;120.00;EUR;0.95;CHF;114.00;;05.11.2026",
      "1234 5678;4000 XXXX XXXX 1234;TEST CUSTOMER;04.11.2026;SBB Mobile;Transport;58.40;CHF;;CHF;58.40;;05.11.2026",
      "1234 5678;4000 XXXX XXXX 1234;TEST CUSTOMER;10.11.2026;IHRE ZAHLUNG;;1'500.00;CHF;;CHF;;1'500.00;10.11.2026",
    ].join("\r\n");

    const { preset, transactions, skipped } = parseCardCsv({ content });

    expect(preset).toBe("ubs");
    expect(skipped).toBe(0);
    expect(transactions).toEqual([
      {
        bookedOn: day("2026-11-05"),
        valueOn: day("2026-11-03"),
        amount: "-114.00",
        currency: "CHF",
        description: "Hotel Example Berlin · Hotels",
        foreignAmount: "120.00",
        foreignCurrency: "EUR",
      },
      {
        bookedOn: day("2026-11-05"),
        valueOn: day("2026-11-04"),
        amount: "-58.40",
        currency: "CHF",
        description: "SBB Mobile · Transport",
      },
      {
        bookedOn: day("2026-11-10"),
        valueOn: day("2026-11-10"),
        amount: "1500.00",
        currency: "CHF",
        description: "IHRE ZAHLUNG",
      },
    ]);
  });

  test("reads the Viseca export, where a purchase is a positive amount", () => {
    const content = [
      '"TransactionID","Date","Merchant","Amount","Currency","OriginalAmount","OriginalCurrency","PFMCategoryID","PFMCategoryName"',
      '"AUTH8c919db2","2026-10-20T17:05:44","Migros, Zürich","50.55","CHF","50.55","CHF","cv_groceries","Lebensmittel"',
      '"AUTH8c919db3","2026-10-21T09:00:00","Refund Shop","-20.00","CHF","-20.00","CHF","cv_shopping","Shopping"',
    ].join("\n");

    const { preset, transactions } = parseCardCsv({ content });

    expect(preset).toBe("viseca");
    expect(transactions).toEqual([
      {
        bookedOn: day("2026-10-20"),
        amount: "-50.55",
        currency: "CHF",
        description: "Migros, Zürich · Lebensmittel",
        reference: "AUTH8c919db2",
      },
      {
        bookedOn: day("2026-10-21"),
        amount: "20.00",
        currency: "CHF",
        description: "Refund Shop · Shopping",
        reference: "AUTH8c919db3",
      },
    ]);
  });

  test("reads the Swisscard export", () => {
    const content = [
      "Transaction date,Description,Merchant,Card number,Currency,Amount,Foreign Currency,Amount in foreign currency,Debit/Credit,Status,Merchant Category,Registered Category",
      '14.09.2026,"DIGITALOCEAN.COM, NEW YORK",DigitalOcean,XXXX1234,CHF,21.35,USD,24.00,Debit,Posted,Computer Services,Software',
    ].join("\n");

    const { preset, transactions } = parseCardCsv({ content });

    expect(preset).toBe("swisscard");
    expect(transactions).toEqual([
      {
        bookedOn: day("2026-09-14"),
        amount: "-21.35",
        currency: "CHF",
        description: "DIGITALOCEAN.COM, NEW YORK · DigitalOcean",
        foreignAmount: "24.00",
        foreignCurrency: "USD",
      },
    ]);
  });

  test("reads the Revolut Business export and leaves out what is not completed", () => {
    const content = [
      "Date started (UTC),Date completed (UTC),ID,Type,State,Description,Reference,Payer,Card number,Orig currency,Orig amount,Payment currency,Amount,Fee,Balance,Account",
      "2026-08-01,2026-08-02,6f1a,CARD_PAYMENT,COMPLETED,Notion Labs,,Johannes,4000 **** 1234,USD,-20.00,CHF,-17.90,0.20,982.10,Main",
      "2026-08-03,,6f1b,CARD_PAYMENT,PENDING,Uber,,Johannes,4000 **** 1234,CHF,-31.00,CHF,-31.00,0.00,951.10,Main",
      "2026-08-04,2026-08-04,6f1c,CARD_REFUND,COMPLETED,Notion Labs,,Johannes,4000 **** 1234,CHF,5.00,CHF,5.00,0.00,987.10,Main",
    ].join("\n");

    const { preset, transactions, skipped } = parseCardCsv({ content });

    expect(preset).toBe("revolut");
    expect(skipped).toBe(1);
    expect(transactions).toEqual([
      {
        bookedOn: day("2026-08-02"),
        valueOn: day("2026-08-01"),
        amount: "-17.90",
        currency: "CHF",
        description: "Notion Labs",
        reference: "6f1a",
        foreignAmount: "20.00",
        foreignCurrency: "USD",
        feesAmount: "0.20",
      },
      {
        bookedOn: day("2026-08-04"),
        valueOn: day("2026-08-04"),
        amount: "5.00",
        currency: "CHF",
        description: "Notion Labs",
        reference: "6f1c",
      },
    ]);
  });

  test("reads any file with a date, a description and an amount", () => {
    const content = [
      "Card statement of Johannes",
      "",
      "Date\tDescription\tAmount",
      "31/12/2026\tCoffee\t-4,50",
      "Total\t\t-4,50",
    ].join("\n");

    const { preset, transactions, skipped } = parseCardCsv({ content });

    expect(preset).toBe("generic");
    expect(skipped).toBe(1);
    expect(transactions).toEqual([
      { bookedOn: day("2026-12-31"), amount: "-4.50", description: "Coffee" },
    ]);
  });

  test("reads the amounts with thousands separators and a decimal comma", () => {
    const content = ["Date;Description;Amount", "01.02.2026;A;-1.234,50", "02.02.2026;B;1 234.5"];

    const { transactions } = parseCardCsv({ content: content.join("\n"), preset: "generic" });

    expect(transactions.map(({ amount }) => amount)).toEqual(["-1234.50", "1234.5"]);
  });

  test("uses the layout which was asked for, whatever the headings look like", () => {
    const content = ["Date;Merchant;Amount", "2026-03-01;Shop;10.00"].join("\n");

    expect(parseCardCsv({ content, preset: "viseca" }).transactions[0]?.amount).toBe("-10.00");
  });

  test("keeps the sign of Revolut expenses with Transaction ID, including quoted descriptions", () => {
    const content = [
      "Transaction started (UTC),Transaction completed (UTC),Transaction ID,Transaction description,Amount (payment currency),Payment currency,State",
      '2026-08-01,2026-08-02,tx-1,"Taxi, ""Paris""",-9.99,CHF,COMPLETED',
      "2026-08-03,2026-08-04,tx-2,Pending,-10,CHF,",
    ].join("\n");

    expect(parseCardCsv({ content })).toMatchObject({
      preset: "revolut",
      transactions: [{ amount: "-9.99", description: 'Taxi, "Paris"', reference: "tx-1" }],
      skipped: 1,
    });
  });

  test("keeps the signed amount when only generic transaction and merchant headings are present", () => {
    const content = "Date;Merchant;Transaction ID;Amount\n2026-01-01;Shop;abc;-4.50";
    expect(parseCardCsv({ content })).toMatchObject({
      preset: "generic",
      transactions: [{ amount: "-4.50" }],
    });
  });

  test("distinguishes posted Swisscard refunds and pending purchases", () => {
    const content = [
      "Transaction date;Description;Amount;Debit/Credit;Status;Merchant Category",
      "01.02.2026;Coffee;4.50;Credit;Posted;Food",
      "01.02.2026;Coffee;5.00;Debit;Pending;Food",
      "01.02.2026;Coffee;;Debit;Posted;Food",
    ].join("\n");

    expect(parseCardCsv({ content })).toMatchObject({
      transactions: [{ amount: "4.50" }],
      skipped: 2,
    });
  });

  test.each([
    ["Date,Description,Amount\n2026-01-01,Shop,-4,50", "columns"],
    ['Date,Description,Amount\n2026-01-01,"Shop,-4.50', "quoted field"],
    ["Date;Description;Amount\n31.02.2026;Shop;5", "invalid date"],
    ["Date;Description;Amount\n;Shop;5", "invalid date"],
    ["Date;Description;Amount\n01.02.2026;Shop;1.2.5", "no amount"],
    ["Date;Description;Debit;Credit\n01.02.2026;Shop;10;5", "both a debit and a credit"],
    ["Date;Description;Debit;Credit\n01.02.2026;Shop;abc;0", "no amount"],
  ])("rejects malformed CSV %s", (content, reason) => {
    expect(() => parseCardCsv({ content })).toThrow(reason);
  });

  test("enforces the same transaction limit for CSV and structured imports", () => {
    const content =
      "Date;Description;Amount\n" + "01.02.2026;Shop;-5\n".repeat(CARD_IMPORT_MAX_TRANSACTIONS + 1);
    expect(() => parseCardCsv({ content })).toThrow("limited");
  });

  test("throws when a line has no amount which can be read", () => {
    const content = ["Date;Description;Amount", "01.02.2026;A;abc"].join("\n");

    expect(() => parseCardCsv({ content })).toThrow("Line 2 has no amount");
  });

  test("throws when the file has no header with a date, a description and an amount", () => {
    expect(() => parseCardCsv({ content: "foo;bar\n1;2" })).toThrow("No header");
  });
});
