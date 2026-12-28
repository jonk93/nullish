import { isEmptyString, type Option } from "@usenullish/nullish-common";
import * as z from "zod";

const UrlSchema = z.url({ protocol: /^https?$/ });

export const envFrankencoinIndexerUrl = (): Option<string> => {
  const url = process.env.NULLISH_FRANKENCOIN_INDEXER_URL;
  return isEmptyString(url) ? undefined : UrlSchema.parse(url);
};

export const envFrankencoinRpcUrl = (chainId: number): Option<string> => {
  const url = process.env[`NULLISH_FRANKENCOIN_RPC_URL_${chainId}`];
  return isEmptyString(url) ? undefined : UrlSchema.parse(url);
};
