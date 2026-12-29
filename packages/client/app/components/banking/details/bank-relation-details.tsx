import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { Upload } from "lucide-react";
import { formatIban, isNullish, nonNullish } from "@usenullish/nullish-common";
import type { Api } from "@usenullish/nullish-schema/server";
import { WALLET_CHAINS } from "@usenullish/nullish-schema/db";
import { Button } from "~/ui/components/button";
import { DropdownMenuItem } from "~/ui/components/dropdown-menu";
import { MoreActions } from "~/components/core/more-actions";
import { ImportStatements } from "~/components/banking/import/import-statements";
import { CurrencyIcon } from "~/components/core/currency-icon";
import { WalletExplorerLink } from "~/components/banking/wallet-explorer-link";
import { SyncBankRelation } from "~/components/banking/sync/sync-bank-relation";
import { ImportCardTransactions } from "~/components/banking/import/import-card-transactions";
import { DeleteBankRelation } from "~/components/banking/delete/delete-bank-relation";
import { WriteGuard } from "~/components/auth/guards/write-guard";
import { useOrganization } from "~/context/contexts/organization.context";
import { useOptionalAccounts } from "~/context/contexts/accounts.context";
import { BankingPath } from "~/navigation";
import { useAccountName } from "~/kit/data/accounts.hooks";
import { useI18n } from "~/kit/i18n/i18n.context";
import { testId } from "~/kit/tests/test.utils";
import { testIds } from "~/kit/tests/test-ids.constants";

export const BankRelationDetails = ({
  bankRelation,
  firstImport = false,
}: {
  bankRelation: Api["BankRelations"]["Client"]["BankRelation"];
  firstImport?: boolean;
}) => {
  const { i18n } = useI18n();
  const organization = useOrganization();
  const accounts = useOptionalAccounts();
  const accountName = useAccountName();
  const navigate = useNavigate();
  const [uploadOpen, setUploadOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const account = accounts?.find(({ id }) => id === bankRelation.accountId);

  const rows = [
    {
      label: i18n.bank_relations.label.iban,
      value: isNullish(bankRelation.iban) ? null : formatIban(bankRelation.iban),
    },
    {
      label: i18n.bank_relations.label.card,
      value: isNullish(bankRelation.cardLast4) ? null : `•••• ${bankRelation.cardLast4}`,
    },
    {
      label: i18n.bank_relations.label.wallet_address,
      value: isNullish(bankRelation.walletAddress) ? null : (
        <WalletExplorerLink
          bankRelation={bankRelation}
          type="address"
          value={bankRelation.walletAddress}
        />
      ),
    },
    {
      label: i18n.bank_relations.label.wallet_savings,
      value: bankRelation.walletSavings ? "✓" : null,
    },
    {
      label: i18n.bank_relations.label.wallet_chain,
      value: isNullish(bankRelation.walletChainId)
        ? null
        : WALLET_CHAINS[bankRelation.walletChainId].name,
    },
    {
      label: i18n.bank_relations.label.qr_iban,
      value: isNullish(bankRelation.invoiceIban) ? null : formatIban(bankRelation.invoiceIban),
    },
    {
      label: i18n.core.label.currency,
      value: (
        <span className="inline-flex items-center gap-1.5">
          <CurrencyIcon code={bankRelation.currency} />
          {bankRelation.currency}
        </span>
      ),
    },
    {
      label: i18n.bank_relations.label.account,
      value: isNullish(account) ? null : `${account.code} ${accountName(account)}`,
    },
  ];

  const bankingPath = BankingPath.create({ organizationId: organization.id });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xs font-medium">{bankRelation.name}</h1>

        <WriteGuard>
          <div className="flex flex-wrap gap-2">
            {nonNullish(bankRelation.cardLast4) ? (
              <ImportCardTransactions bankRelation={bankRelation} />
            ) : nonNullish(bankRelation.walletAddress) ? (
              <SyncBankRelation bankRelation={bankRelation} firstImport={firstImport} />
            ) : (
              <Button onClick={() => setUploadOpen(true)} {...testId(testIds.bankRelations.upload)}>
                <Upload />
                {i18n.bank_relations.action.upload_file}
              </Button>
            )}

            <MoreActions>
              <DropdownMenuItem
                render={<Link to={bankingPath.to({ path: `/${bankRelation.id}/reconcile` })} />}
              >
                {i18n.bank_movements.action.reconcile}
              </DropdownMenuItem>
              <DropdownMenuItem
                render={<Link to={bankingPath.to({ path: `/${bankRelation.id}/edit` })} />}
              >
                {i18n.core.action.edit}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => setDeleteOpen(true)}>
                {i18n.core.action.delete}
              </DropdownMenuItem>
            </MoreActions>
          </div>
        </WriteGuard>

        <ImportStatements
          bankRelation={bankRelation}
          open={uploadOpen}
          onOpenChange={setUploadOpen}
        />

        <DeleteBankRelation
          bankRelation={bankRelation}
          open={deleteOpen}
          onOpenChange={setDeleteOpen}
          onDeleted={async () => {
            await navigate(bankingPath.to());
          }}
        />
      </div>

      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-xs">
        {rows
          .filter(({ value }) => nonNullish(value))
          .map(({ label, value }) => (
            <div key={label} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="break-all tabular-nums">{value}</dd>
            </div>
          ))}
      </dl>
    </div>
  );
};
