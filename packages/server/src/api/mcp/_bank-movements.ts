import {
  DbCollectionMovementSummaries,
  DbCollectionMovements,
  DbMovements,
  IgnoreMovementService,
  ReconcileMovementService,
} from "@usenullish/nullish-engine/banking";
import {
  ApiSchema,
  CommonSchema,
  encodeBankMovementSummaryResponse,
  encodeBankMovementResponse,
} from "@usenullish/nullish-schema/server";
import { nonNullish } from "@usenullish/nullish-common";
import type { DbCollectionStore } from "@usenullish/nullish-engine";
import type { Records } from "@usenullish/nullish-schema/records";
import * as z from "zod";
import { toJsonSchema } from "../types/json-response";
import { DESTRUCTIVE_TOOL, READ_ONLY_TOOL, McpTools, type McpToolsInitArgs } from "./_tools";

type SelectMovements = Records["Banking"]["Movements"]["Select"];
type FilterMovements = Records["Banking"]["Movements"]["Filter"];

export class McpToolsBankMovements extends McpTools {
  private constructor(args: McpToolsInitArgs) {
    super(args);
  }

  static create(args: McpToolsInitArgs): McpToolsBankMovements {
    return new this(args);
  }

  override registerReadOnlyTools() {
    this.#registerListBankMovements();
    this.#registerGetBankMovement();
    this.#registerListBankMovementSummaries();
  }

  override registerWriteTools() {
    this.#registerReconcileBankMovement();
    this.#registerIgnoreBankMovement();
  }

  #registerListBankMovements() {
    this.registerTool({
      title: "list_bank_movements",
      annotations: READ_ONLY_TOOL,
      description:
        "Returns the movements of a bank relation, as imported from its bank statements, its wallet or its credit card. A positive amount is money that came into the account, a negative amount money that left it. With the filter documents set to without, only the movements whose booking carries no file, neither on its journal entry nor on a purchase it pays (see create_purchase and attach_journal_entry_file).",
      inputSchema: z.strictObject({
        bankRelationId: ApiSchema.BankRelations.BankRelationsResponseSchema.shape.id,
        query: CommonSchema.Query.ListQuerySchema,
        filters: ApiSchema.BankMovements.GetBankMovementsFiltersSchema.optional(),
      }),
      outputSchema: toJsonSchema(ApiSchema.BankMovements.GetBankMovementsResponseSchema),
      fn: async ({ bankRelationId, query, filters }) => {
        const store: DbCollectionStore<SelectMovements, unknown, string, FilterMovements> =
          DbCollectionMovements.create({
            ...this._args,
            foreignKeyId: bankRelationId,
          });

        const result = await store.list({ ...query, filters });

        return this.mapResult(result, ({ data: bankMovements, pagination }) => ({
          data: bankMovements.map(encodeBankMovementResponse),
          pagination,
        }));
      },
    });
  }

  #registerGetBankMovement() {
    this.registerTool({
      title: "get_bank_movement",
      annotations: READ_ONLY_TOOL,
      description: "Returns a bank movement by its ID.",
      inputSchema: z.strictObject({
        id: ApiSchema.BankMovements.BankMovementSchema.shape.id,
      }),
      outputSchema: toJsonSchema(ApiSchema.BankMovements.GetBankMovementResponseSchema),
      fn: async ({ id }) => {
        const result = await DbMovements.create(this._args).find({ pKey: id });

        return this.mapResult(result, (bankMovement) => ({
          bankMovement: nonNullish(bankMovement)
            ? encodeBankMovementResponse(bankMovement)
            : bankMovement,
        }));
      },
    });
  }

  #registerListBankMovementSummaries() {
    this.registerTool({
      title: "list_bank_movement_summaries",
      annotations: READ_ONLY_TOOL,
      description:
        "Returns the movements of a bank relation, each with the open or paid invoice suggested by its payment reference (QR or RF creditor reference, or its 20 digits), or null. A paid invoice means the payment was probably already booked by hand: do not pay it again, ignore the movement or book it on an account. Filter on the unreconciled status to get what remains to reconcile, then reconcile each movement with reconcile_bank_movement or ignore it with ignore_bank_movement.",
      inputSchema: z.strictObject({
        bankRelationId: ApiSchema.BankRelations.BankRelationsResponseSchema.shape.id,
        query: CommonSchema.Query.ListQuerySchema,
        filters: ApiSchema.BankMovementSummaries.GetBankMovementSummariesFiltersSchema.optional(),
      }),
      outputSchema: toJsonSchema(
        ApiSchema.BankMovementSummaries.GetBankMovementSummariesResponseSchema,
      ),
      fn: async ({ bankRelationId, query, filters }) => {
        const result = await DbCollectionMovementSummaries.create({
          ...this._args,
          foreignKeyId: bankRelationId,
        }).list({ ...query, filters });

        return this.mapResult(result, ({ data: bankMovementSummaries, pagination }) => ({
          data: bankMovementSummaries.map(encodeBankMovementSummaryResponse),
          pagination,
        }));
      },
    });
  }

  #registerReconcileBankMovement() {
    this.registerTool({
      title: "reconcile_bank_movement",
      annotations: DESTRUCTIVE_TOOL,
      description:
        "Reconciles an unreconciled bank movement and books it in the journal, on the date the bank booked it. With type purchases, the movement, which must be money out, pays one or several open purchases (see list_purchase_matches) and is booked against their clearing accounts: one movement can pay several purchases, and a purchase can be paid in parts with amount, in the currency of the purchase. In the same currency the purchases must take the whole movement: when the movement pays more or less, e.g. a tip, a fee or a discount, give differenceAccountId or set correct to true on one purchase with its version and no amount to correct and settle atomically. For a purchase in a different currency you must state the amount applied in the purchase currency, including for full payment. Confirm the allocation as the difference in the base currency is booked as an exchange gain or loss, or on differenceAccountId. With type invoice, the movement, which must be money in, pays the open invoice. With type payslip, the movement pays the issued payslip in full: its amount must be the amount to pay, money out, or money in for a negative amount to pay. With type account, the movement is booked between the ledger account of its bank relation and the given account, optionally with a VAT rate (see list_vat_rates) on the given account, which books the VAT postings as for a journal entry. A movement in another currency than the base currency, e.g. ZCHF, needs its exchangeRate on that date, for the types invoice and account: ask the user for it, do not assume 1. For purchases in the movement currency a shared rate defaults to that rate. If their rates differ supply the actual payment rate. It can pay an invoice in its own currency or in the base currency.",
      inputSchema: z.strictObject({
        id: ApiSchema.BankMovements.BankMovementSchema.shape.id,
        values: ApiSchema.BankMovementsReconcile.ReconcileBankMovementRequestSchema,
      }),
      outputSchema: toJsonSchema(
        ApiSchema.BankMovementsReconcile.ReconcileBankMovementResponseSchema,
      ),
      fn: async ({ id, values }) => {
        const result = await ReconcileMovementService.create({
          ...this._args,
          movementId: id,
        }).reconcile(values);

        return this.mapResult(result, (bankMovement) => ({
          bankMovement: encodeBankMovementResponse(bankMovement),
        }));
      },
    });
  }

  #registerIgnoreBankMovement() {
    this.registerTool({
      title: "ignore_bank_movement",
      annotations: DESTRUCTIVE_TOOL,
      description:
        "Ignores an unreconciled bank movement, which books nothing. It cannot be undone.",
      inputSchema: z.strictObject({
        id: ApiSchema.BankMovements.BankMovementSchema.shape.id,
      }),
      outputSchema: toJsonSchema(ApiSchema.BankMovementsIgnore.IgnoreBankMovementResponseSchema),
      fn: async ({ id }) => {
        const result = await IgnoreMovementService.create({
          ...this._args,
          movementId: id,
        }).ignore();

        return this.mapResult(result, (bankMovement) => ({
          bankMovement: encodeBankMovementResponse(bankMovement),
        }));
      },
    });
  }
}
