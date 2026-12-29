import type { DbStoreInitArgs } from "@usenullish/nullish-engine";
import { PurchasesService } from "@usenullish/nullish-engine/billing";
import { encodeWithCodecs } from "@usenullish/nullish-common";
import { ATTACHMENT_CONTENT_TYPES } from "@usenullish/nullish-schema/db";
import { ApiSchema } from "@usenullish/nullish-schema/server";
import type { Storage } from "@usenullish/nullish-storage";
import * as z from "zod";
import { toJsonSchema } from "../types/json-response";
import {
  DESTRUCTIVE_TOOL,
  READ_ONLY_TOOL,
  UPDATE_TOOL,
  WRITE_TOOL,
  McpTools,
  type McpToolsInitArgs,
} from "./_tools";

type PurchasesArgs = DbStoreInitArgs & { storage: Storage };

const Api = ApiSchema.Purchases;

const organizationId = ApiSchema.Organizations.OrganizationSchema.shape.id;
const purchaseId = Api.PurchaseSchema.shape.id;
const movementId = ApiSchema.BankMovements.BankMovementSchema.shape.id;

const MODEL =
  "A purchase is what the organization owes for something it bought: the invoice of a supplier, or an expense already paid (paid: true), e.g. a restaurant bill paid by card. Entering it books the expense once, on the date of the document, against a clearing account. It stays open until the bank, wallet or card movements which pay it settle it (reconcile_bank_movement with type purchases), which books nothing on the expense again.";

const REASONS =
  "with the reasons: reference (the payment reference of the purchase is in the movement), amount (what remains due is what the movement paid; between two currencies, about the same at the exchange rate of the purchase), date and supplier. certain requires a unique exact amount in both directions, supporting reference or date and no conflicting reference. Always confirm before booking";

export class McpToolsPurchases extends McpTools<PurchasesArgs> {
  private constructor(args: McpToolsInitArgs<PurchasesArgs>) {
    super(args);
  }

  static create(args: McpToolsInitArgs<PurchasesArgs>): McpToolsPurchases {
    return new this(args);
  }

  override registerReadOnlyTools() {
    this.#registerListPurchases();
    this.#registerGetPurchase();
    this.#registerListPurchaseMatches();
    this.#registerListMovementMatches();
  }

  override registerWriteTools() {
    this.#registerCreatePurchase();
    this.#registerUpdatePurchase();
    this.#registerVoidPurchase();
  }

  #service(id: z.infer<typeof organizationId>): PurchasesService {
    return PurchasesService.create({ ...this._args, organizationId: id });
  }

  #summary = (value: z.output<typeof Api.PurchaseSummarySchema>) =>
    encodeWithCodecs({ schema: Api.PurchaseSummarySchema, value });

  #registerListPurchases() {
    this.registerTool({
      title: "list_purchases",
      annotations: READ_ONLY_TOOL,
      description: `${MODEL} Returns up to 50 purchases by default. Use limit (1–100), offset and search in filters to page through supplier, description or reference matches. Includes what remains due, their files and the movements which paid them. With status open, the inbox: with paid true the expenses which wait for their card or bank movement, with paid false the invoices to pay, see dueOn.`,
      inputSchema: z.strictObject({
        organizationId,
        filters: Api.GetPurchasesFiltersSchema.optional(),
      }),
      outputSchema: toJsonSchema(Api.GetPurchasesResponseSchema),
      fn: async ({ organizationId: id, filters }) => {
        const result = await this.#service(id).list(filters);

        return this.mapResult(result, (purchases) => ({
          data: purchases.map(this.#summary),
        }));
      },
    });
  }

  #registerGetPurchase() {
    this.registerTool({
      title: "get_purchase",
      annotations: READ_ONLY_TOOL,
      description:
        "Returns a purchase with what remains due, its settlements and its files. The files are those of its journal entry (journalEntryId): read, add or remove one with get_journal_entry_file, attach_journal_entry_file and delete_journal_entry_file.",
      inputSchema: z.strictObject({ organizationId, id: purchaseId }),
      outputSchema: toJsonSchema(Api.PurchaseSummarySchema),
      fn: async ({ organizationId: orgId, id }) => {
        const result = await this.#service(orgId).get({ purchaseId: id });

        return this.mapResult(result, this.#summary);
      },
    });
  }

  #registerCreatePurchase() {
    this.registerTool({
      title: "create_purchase",
      annotations: WRITE_TOOL,
      description: `${MODEL} Enters a purchase and books it: debit expenseAccountId with its vatRateId (see list_vat_rates), credit the clearing account. The amount includes VAT. Give the file of the invoice or the receipt with it, encoded in base64 (${ATTACHMENT_CONTENT_TYPES.join(", ")}, 5 MB at most). With paid true, the clearing account is the system account expense_clearing, otherwise creditor, unless clearingAccountId is given. Give paymentReference (QR or creditor reference, IBAN, wallet address) when the document shows one: it finds the payment. A purchase in another currency than the base currency keeps its own currency and needs its exchangeRate on the date of the document. For a confirmed unreconciled payment of exactly the same amount and currency, supply movementId to create and settle atomically. Otherwise enter the purchase separately and use list_movement_matches.`,
      inputSchema: z.strictObject({
        organizationId,
        values: Api.CreatePurchaseRequestSchema,
      }),
      outputSchema: toJsonSchema(Api.PurchaseSummarySchema),
      fn: async ({ organizationId: id, values: { dueOn, ...values } }) => {
        const result = await this.#service(id).create({
          ...values,
          dueOn: dueOn ?? undefined,
        });

        return this.mapResult(result, this.#summary);
      },
    });
  }

  #registerUpdatePurchase() {
    this.registerTool({
      title: "update_purchase",
      annotations: UPDATE_TOOL,
      description:
        "Corrects a purchase, and its booking with it: the same journal entry is corrected, nothing is reversed. Send the version you read and only what changes, e.g. the amount when the card was charged more than the receipt because of a tip, another expense account or VAT rate, the date, or paid to move it between the invoices to pay and the expenses already paid. Once a movement has paid a part of it, its currency, its exchange rate and its clearing account no longer change and its amount does not go below what was paid. A void purchase cannot be corrected.",
      inputSchema: z.strictObject({
        organizationId,
        id: purchaseId,
        values: Api.UpdatePurchaseRequestSchema,
      }),
      outputSchema: toJsonSchema(Api.PurchaseSummarySchema),
      fn: async ({ organizationId: orgId, id, values }) => {
        const result = await this.#service(orgId).update({
          purchaseId: id,
          values,
        });

        return this.mapResult(result, this.#summary);
      },
    });
  }

  #registerVoidPurchase() {
    this.registerTool({
      title: "void_purchase",
      annotations: DESTRUCTIVE_TOOL,
      description:
        "Voids a purchase which no movement has paid yet and reverses its booking, e.g. when it was entered twice. Its files are kept. To correct a purchase, use update_purchase instead. It cannot be undone.",
      inputSchema: z.strictObject({ organizationId, id: purchaseId }),
      outputSchema: toJsonSchema(Api.PurchaseSummarySchema),
      fn: async ({ organizationId: orgId, id }) => {
        const result = await this.#service(orgId).void({ purchaseId: id });

        return this.mapResult(result, this.#summary);
      },
    });
  }

  #registerListPurchaseMatches() {
    this.registerTool({
      title: "list_purchase_matches",
      annotations: READ_ONLY_TOOL,
      description: `Returns the open purchases an unreconciled bank, wallet or card movement could pay, the likeliest first, ${REASONS}: settle it with reconcile_bank_movement, type purchases. Otherwise ask the user, or settle nothing. A purchase proposed by supplier and date only was probably paid with a tip or a fee: see the difference in reconcile_bank_movement. Use it after importing the movements of a card, a wallet or a bank account, for each movement of money out.`,
      inputSchema: z.strictObject({ organizationId, movementId }),
      outputSchema: toJsonSchema(Api.GetPurchaseMatchesResponseSchema),
      fn: async ({ organizationId: orgId, movementId: id }) => {
        const result = await this.#service(orgId).matchPurchases({
          movementId: id,
        });

        return this.mapResult(result, (matches) =>
          encodeWithCodecs({
            schema: Api.GetPurchaseMatchesResponseSchema,
            value: { data: matches },
          }),
        );
      },
    });
  }

  #registerListMovementMatches() {
    this.registerTool({
      title: "list_movement_matches",
      annotations: READ_ONLY_TOOL,
      description: `Returns the unreconciled bank, wallet or card movements which could pay an open purchase, the likeliest first, ${REASONS}: settle the purchase with it, with reconcile_bank_movement, type purchases. Use it right after entering a purchase, in case its payment is already imported.`,
      inputSchema: z.strictObject({ organizationId, id: purchaseId }),
      outputSchema: toJsonSchema(Api.GetMovementMatchesResponseSchema),
      fn: async ({ organizationId: orgId, id }) => {
        const result = await this.#service(orgId).matchMovements({
          purchaseId: id,
        });

        return this.mapResult(result, (matches) =>
          encodeWithCodecs({
            schema: Api.GetMovementMatchesResponseSchema,
            value: { data: matches },
          }),
        );
      },
    });
  }
}
