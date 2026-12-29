import { isNullish, type Option } from "@usenullish/nullish-common";
import type { Api } from "@usenullish/nullish-schema/server";

// Served as files of the app itself: its content security policy only loads images from its own
// origin, so an icon inlined as a data URI stays blank.
const SOURCES: Readonly<Record<string, string>> = {
  ZCHF: "/currencies/zchf.svg",
};

export const CurrencyIcon = ({
  code,
}: {
  code: Option<Api["Currencies"]["Client"]["Currency"]["code"]>;
}) => {
  const src = isNullish(code) ? undefined : SOURCES[code];

  if (isNullish(src)) {
    return null;
  }

  return <img src={src} alt="" aria-hidden="true" className="inline-block size-4 shrink-0" />;
};
