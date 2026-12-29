import { useRef, useTransition } from "react";
import { useRevalidator } from "react-router";
import { Upload } from "lucide-react";
import { CARD_IMPORT_MAX_CSV_LENGTH } from "@usenullish/nullish-schema/db";
import type { Api } from "@usenullish/nullish-schema/server";
import { ApiBankRelations } from "~/lib/api/bank-relations.api";
import { useI18n } from "~/kit/i18n/i18n.context";
import { replacePlaceholders } from "~/kit/i18n/i18n.utils";
import { useNotify } from "~/kit/notifications/notify.hook";
import { Button } from "~/ui/components/button";

// Older Swiss issuer exports use Windows-1252. File.text() would silently replace accents.
const readCsv = async (file: File): Promise<string> => {
  const bytes = await file.arrayBuffer();
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
};

export const ImportCardTransactions = ({
  bankRelation,
}: {
  bankRelation: Api["BankRelations"]["Client"]["BankRelation"];
}) => {
  const { i18n } = useI18n();
  const { notifyError, notifySuccess } = useNotify();
  const { revalidate } = useRevalidator();
  const input = useRef<HTMLInputElement>(null);
  const [pending, startImport] = useTransition();

  const importFile = async (file: File) => {
    if (file.size > CARD_IMPORT_MAX_CSV_LENGTH) {
      notifyError({ msg: i18n.bank_relations.toast.card_import_too_large });
      return;
    }

    try {
      const content = await readCsv(file);

      const {
        transactions: { inserted, existing, skipped },
      } = await ApiBankRelations.create().importCardTransactions({
        bankRelationId: bankRelation.id,
        body: { dryRun: false, source: { type: "csv", content } },
      });

      notifySuccess({
        msg: replacePlaceholders(i18n.bank_relations.toast.card_import_success, {
          "{inserted}": `${inserted}`,
          "{skipped}": `${skipped}`,
          "{existing}": `${existing}`,
        }),
      });

      if (inserted > 0) {
        await revalidate();
      }
    } catch (err: unknown) {
      notifyError({ msg: i18n.bank_relations.toast.card_import_error, detail: err });
    }
  };

  return (
    <>
      <input
        ref={input}
        type="file"
        accept=".csv,text/csv,text/plain"
        hidden
        disabled={pending}
        onChange={({ currentTarget }) => {
          const file = currentTarget.files?.[0];
          currentTarget.value = "";
          if (file) {
            startImport(() => importFile(file));
          }
        }}
      />
      <Button type="button" disabled={pending} onClick={() => input.current?.click()}>
        <Upload />
        {pending ? i18n.bank_relations.state.importing : i18n.bank_relations.action.import_card}
      </Button>
    </>
  );
};
