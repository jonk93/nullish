import { sql } from "drizzle-orm";
import * as pg from "drizzle-orm/pg-core";

export const ibanFormatCheck = (column: pg.AnyPgColumn) =>
  sql`${column} ~ '^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$'`;

export const walletAddressFormatCheck = (column: pg.AnyPgColumn) =>
  sql`${column} ~ '^0x[0-9a-f]{40}$'`;
