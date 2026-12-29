import { useRef, useState, useTransition } from "react";
import { Paperclip, Trash2 } from "lucide-react";
import {
  MOVEMENT_DOCUMENT_CONTENT_TYPES,
  MOVEMENT_DOCUMENT_MAX_SIZE,
} from "@usenullish/nullish-schema/db";
import { tryCatch } from "@usenullish/nullish-common";
import { type Api, ApiSchema } from "@usenullish/nullish-schema/server";
import { DeleteRecord } from "~/components/core/delete-record";
import { replacePlaceholders } from "~/kit/i18n/i18n.utils";
import type { MovementReceipts } from "~/components/banking/documents/movement-documents.hooks";
import { WriteGuard } from "~/components/auth/guards/write-guard";
import { ApiBankMovementDocuments } from "~/lib/api/bank-movement-documents.api";
import { useI18n } from "~/kit/i18n/i18n.context";
import { useNotify } from "~/kit/notifications/notify.hook";
import { Button } from "~/ui/components/button";

type BankMovementDocument = Api["BankMovements"]["Client"]["BankMovementDocument"];

const formatSize = (size: number): string =>
  size < 1024 * 1024 ? `${Math.ceil(size / 1024)} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`;

export const MovementDocuments = ({
  movementId,
  receipts: { documents, reload },
}: {
  movementId: BankMovementDocument["movementId"];
  receipts: MovementReceipts;
}) => {
  const { i18n } = useI18n();
  const { notifyError } = useNotify();
  const input = useRef<HTMLInputElement>(null);
  const [pending, startUpload] = useTransition();
  const [deleting, setDeleting] = useState<BankMovementDocument>();
  const api = ApiBankMovementDocuments.create();
  const files = documents?.get(movementId) ?? [];

  const attach = async (selected: File[]) => {
    let changed = false;
    for (const file of selected) {
      const { contentType } =
        ApiSchema.BankMovementsDocuments.AttachBankMovementDocumentRequestSchema.shape;
      const type = contentType.safeParse(file.type);
      if (!type.success || file.size === 0 || file.size > MOVEMENT_DOCUMENT_MAX_SIZE) {
        notifyError({ msg: i18n.bank_movements.toast.receipt_not_accepted });
        continue;
      }

      const result = await tryCatch(async () =>
        api.attach({
          movementId,
          body: {
            fileName: file.name,
            contentType: type.data,
            content: new Uint8Array(await file.arrayBuffer()).toBase64(),
          },
        }),
      );

      if (result.status === "error") {
        notifyError({ msg: i18n.bank_movements.toast.receipt_error, detail: result.err });
      } else {
        changed = true;
      }
    }

    if (changed) {
      reload();
    }
  };

  return (
    <div className="flex flex-col gap-2 text-xs">
      <h2 className="font-medium">{i18n.bank_movements.label.receipts}</h2>

      {documents === null && (
        <Button type="button" variant="link" onClick={reload}>
          {i18n.bank_movements.action.retry_receipts}
        </Button>
      )}
      {documents && files.length === 0 && (
        <p className="text-muted-foreground">{i18n.bank_movements.text.receipt_missing}</p>
      )}

      <ul className="flex flex-col gap-1">
        {files.map((document) => (
          <li key={document.id} className="flex items-center gap-2">
            <Paperclip className="size-3 shrink-0" />
            <a
              href={api.downloadUrl(document)}
              target="_blank"
              rel="noopener noreferrer"
              className="break-all underline underline-offset-2"
            >
              {document.fileName}
            </a>
            <span className="text-muted-foreground">{formatSize(document.size)}</span>
            <WriteGuard>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={pending}
                aria-label={i18n.core.action.delete}
                onClick={() => setDeleting(document)}
              >
                <Trash2 />
              </Button>
            </WriteGuard>
          </li>
        ))}
      </ul>

      <WriteGuard>
        <div>
          <input
            ref={input}
            type="file"
            multiple
            accept={MOVEMENT_DOCUMENT_CONTENT_TYPES.join(",")}
            hidden
            disabled={pending}
            onChange={({ currentTarget }) => {
              const selected = Array.from(currentTarget.files ?? []);
              currentTarget.value = "";
              startUpload(() => attach(selected));
            }}
          />
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() => input.current?.click()}
          >
            <Paperclip />
            {pending ? i18n.bank_relations.state.uploading : i18n.bank_movements.action.add_receipt}
          </Button>

          {deleting && (
            <DeleteRecord
              open
              onOpenChange={(open) => {
                if (!open) setDeleting(undefined);
              }}
              delete={() => tryCatch(() => api.remove(deleting))}
              texts={{
                title: replacePlaceholders(i18n.bank_movements.text.delete_receipt, {
                  "{name}": deleting.fileName,
                }),
                description: i18n.bank_movements.text.delete_receipt_description,
                success: i18n.bank_movements.toast.receipt_deleted,
                error: i18n.bank_movements.toast.receipt_error,
              }}
              onDeleted={async () => {
                setDeleting(undefined);
                reload();
              }}
            />
          )}
        </div>
      </WriteGuard>
    </div>
  );
};
