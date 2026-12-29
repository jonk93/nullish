import { useRef, useState, useTransition } from "react";
import { Paperclip, Trash2 } from "lucide-react";
import { ATTACHMENT_CONTENT_TYPES, ATTACHMENT_MAX_SIZE } from "@usenullish/nullish-schema/db";
import { tryCatch } from "@usenullish/nullish-common";
import { type Api, ApiSchema } from "@usenullish/nullish-schema/server";
import { DeleteRecord } from "~/components/core/delete-record";
import { replacePlaceholders } from "~/kit/i18n/i18n.utils";
import {
  type JournalEntriesFiles,
  useJournalFiles,
} from "~/components/journal/files/journal-files.hooks";
import { WriteGuard } from "~/components/auth/guards/write-guard";
import { ApiJournalFiles } from "~/lib/api/journal-files.api";
import { useI18n } from "~/kit/i18n/i18n.context";
import { useNotify } from "~/kit/notifications/notify.hook";
import { Button } from "~/ui/components/button";

type JournalFile = Api["JournalFiles"]["Client"]["JournalFile"];

const formatSize = (size: number): string =>
  size < 1024 * 1024 ? `${Math.ceil(size / 1024)} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`;

// The documents which justify a journal entry: they are listed, opened, added and removed in place.
export const JournalFiles = ({
  journalEntryId,
  entriesFiles: { files: filesByEntry, reload },
  onChanged,
}: {
  journalEntryId: JournalFile["journalEntryId"];
  entriesFiles: JournalEntriesFiles;
  onChanged?: () => void;
}) => {
  const { i18n } = useI18n();
  const { notifyError } = useNotify();
  const input = useRef<HTMLInputElement>(null);
  const [pending, startUpload] = useTransition();
  const [deleting, setDeleting] = useState<JournalFile>();
  const api = ApiJournalFiles.create();
  const files = filesByEntry?.get(journalEntryId) ?? [];

  const changed = () => {
    reload();
    onChanged?.();
  };

  const attach = async (selected: File[]) => {
    let attached = false;
    for (const file of selected) {
      const { contentType } = ApiSchema.JournalFiles.AttachJournalFileRequestSchema.shape;
      const type = contentType.safeParse(file.type);
      if (!type.success || file.size === 0 || file.size > ATTACHMENT_MAX_SIZE) {
        notifyError({ msg: i18n.files.toast.not_accepted });
        continue;
      }

      const result = await tryCatch(async () =>
        api.attach({
          journalEntryId,
          body: {
            fileName: file.name,
            contentType: type.data,
            content: new Uint8Array(await file.arrayBuffer()).toBase64(),
          },
        }),
      );

      if (result.status === "error") {
        notifyError({ msg: i18n.files.toast.error, detail: result.err });
      } else {
        attached = true;
      }
    }

    if (attached) {
      changed();
    }
  };

  return (
    <div className="flex flex-col gap-2 text-xs">
      <h2 className="font-medium">{i18n.files.label.title}</h2>

      {filesByEntry === null && (
        <Button type="button" variant="link" onClick={reload}>
          {i18n.files.action.retry}
        </Button>
      )}
      {filesByEntry && files.length === 0 && (
        <p className="text-muted-foreground">{i18n.files.text.empty}</p>
      )}

      <ul className="flex flex-col gap-1">
        {files.map((file) => (
          <li key={file.id} className="flex items-center gap-2">
            <Paperclip className="size-3 shrink-0" />
            <a
              href={api.downloadUrl(file)}
              target="_blank"
              rel="noopener noreferrer"
              className="break-all underline underline-offset-2"
            >
              {file.fileName}
            </a>
            <span className="text-muted-foreground">{formatSize(file.size)}</span>
            <WriteGuard>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={pending}
                aria-label={i18n.core.action.delete}
                onClick={() => setDeleting(file)}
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
            accept={ATTACHMENT_CONTENT_TYPES.join(",")}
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
            {pending ? i18n.files.state.uploading : i18n.files.action.add}
          </Button>

          {deleting && (
            <DeleteRecord
              open
              onOpenChange={(open) => {
                if (!open) setDeleting(undefined);
              }}
              delete={() => tryCatch(() => api.remove(deleting))}
              texts={{
                title: replacePlaceholders(i18n.files.text.delete, {
                  "{name}": deleting.fileName,
                }),
                description: i18n.files.text.delete_description,
                success: i18n.files.toast.deleted,
                error: i18n.files.toast.error,
              }}
              onDeleted={async () => {
                setDeleting(undefined);
                changed();
              }}
            />
          )}
        </div>
      </WriteGuard>
    </div>
  );
};

// The files of one journal entry, loaded on their own.
export const JournalEntryFiles = ({
  journalEntryId,
  onChanged,
}: {
  journalEntryId: JournalFile["journalEntryId"];
  onChanged?: () => void;
}) => {
  const entriesFiles = useJournalFiles({ journalEntryIds: [journalEntryId] });

  return (
    <JournalFiles
      key={journalEntryId}
      journalEntryId={journalEntryId}
      entriesFiles={entriesFiles}
      onChanged={onChanged}
    />
  );
};
