import { Api as AppApi } from "~/lib/api/_api";
import { type Api, ApiSchema } from "@usenullish/nullish-schema/server";
import { assertNotEmptyString } from "@usenullish/nullish-common";
import { API_URL } from "~/env";
import { encodeJsonBody } from "~/lib/utils/json";

type JournalFile = Api["JournalFiles"]["Client"]["JournalFile"];
type JournalEntryId = JournalFile["journalEntryId"];

// The files of the journal entries. Called from the browser: a file is added, shown and removed
// without leaving the page.
export class ApiJournalFiles extends AppApi {
  static create(): ApiJournalFiles {
    const apiUrl = API_URL;

    assertNotEmptyString(apiUrl, "API_URL");

    return new this({ apiUrl });
  }

  downloadUrl = ({ journalEntryId, id }: Pick<JournalFile, "journalEntryId" | "id">): string =>
    `${this.apiUrl}/accounting/journal/${journalEntryId}/files/${id}/download`;

  list = async ({
    journalEntryId,
    signal,
  }: {
    journalEntryId: JournalEntryId;
    signal: AbortSignal;
  }): Promise<JournalFile[]> => {
    const path = `/accounting/journal/${journalEntryId}/files`;
    const response = await fetch(`${this.apiUrl}${path}`, { credentials: "include", signal });
    if (!response.ok) {
      return await this.throwError({ response, message: `Cannot get ${path}` });
    }
    return ApiSchema.JournalFiles.GetJournalFilesResponseSchema.parse(await response.json()).data;
  };

  attach = async ({
    journalEntryId,
    body,
  }: {
    journalEntryId: JournalEntryId;
    body: Api["JournalFiles"]["Client"]["AttachJournalFileBody"];
  }): Promise<JournalFile> => {
    const response = await fetch(`${this.apiUrl}/accounting/journal/${journalEntryId}/files`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: encodeJsonBody({
        schema: ApiSchema.JournalFiles.AttachJournalFileRequestSchema,
        body,
      }),
    });

    if (!response.ok) {
      return await this.throwError({
        response,
        message: `Cannot post /accounting/journal/${journalEntryId}/files`,
      });
    }

    return ApiSchema.JournalFiles.JournalFileResponseSchema.parse(await response.json()).file;
  };

  remove = async ({ journalEntryId, id }: Pick<JournalFile, "journalEntryId" | "id">) => {
    const response = await fetch(
      `${this.apiUrl}/accounting/journal/${journalEntryId}/files/${id}`,
      { method: "DELETE", credentials: "include" },
    );

    if (!response.ok) {
      await this.throwError({
        response,
        message: `Cannot delete /accounting/journal/${journalEntryId}/files/${id}`,
      });
    }
  };
}
