// The issuers whose CSV export of the card transactions is recognized. "generic" reads any file
// with a date, a description and an amount.
export const CARD_PRESETS = ["ubs", "viseca", "swisscard", "revolut", "generic"] as const;

export type CardPreset = (typeof CARD_PRESETS)[number];

// The transactions of one import, e.g. a year of a busy card.
export const CARD_IMPORT_MAX_TRANSACTIONS = 5000;

// The size of the CSV file, as text.
export const CARD_IMPORT_MAX_CSV_LENGTH = 2 * 1024 * 1024;
