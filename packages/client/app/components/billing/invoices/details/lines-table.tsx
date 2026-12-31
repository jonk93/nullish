import { useInvoice } from "~/context/contexts/invoice.context";
import { Amount } from "~/components/core/amount";
import { SortableHeader } from "~/components/core/sortable-header";
import { LineActions } from "~/components/billing/invoices/details/line-actions";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/components/table";
import { ListEmpty } from "~/components/core/list-empty";
import { useAccountsUi } from "~/kit/data/accounts.hooks";
import { useI18n } from "~/kit/i18n/i18n.context";
import { testId } from "~/kit/tests/test.utils";
import { testIds } from "~/kit/tests/test-ids.constants";
import type { Api } from "@usenullish/nullish-schema/server";

export const LinesTable = ({
  lines,
  vatRates,
}: {
  lines: Api["InvoicesLineSummaries"]["Client"]["GetLineSummariesResponse"]["data"];
  vatRates: Api["VatRates"]["Client"]["VatRate"][];
}) => {
  const { i18n } = useI18n();
  const invoice = useInvoice();
  const { accounts } = useAccountsUi();

  // Only what a line states itself: without it, the line follows its invoice
  const vatRateCode = (vatRateId: (typeof lines)[number]["vatRateId"]) =>
    vatRates.find(({ id }) => id === vatRateId)?.code;
  const accountLabel = (accountId: (typeof lines)[number]["accountId"]) =>
    accounts.find(({ account: { id } }) => id === accountId)?.label;

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <SortableHeader field="type" label={i18n.core.label.type} />
          <TableHead>{i18n.core.label.description}</TableHead>
          <TableHead>{i18n.invoices.label.vat_rate}</TableHead>
          <TableHead>{i18n.journal.label.account}</TableHead>
          <SortableHeader field="quantity" label={i18n.lines.label.quantity} />
          <SortableHeader field="unitPrice" label={i18n.lines.label.unit_price} />
          <TableHead className="text-right">{i18n.lines.label.amount}</TableHead>
          <TableHead className="w-px" />
        </TableRow>
      </TableHeader>

      <TableBody>
        {lines.length === 0 ? (
          <TableRow>
            <TableCell colSpan={8} className="text-muted-foreground">
              <ListEmpty label={i18n.lines.text.empty} />
            </TableCell>
          </TableRow>
        ) : (
          lines.map((line) => (
            <TableRow key={line.id} {...testId(testIds.lines.line)}>
              <TableCell>{i18n.lines.type[line.type]}</TableCell>
              <TableCell className="whitespace-normal">{line.description}</TableCell>
              <TableCell>{vatRateCode(line.vatRateId)}</TableCell>
              <TableCell>{accountLabel(line.accountId)}</TableCell>
              <TableCell className="tabular-nums">{line.quantity}</TableCell>
              <TableCell className="tabular-nums">
                <Amount amount={line.unitPrice} currencyCode={invoice.currency} />
              </TableCell>
              <TableCell className="text-right tabular-nums">
                <Amount amount={line.amount} currencyCode={invoice.currency} />
              </TableCell>
              <TableCell className="w-px">
                <LineActions line={line} />
              </TableCell>
            </TableRow>
          ))
        )}
      </TableBody>
    </Table>
  );
};
