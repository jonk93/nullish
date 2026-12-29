import { useEffect, useReducer, useState } from "react";
import type { Api } from "@usenullish/nullish-schema/server";
import { ApiJournalFiles } from "~/lib/api/journal-files.api";

type JournalFile = Api["JournalFiles"]["Client"]["JournalFile"];
type JournalEntryId = JournalFile["journalEntryId"];

export type JournalEntriesFiles = ReturnType<typeof useJournalFiles>;

export const useJournalFiles = ({ journalEntryIds }: { journalEntryIds: JournalEntryId[] }) => {
  const [revision, reload] = useReducer((value: number) => value + 1, 0);
  const [page, setPage] = useState<{
    key: string;
    files: Map<JournalEntryId, JournalFile[]> | null;
  }>();
  const key = journalEntryIds.join(",");

  useEffect(() => {
    if (key === "") {
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    void ApiJournalFiles.create()
      .listMany({ journalEntryIds: key.split(","), signal })
      .then((data) => {
        if (!signal.aborted) {
          setPage({ key, files: Map.groupBy(data, ({ journalEntryId }) => journalEntryId) });
        }
      })
      .catch((err: unknown) => {
        if (!signal.aborted) {
          console.error("Cannot load the files", err);
          setPage({ key, files: null });
        }
      });

    return () => controller.abort();
  }, [key, revision]);

  // Never show the files of a previous page while the new page loads.
  return { files: page?.key === key ? page.files : undefined, reload };
};
