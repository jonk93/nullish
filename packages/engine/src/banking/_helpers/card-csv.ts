import { DateStringCodec, isNullish, nonNullish, type Option } from "@usenullish/nullish-common";
import { parse as parseCsv } from "papaparse";
import { ServicesSchema } from "@usenullish/nullish-schema/services";
import {
  CARD_IMPORT_MAX_TRANSACTIONS,
  CARD_PRESETS,
  type CardPreset,
} from "@usenullish/nullish-schema/db";
import { EngineError } from "../../errors";
import type { z } from "zod";

export class CardCsvError extends EngineError {}

const { CardTransactionSchema } = ServicesSchema.BankingSchema;
const TransactionSchema = CardTransactionSchema.extend({
  currency: CardTransactionSchema.shape.foreignCurrency,
});
export type CardCsvTransaction = z.infer<typeof TransactionSchema>;

type Field =
  | "bookedOn"
  | "valueOn"
  | "description"
  | "detail"
  | "amount"
  | "debit"
  | "credit"
  | "currency"
  | "foreignAmount"
  | "foreignCurrency"
  | "reference"
  | "fees"
  | "direction"
  | "card"
  | "state";

interface Preset {
  // The headings of each field, in the languages the issuer exports. The first one found wins.
  columns: Partial<Record<Field, string[]>>;
  // The headings which tell the file of this issuer from another one.
  signature: string[];
  // The sign of the amount column: issuers list a purchase as a positive amount, banks as a
  // negative one. Not used with a debit and a credit column.
  purchases: "positive" | "negative";
}

// The layouts below follow the exports as documented or observed in the open source importers of
// each issuer. An issuer changing its headings only needs a new alias here.
const PRESETS: Readonly<Record<CardPreset, Preset>> = {
  // UBS e-banking, credit card transactions (de/en/fr/it share the layout, de and en are mapped).
  ubs: {
    signature: ["einkaufsdatum", "purchasedate"],
    purchases: "positive",
    columns: {
      bookedOn: ["Buchung", "Booked", "Einkaufsdatum", "Purchase date"],
      valueOn: ["Einkaufsdatum", "Purchase date"],
      description: ["Buchungstext", "Booking text"],
      detail: ["Branche", "Sector"],
      debit: ["Belastung", "Debit"],
      credit: ["Gutschrift", "Credit"],
      currency: ["Währung", "Currency"],
      foreignAmount: ["Betrag", "Amount"],
      foreignCurrency: ["Originalwährung", "Original currency"],
    },
  },
  // Viseca one.
  viseca: {
    signature: ["pfmcategoryname", "merchantname", "pfmcategoryid"],
    purchases: "positive",
    columns: {
      bookedOn: ["Date", "Datum", "Buchungsdatum", "ValutaDate"],
      description: ["Merchant", "MerchantName", "Händler", "Details"],
      detail: ["PFMCategoryName", "Category"],
      amount: ["Amount", "Betrag"],
      currency: ["Currency", "Währung"],
      foreignAmount: ["OriginalAmount"],
      foreignCurrency: ["OriginalCurrency"],
      reference: ["TransactionID"],
    },
  },
  // Swisscard (Cashback Cards, American Express, Miles & More…).
  swisscard: {
    signature: ["registeredcategory", "merchantcategory"],
    purchases: "positive",
    columns: {
      bookedOn: ["Transaction date", "Transaktionsdatum"],
      description: ["Description", "Beschreibung"],
      detail: ["Merchant", "Händler", "Merchant Category"],
      amount: ["Amount", "Betrag"],
      currency: ["Currency", "Währung"],
      foreignAmount: ["Amount in foreign currency", "Betrag in Fremdwährung"],
      foreignCurrency: ["Foreign Currency", "Fremdwährung"],
    },
  },
  // Revolut Business, the transactions and the expenses export.
  revolut: {
    signature: ["datestartedutc", "transactionstartedutc"],
    purchases: "negative",
    columns: {
      bookedOn: [
        "Date completed (UTC)",
        "Transaction completed (UTC)",
        "Date started (UTC)",
        "Transaction started (UTC)",
      ],
      valueOn: ["Date started (UTC)", "Transaction started (UTC)"],
      description: ["Description", "Transaction description"],
      detail: ["Reference", "Type"],
      amount: ["Amount", "Amount (payment currency)"],
      currency: ["Payment currency", "Currency"],
      foreignAmount: ["Orig amount", "Original amount (original currency)"],
      foreignCurrency: ["Orig currency", "Original currency"],
      reference: ["ID", "Transaction ID"],
      fees: ["Fee"],
    },
  },
  // Any other file with a date, a text and an amount.
  generic: {
    signature: [],
    purchases: "negative",
    columns: {
      bookedOn: ["Date", "Datum", "Booking date", "Buchungsdatum", "Transaction date"],
      valueOn: ["Value date", "Valuta", "Valutadatum"],
      description: ["Description", "Beschreibung", "Text", "Buchungstext", "Merchant", "Händler"],
      amount: ["Amount", "Betrag"],
      debit: ["Debit", "Belastung"],
      credit: ["Credit", "Gutschrift"],
      currency: ["Currency", "Währung"],
      foreignAmount: ["Original amount", "Originalbetrag"],
      foreignCurrency: ["Original currency", "Originalwährung"],
      reference: ["Transaction ID", "ID", "Reference", "Referenz"],
    },
  },
};

const normalize = (heading: string): string =>
  heading
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]/g, "");

const NON_FINAL = new Set([
  "pending",
  "reserved",
  "cancelled",
  "canceled",
  "declined",
  "reverted",
  "vorgemerkt",
  "reserviert",
]);
const HEADER_SEARCH_ROWS = 15;
const TOO_MANY = `A card import is limited to ${CARD_IMPORT_MAX_TRANSACTIONS} transactions`;

const readRows = (content: string): string[][] => {
  const text = content.replace(/^\uFEFF/, "");
  const separator = /^sep=(.)\r?\n/i.exec(text);
  const { data, errors, meta } = parseCsv<string[]>(text.slice(separator?.[0].length ?? 0), {
    delimiter: separator?.[1],
    delimitersToGuess: [";", ",", "\t"],
    skipEmptyLines: "greedy",
    transform: (cell) => cell.trim(),
    preview: HEADER_SEARCH_ROWS + CARD_IMPORT_MAX_TRANSACTIONS + 1,
  });
  if (errors.some(({ type }) => type === "Quotes")) {
    throw new CardCsvError("The file contains an invalid quoted field");
  }
  if (meta.truncated) {
    throw new CardCsvError(TOO_MANY);
  }
  return data;
};

const parseDate = ({ value, line }: { value: string; line: number }): Date => {
  const [date = ""] = value.split(/[T ]/, 1);
  const dmy = /^(\d{1,2})[./](\d{1,2})[./](\d{4})$/.exec(date);
  const iso = isNullish(dmy)
    ? date
    : `${dmy[3]}-${dmy[2]?.padStart(2, "0")}-${dmy[1]?.padStart(2, "0")}`;
  const parsed = DateStringCodec.safeParse(iso);
  if (!parsed.success) {
    throw new CardCsvError(`Line ${line} has an invalid date`);
  }
  return parsed.data;
};

// A single dot or comma is a decimal separator. Treating 4.505 as 4505 would
// turn a precision error into a valid charge a thousand times too large.
const parseNumber = ({ value, line }: { value: string; line: number }): Option<string> => {
  if (!value) {
    return undefined;
  }
  const negative = value.startsWith("-") || value.endsWith("-") || value.startsWith("(");
  const digits =
    value.startsWith("(") && value.endsWith(")")
      ? value.slice(1, -1)
      : value.endsWith("-")
        ? value.slice(0, -1)
        : value.replace(/^[+-]/, "");

  let number: string;
  if (/^\d+(?:[.,]\d+)?$/.test(digits)) {
    number = digits.replace(",", ".");
  } else {
    const grouped = /^\d{1,3}([.,'’\s])\d{3}(?:\1\d{3})*(?:([.,])\d+)?$/.exec(digits);
    if (isNullish(grouped) || grouped[1] === grouped[2]) {
      throw new CardCsvError(`Line ${line} has no amount that can be read`);
    }
    number = digits.replaceAll(grouped[1] ?? "", "").replace(",", ".");
  }
  return /[1-9]/.test(number) ? (negative ? `-${number}` : number) : undefined;
};

const parseAmount = ({
  cell,
  split,
  purchases,
  line,
}: {
  cell: (field: Field) => string;
  split: boolean;
  purchases: Preset["purchases"];
  line: number;
}): Option<string> => {
  if (split) {
    const debit = parseNumber({ value: cell("debit"), line });
    const credit = parseNumber({ value: cell("credit"), line });
    if (nonNullish(debit) && nonNullish(credit)) {
      throw new CardCsvError(`Line ${line} has both a debit and a credit`);
    }
    return nonNullish(debit) ? `-${debit.replace(/^-/, "")}` : credit?.replace(/^-/, "");
  }
  const amount = parseNumber({ value: cell("amount"), line });
  if (isNullish(amount)) {
    return undefined;
  }
  switch (normalize(cell("direction"))) {
    case "credit":
    case "gutschrift":
      return amount.replace(/^-/, "");
    case "debit":
    case "belastung":
      return `-${amount.replace(/^-/, "")}`;
    case "":
      if (purchases === "negative") {
        return amount;
      }
      return amount.startsWith("-") ? amount.slice(1) : `-${amount}`;
    default:
      throw new CardCsvError(`Line ${line} has an unknown debit or credit indicator`);
  }
};

const detectPreset = (headings: string[]): CardPreset =>
  CARD_PRESETS.find((name) =>
    PRESETS[name].signature.some((heading) => headings.includes(heading)),
  ) ?? "generic";

export const parseCardCsv = ({
  content,
  preset: requested,
}: {
  content: string;
  preset?: CardPreset;
}): {
  preset: CardPreset;
  transactions: CardCsvTransaction[];
  skipped: number;
  cardLast4?: string;
  referenceIsId: boolean;
} => {
  const rows = readRows(content);
  for (const [headerIndex, row] of rows.slice(0, HEADER_SEARCH_ROWS).entries()) {
    const headings = row.map(normalize);
    const preset = requested ?? detectPreset(headings);
    const { columns, purchases } = PRESETS[preset];
    const aliases = {
      card: ["Card number", "Kartennummer", "Card last 4"],
      state: ["Status", "State"],
      direction: ["Debit/Credit", "Belastung/Gutschrift"],
      ...columns,
    };
    const indexes = new Map<string, number>();
    for (const [field, names] of Object.entries(aliases)) {
      const index = names.map((name) => headings.indexOf(normalize(name))).find((i) => i >= 0);
      if (nonNullish(index)) {
        indexes.set(field, index);
      }
    }
    const split = indexes.has("debit") || indexes.has("credit");
    if (
      !indexes.has("bookedOn") ||
      !indexes.has("description") ||
      (!split && !indexes.has("amount"))
    ) {
      continue;
    }

    const transactions: CardCsvTransaction[] = [];
    const reference = headings[indexes.get("reference") ?? -1];
    const referenceIsId = reference === "transactionid" || reference === "id";
    let cardLast4: Option<string>;
    let skipped = 0;
    for (const [offset, cells] of rows.slice(headerIndex + 1).entries()) {
      const line = headerIndex + offset + 2;
      const cell = (field: Field): string => cells[indexes.get(field) ?? -1] ?? "";
      const status = normalize(cell("state"));
      const pending =
        preset === "revolut" && indexes.has("state")
          ? status !== "completed"
          : NON_FINAL.has(status);
      const date = cell("bookedOn");
      if (pending || /^(total|summe|saldo)\b/i.test(date)) {
        skipped++;
        continue;
      }
      if (cells.length !== row.length) {
        throw new CardCsvError(`Line ${line} does not have the expected number of columns`);
      }
      const amount = parseAmount({ cell, split, purchases, line });
      if (isNullish(amount)) {
        skipped++;
        continue;
      }
      const last4 = cell("card").match(/\d{4}$/)?.[0];
      if (nonNullish(cardLast4) && nonNullish(last4) && cardLast4 !== last4) {
        throw new CardCsvError(`Line ${line} is for a different card`);
      }
      cardLast4 ??= last4;
      const currency = cell("currency").toUpperCase();
      const foreignCurrency = cell("foreignCurrency").toUpperCase();
      const foreignAmount = parseNumber({ value: cell("foreignAmount"), line });
      const fees = parseNumber({ value: cell("fees"), line });
      const parsed = TransactionSchema.safeParse({
        bookedOn: parseDate({ value: date, line }),
        amount,
        description: [cell("description"), cell("detail")].filter(Boolean).join(" · "),
        ...(cell("valueOn") && { valueOn: parseDate({ value: cell("valueOn"), line }) }),
        ...(currency && { currency }),
        ...(cell("reference") && { reference: cell("reference") }),
        ...(foreignAmount &&
          foreignCurrency &&
          foreignCurrency !== currency && {
            foreignAmount: foreignAmount.replace(/^-/, ""),
            foreignCurrency,
          }),
        ...(fees && { feesAmount: fees.replace(/^-/, "") }),
      });
      if (!parsed.success) {
        throw new CardCsvError(
          `Line ${line} has an invalid ${String(parsed.error.issues[0]?.path[0])}`,
        );
      }
      if (transactions.length >= CARD_IMPORT_MAX_TRANSACTIONS) {
        throw new CardCsvError(TOO_MANY);
      }
      transactions.push(parsed.data);
    }
    return { preset, transactions, skipped, cardLast4, referenceIsId };
  }

  throw new CardCsvError(
    "No header with a date, a description and an amount was found in the file. Choose the issuer of the card, or check that the file is its CSV export",
  );
};
