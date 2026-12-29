import { useEffect, useReducer, useState } from "react";
import type { Api } from "@usenullish/nullish-schema/server";
import { ApiBankMovementDocuments } from "~/lib/api/bank-movement-documents.api";

type BankMovementId = Api["BankMovements"]["Client"]["BankMovement"]["id"];
type BankMovementDocument = Api["BankMovements"]["Client"]["BankMovementDocument"];

export type MovementReceipts = ReturnType<typeof useMovementDocuments>;

export const useMovementDocuments = ({ movementIds }: { movementIds: BankMovementId[] }) => {
  const [revision, reload] = useReducer((value: number) => value + 1, 0);
  const [page, setPage] = useState<{
    key: string;
    documents: Map<BankMovementId, BankMovementDocument[]> | null;
  }>();
  const key = movementIds.join(",");

  useEffect(() => {
    if (key === "") {
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    void ApiBankMovementDocuments.create()
      .listMany({ movementIds: key.split(","), signal })
      .then((data) => {
        if (!signal.aborted) {
          setPage({ key, documents: Map.groupBy(data, ({ movementId }) => movementId) });
        }
      })
      .catch((err: unknown) => {
        if (!signal.aborted) {
          console.error("Cannot load the receipts", err);
          setPage({ key, documents: null });
        }
      });

    return () => controller.abort();
  }, [key, revision]);

  // Never show a previous page's receipts or flag a missing one while the new page loads.
  return { documents: page?.key === key ? page.documents : undefined, reload };
};
