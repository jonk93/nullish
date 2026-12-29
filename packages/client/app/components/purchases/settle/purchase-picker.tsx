import { useEffect, useState } from "react";
import type { Api } from "@usenullish/nullish-schema/server";
import { ApiPurchases } from "~/lib/api/purchases.api";
import { useOrganization } from "~/context/contexts/organization.context";
import { useFormatDate } from "~/kit/format/date.hooks";
import { useI18n } from "~/kit/i18n/i18n.context";
import { Amount } from "~/components/core/amount";
import { Button } from "~/ui/components/button";
import { Input } from "~/ui/components/input";
import { Badge } from "~/ui/components/badge";

type Match = Api["Purchases"]["Client"]["PurchaseMatch"];
export type PurchaseChoice = Pick<Match, "purchase" | "remaining"> &
  Partial<Pick<Match, "reasons">>;

const pageSize = 8;

// Search only on request. The movement page may contain dozens of cards.
export const PurchasePicker = ({
  suggestions,
  selected,
  onSelect,
}: {
  suggestions: PurchaseChoice[];
  selected: PurchaseChoice[];
  onSelect: (item: PurchaseChoice) => void;
}) => {
  const { i18n } = useI18n();
  const { id: organizationId } = useOrganization();
  const formatDate = useFormatDate();
  const [search, setSearch] = useState<string | undefined>(() =>
    suggestions.length === 0 ? "" : undefined,
  );
  const [offset, setOffset] = useState(0);
  const [results, setResults] = useState<PurchaseChoice[] | null>();
  const searching = search !== undefined;
  const choices = searching ? results : suggestions;

  useEffect(() => {
    if (search === undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => {
      void ApiPurchases.create()
        .searchOpen({ organizationId, search, offset, limit: pageSize, signal })
        .then(({ data }) => {
          if (!signal.aborted) setResults(data);
        })
        .catch(() => {
          if (!signal.aborted) setResults(null);
        });
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [organizationId, search, offset]);

  const load = (query?: string, start = 0) => {
    setSearch(query);
    setOffset(start);
    setResults(undefined);
  };

  return (
    <div className="flex flex-col gap-2">
      <Button type="button" variant="outline" onClick={() => load(searching ? undefined : "")}>
        {searching ? i18n.core.action.close : i18n.purchases.action.choose}
      </Button>
      {searching && (
        <Input
          type="search"
          aria-label={i18n.purchases.label.search}
          placeholder={i18n.purchases.label.search}
          value={search}
          maxLength={200}
          onChange={(event) => load(event.target.value)}
        />
      )}
      {choices === null && <p role="alert">{i18n.core.state.unexpected_error}</p>}
      {searching && choices?.length === 0 && <p>{i18n.purchases.text.empty}</p>}
      {choices
        ?.filter(({ purchase }) => !selected.some((entry) => entry.purchase.id === purchase.id))
        .map((item) => (
          <Button
            type="button"
            key={item.purchase.id}
            variant="outline"
            className="h-auto justify-start flex-wrap whitespace-normal py-2 text-left"
            onClick={() => {
              onSelect(item);
              load();
            }}
          >
            <span className="break-all">
              {item.purchase.supplier} · {formatDate(item.purchase.issuedOn)}{" "}
              {item.purchase.paymentReference}
            </span>
            <Amount amount={item.remaining} currencyCode={item.purchase.currency} />
            {item.reasons?.map((reason) => (
              <Badge key={reason} variant="outline">
                {i18n.purchases.reason[reason]}
              </Badge>
            ))}
          </Button>
        ))}
      {searching && (offset > 0 || choices?.length === pageSize) && (
        <div className="flex gap-2">
          <Button
            type="button"
            variant="ghost"
            disabled={offset === 0}
            onClick={() => load(search, offset - pageSize)}
          >
            {i18n.core.action.previous}
          </Button>
          <Button
            type="button"
            variant="ghost"
            disabled={choices?.length !== pageSize}
            onClick={() => load(search, offset + pageSize)}
          >
            {i18n.core.action.next}
          </Button>
        </div>
      )}
    </div>
  );
};
