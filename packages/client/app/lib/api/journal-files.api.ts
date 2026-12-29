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

  listMany = async ({
    journalEntryIds,
    signal,
  }: {
    journalEntryIds: JournalEntryId[];
    signal: AbortSignal;
  }): Promise<JournalFile[]> => {
    const { JOURNAL_FILES_MAX_ENTRIES: limit, GetJournalFilesResponseSchema } =
      ApiSchema.JournalFiles;
    const files: JournalFile[] = [];

    for (let i = 0; i < journalEntryIds.length; i += limit) {
      const ids = journalEntryIds.slice(i, i + limit);
      const response = await fetch(
        `${this.apiUrl}/accounting/journal-files?journalEntryIds=${ids.join(",")}`,
        { credentials: "include", signal },
      );

      if (!response.ok) {
        return await this.throwError({
          response,
          message: "Cannot get /accounting/journal-files",
        });
      }

      const { data } = GetJournalFilesResponseSchema.parse(await response.json());
      files.push(...data);
    }
    return files;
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
