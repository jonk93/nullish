import { Api as AppApi } from "~/lib/api/_api";
import { type Api, ApiSchema } from "@usenullish/nullish-schema/server";
import { assertNotEmptyString } from "@usenullish/nullish-common";
import { API_URL } from "~/env";
import { encodeJsonBody } from "~/lib/utils/json";

type BankMovementId = Api["BankMovements"]["Client"]["BankMovement"]["id"];
type BankMovementDocument = Api["BankMovements"]["Client"]["BankMovementDocument"];

// The receipts of the bank movements. Called from the browser: a receipt is added, shown and
// removed without leaving the page.
export class ApiBankMovementDocuments extends AppApi {
  static create(): ApiBankMovementDocuments {
    const apiUrl = API_URL;

    assertNotEmptyString(apiUrl, "API_URL");

    return new this({ apiUrl });
  }

  downloadUrl = ({ movementId, id }: Pick<BankMovementDocument, "movementId" | "id">): string =>
    `${this.apiUrl}/banking/movements/${movementId}/documents/${id}/download`;

  listMany = async ({
    movementIds,
    signal,
  }: {
    movementIds: BankMovementId[];
    signal: AbortSignal;
  }): Promise<BankMovementDocument[]> => {
    const { MOVEMENT_DOCUMENTS_MAX_MOVEMENTS: limit, GetBankMovementDocumentsResponseSchema } =
      ApiSchema.BankMovementsDocuments;
    const documents: BankMovementDocument[] = [];

    for (let i = 0; i < movementIds.length; i += limit) {
      const ids = movementIds.slice(i, i + limit);
      const response = await fetch(
        `${this.apiUrl}/banking/movement-documents?movementIds=${ids.join(",")}`,
        { credentials: "include", signal },
      );

      if (!response.ok) {
        return await this.throwError({
          response,
          message: "Cannot get /banking/movement-documents",
        });
      }

      const { data } = GetBankMovementDocumentsResponseSchema.parse(await response.json());
      documents.push(...data);
    }
    return documents;
  };

  attach = async ({
    movementId,
    body,
  }: {
    movementId: BankMovementId;
    body: Api["BankMovements"]["Client"]["AttachBankMovementDocumentBody"];
  }): Promise<BankMovementDocument> => {
    const response = await fetch(`${this.apiUrl}/banking/movements/${movementId}/documents`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: encodeJsonBody({
        schema: ApiSchema.BankMovementsDocuments.AttachBankMovementDocumentRequestSchema,
        body,
      }),
    });

    if (!response.ok) {
      return await this.throwError({
        response,
        message: `Cannot post /banking/movements/${movementId}/documents`,
      });
    }

    return ApiSchema.BankMovementsDocuments.BankMovementDocumentResponseSchema.parse(
      await response.json(),
    ).document;
  };

  remove = async ({
    movementId,
    id,
  }: Pick<BankMovementDocument, "movementId" | "id">): Promise<void> => {
    const response = await fetch(`${this.apiUrl}/banking/movements/${movementId}/documents/${id}`, {
      method: "DELETE",
      credentials: "include",
    });

    if (!response.ok) {
      await this.throwError({
        response,
        message: `Cannot delete /banking/movements/${movementId}/documents/${id}`,
      });
    }
  };
}
