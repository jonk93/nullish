import type { DbStoreInitArgs } from "@usenullish/nullish-engine";
import { PurchasesService, SettlePurchasesService } from "@usenullish/nullish-engine/billing";
import { encodeWithCodecs, type Result } from "@usenullish/nullish-common";
import { MOVEMENT_DOCUMENT_CONTENT_TYPES } from "@usenullish/nullish-schema/db";
import { ApiSchema, encodeBankMovementResponse } from "@usenullish/nullish-schema/server";
import type { Storage } from "@usenullish/nullish-storage";
import * as z from "zod";
import { toJsonSchema } from "../types/json-response";
import {
  DELETE_TOOL,
  DESTRUCTIVE_TOOL,
  READ_ONLY_TOOL,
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
  "A purchase is what the organization owes for something it bought: the invoice of a supplier, or an expense already paid (paid: true), e.g. a restaurant bill paid by card. Entering it books the expense once, on the date of the document, against a clearing account. It stays open until the bank, wallet or card movements which pay it settle it (settle_purchases), which books nothing on the expense again.";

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
    this.#registerGetPurchaseFile();
    this.#registerMatchPurchases();
  }

  override registerWriteTools() {
    this.#registerCreatePurchase();
    this.#registerVoidPurchase();
    this.#registerAttachPurchaseFile();
    this.#registerDeletePurchaseFile();
    this.#registerSettlePurchases();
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
      description: `${MODEL} Returns the purchases of an organization with what remains due, their files and the movements which paid them. With status open, the inbox: with paid true the expenses which wait for their card or bank movement, with paid false the invoices to pay, see dueOn.`,
      inputSchema: z.strictObject({
        organizationId,
        filters: Api.ListPurchasesRequestSchema.optional(),
      }),
      outputSchema: toJsonSchema(Api.ListPurchasesResponseSchema),
      fn: async ({ organizationId: id, filters }) => {
        const result = await this.#service(id).list(filters);

        return this.mapResult(result, (purchases) => ({ data: purchases.map(this.#summary) }));
      },
    });
  }

  #registerGetPurchase() {
    this.registerTool({
      title: "get_purchase",
      annotations: READ_ONLY_TOOL,
      description: "Returns a purchase with what remains due, its files and its settlements.",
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
      description: `${MODEL} Enters a purchase and books it: debit expenseAccountId with its vatRateId (see list_vat_rates), credit the clearing account. The amount includes VAT. Give the file of the invoice or the receipt with it, encoded in base64 (${MOVEMENT_DOCUMENT_CONTENT_TYPES.join(", ")}, 5 MB at most). With paid true, the clearing account is the system account expense_clearing, otherwise creditor, unless clearingAccountId is given. Give paymentReference (QR or creditor reference, IBAN, wallet address) when the document shows one: it finds the payment. A purchase in another currency than the base currency needs its exchangeRate. If the card or bank movement which paid it is already imported, settle it right away, see list_purchase_matches.`,
      inputSchema: z.strictObject({ organizationId, values: Api.CreatePurchaseRequestSchema }),
      outputSchema: toJsonSchema(Api.PurchaseSummarySchema),
      fn: async ({ organizationId: id, values: { dueOn, ...values } }) => {
        const result = await this.#service(id).create({ ...values, dueOn: dueOn ?? undefined });

        return this.mapResult(result, this.#summary);
      },
    });
  }

  #registerVoidPurchase() {
    this.registerTool({
      title: "void_purchase",
      annotations: DESTRUCTIVE_TOOL,
      description:
        "Voids an open purchase which no movement has paid yet and reverses its booking, e.g. when it was entered twice or with a wrong amount. To correct a purchase, void it and enter it again. It cannot be undone.",
      inputSchema: z.strictObject({ organizationId, id: purchaseId }),
      outputSchema: toJsonSchema(Api.PurchaseResponseSchema),
      fn: async ({ organizationId: orgId, id }) => {
        const result = await this.#service(orgId).void({ purchaseId: id });

        return this.mapResult(result, (purchase) => ({
          purchase: encodeWithCodecs({ schema: Api.PurchaseSchema, value: purchase }),
        }));
      },
    });
  }

  #registerAttachPurchaseFile() {
    this.registerTool({
      title: "attach_purchase_file",
      annotations: WRITE_TOOL,
      description: `Adds a file to a purchase, e.g. a second page or the proof of payment, encoded in base64 (${MOVEMENT_DOCUMENT_CONTENT_TYPES.join(", ")}, 5 MB at most). The same file cannot be added twice.`,
      inputSchema: z.strictObject({
        organizationId,
        purchaseId,
        values: Api.PurchaseFileRequestSchema,
      }),
      outputSchema: toJsonSchema(Api.PurchaseFileResponseSchema),
      fn: async ({ organizationId: orgId, purchaseId: id, values }) => {
        const result = await this.#service(orgId).attachFile({ purchaseId: id, file: values });

        return this.mapResult(result, (file) => ({
          file: encodeWithCodecs({ schema: Api.PurchaseFileSchema, value: file }),
        }));
      },
    });
  }

  #registerGetPurchaseFile() {
    this.registerTool({
      title: "get_purchase_file",
      annotations: READ_ONLY_TOOL,
      description: "Returns a file of a purchase with its content, encoded in base64.",
      inputSchema: z.strictObject({
        organizationId,
        purchaseId,
        id: Api.PurchaseFileSchema.shape.id,
      }),
      outputSchema: toJsonSchema(Api.PurchaseFileContentResponseSchema),
      fn: async ({
        organizationId: orgId,
        purchaseId: parentId,
        id,
      }): Promise<Result<z.input<typeof Api.PurchaseFileContentResponseSchema>>> => {
        const result = await this.#service(orgId).readFile({ purchaseId: parentId, fileId: id });

        if (result.status === "error") {
          return result;
        }

        const { file, stream } = result.result;
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());

        return {
          status: "success",
          result: {
            file: encodeWithCodecs({ schema: Api.PurchaseFileSchema, value: file }),
            content: bytes.toBase64(),
          },
        };
      },
    });
  }

  #registerDeletePurchaseFile() {
    this.registerTool({
      title: "delete_purchase_file",
      annotations: DELETE_TOOL,
      description: "Removes a file from a purchase and deletes it. It cannot be undone.",
      inputSchema: z.strictObject({
        organizationId,
        purchaseId,
        id: Api.PurchaseFileSchema.shape.id,
      }),
      outputSchema: toJsonSchema(Api.PurchaseFileResponseSchema),
      fn: async ({ organizationId: orgId, purchaseId: parentId, id }) => {
        const result = await this.#service(orgId).removeFile({ purchaseId: parentId, fileId: id });

        return this.mapResult(result, (file) => ({
          file: encodeWithCodecs({ schema: Api.PurchaseFileSchema, value: file }),
        }));
      },
    });
  }

  #registerMatchPurchases() {
    this.registerTool({
      title: "list_purchase_matches",
      annotations: READ_ONLY_TOOL,
      description:
        "Returns the open purchases an unreconciled bank, wallet or card movement could pay, the likeliest first, with the reasons: reference (the payment reference of the purchase is in the movement), amount (what remains due is what the movement paid), date and supplier. certain is true for the only purchase which matches by amount together with the reference or the date: settle it with settle_purchases. Otherwise ask the user, or settle nothing. Use it after importing the movements of a card, a wallet or a bank account, for each movement of money out.",
      inputSchema: z.strictObject({ organizationId, movementId }),
      outputSchema: toJsonSchema(Api.PurchaseMatchesResponseSchema),
      fn: async ({ organizationId: orgId, movementId: id }) => {
        const result = await this.#service(orgId).match({ movementId: id });

        return this.mapResult(result, (matches) =>
          encodeWithCodecs({ schema: Api.PurchaseMatchesResponseSchema, value: { data: matches } }),
        );
      },
    });
  }

  #registerSettlePurchases() {
    this.registerTool({
      title: "settle_purchases",
      annotations: DESTRUCTIVE_TOOL,
      description:
        "Settles one or several open purchases with the unreconciled movement which paid them, and reconciles the movement: it is booked between the ledger account of its bank relation and the clearing account of the purchases. The purchases must take the whole movement, in its currency: one movement can pay several invoices, and an invoice can be paid in parts with amount. A movement which paid more or less than a purchase, e.g. with a tip, is refused: void the purchase and enter it again with what was paid. An invoice to pay and an expense already paid cannot share a movement. A movement in another currency than the base currency needs its exchangeRate. It cannot be undone.",
      inputSchema: z.strictObject({ movementId, values: Api.SettlePurchasesRequestSchema }),
      outputSchema: toJsonSchema(
        ApiSchema.BankMovementsReconcile.ReconcileBankMovementResponseSchema,
      ),
      fn: async ({ movementId: id, values }) => {
        const { storage: _storage, ...args } = this._args;

        const result = await SettlePurchasesService.create({ ...args, movementId: id }).settle(
          values,
        );

        return this.mapResult(result, (bankMovement) => ({
          bankMovement: encodeBankMovementResponse(bankMovement),
        }));
      },
    });
  }
}
