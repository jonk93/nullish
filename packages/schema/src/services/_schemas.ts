import * as InvoicesSchema from "./schemas/invoices";
import * as CamtSchema from "./schemas/camt";
import * as BankingSchema from "./schemas/banking";
import * as MigrationSchema from "./schemas/migration";
import * as ExportsSchema from "./schemas/exports";
import * as PayrollSchema from "./schemas/payroll";
import * as PurchasesSchema from "./schemas/purchases";
import * as JournalFilesSchema from "./schemas/journal-files";

const ServicesSchema = {
  InvoicesSchema,
  CamtSchema,
  BankingSchema,
  MigrationSchema,
  ExportsSchema,
  PayrollSchema,
  PurchasesSchema,
  JournalFilesSchema,
};

export { ServicesSchema };
