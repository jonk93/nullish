import { CURRENCY_ICONS } from "@usenullish/nullish-assets/currencies";
import { isNullish, type Option } from "@usenullish/nullish-common";
import type { Api } from "@usenullish/nullish-schema/server";

const SOURCES = new Map(
  Object.entries(CURRENCY_ICONS).map(([code, svg]) => [
    code,
    `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`,
  ]),
);

export const CurrencyIcon = ({
  code,
}: {
  code: Option<Api["Currencies"]["Client"]["Currency"]["code"]>;
}) => {
  const src = isNullish(code) ? undefined : SOURCES.get(code);

  if (isNullish(src)) {
    return null;
  }

  return <img src={src} alt="" aria-hidden="true" className="inline-block size-4 shrink-0" />;
};
