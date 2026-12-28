import * as z from "zod";
import { isNullish, type Nullable, type Option } from "@usenullish/nullish-common";
import { WALLET_CHAINS, type WalletChainId } from "@usenullish/nullish-schema/db";
import { RecordsSchema } from "@usenullish/nullish-schema/records";
import { EngineError } from "../../errors";

const REQUEST_TIMEOUT_MS = 15_000;
const PAGE_SIZE = 500;
const MAX_PAGES = 100;

const UintSchema = z
  .string()
  .regex(/^\d+$/)
  .transform((value) => BigInt(value));

const { EvmAddressSchema, TxHashSchema } = RecordsSchema.Core.BankSchema;

const TransferIdentitySchema = z.object({
  txHash: TxHashSchema,
  from: EvmAddressSchema,
  to: EvmAddressSchema,
  amount: UintSchema,
});

const TransferSchema = TransferIdentitySchema.extend({
  created: UintSchema,
  balanceFrom: UintSchema,
  balanceTo: UintSchema,
});

const TransferReferenceSchema = TransferIdentitySchema.extend({ reference: z.string() });

const SavingsActivitySchema = z.object({
  module: EvmAddressSchema,
  txHash: TxHashSchema,
  created: UintSchema,
  count: UintSchema,
  kind: z.enum(["Saved", "InterestCollected", "Withdrawn"]),
  amount: UintSchema,
  // What the account holds in the module after the activity, without the interest not yet collected.
  balance: UintSchema,
});

export type FrankencoinSavingsActivity = z.infer<typeof SavingsActivitySchema>;
export type FrankencoinTransfer = z.infer<typeof TransferSchema>;
export type FrankencoinTransferReference = z.infer<typeof TransferReferenceSchema>;

interface Period {
  // Unix seconds, both included
  from: number;
  to: number;
}

interface ListArgs {
  indexerUrl: string;
  chainId: WalletChainId;
  walletAddress: string;
  period: Period;
}

class FrankencoinIndexerError extends EngineError {}

// Only the three fixed Ponder queries below are supported. Quote dynamic strings as GraphQL
// literals so schema-specific where-input type names are not needed.
const transferPeriod = ({ walletAddress, period }: ListArgs): string => {
  const address = JSON.stringify(walletAddress);
  return `created_gte: "${period.from}", created_lte: "${period.to}", OR: [{from: ${address}}, {to: ${address}}]`;
};

export const listTransfers = (args: ListArgs): Promise<FrankencoinTransfer[]> =>
  listAllPages({
    indexerUrl: args.indexerUrl,
    field: "eRC20Balances",
    fields: "txHash created from to amount balanceFrom balanceTo",
    where: `chainId: ${args.chainId}, token: "${WALLET_CHAINS[args.chainId].token}", ${transferPeriod(args)}`,
    orderBy: "count",
    itemSchema: TransferSchema.refine(
      ({ from, to, created }) =>
        (from === args.walletAddress || to === args.walletAddress) &&
        created >= args.period.from &&
        created <= args.period.to,
    ),
  });

// Cross-chain references belong to another transaction on the source chain.
export const listTransferReferences = (args: ListArgs): Promise<FrankencoinTransferReference[]> =>
  listAllPages({
    indexerUrl: args.indexerUrl,
    field: "transferReferences",
    fields: "txHash from to amount reference",
    where: `chainId: ${args.chainId}, targetChain: "0", ${transferPeriod(args)}`,
    orderBy: "count",
    itemSchema: TransferReferenceSchema,
  });

// Rebuild each module's running balance from its first deposit.
export const listSavingsActivities = ({
  indexerUrl,
  chainId,
  walletAddress,
  period: { to },
}: ListArgs): Promise<FrankencoinSavingsActivity[]> =>
  listAllPages({
    indexerUrl,
    field: "savingsActivitys",
    fields: "module txHash created count kind amount balance",
    where: `chainId: ${chainId}, account: ${JSON.stringify(walletAddress)}, created_lte: "${to}"`,
    orderBy: "created",
    itemSchema: SavingsActivitySchema.refine(({ created }) => created <= to),
  });

const listAllPages = async <T extends z.ZodType>({
  indexerUrl,
  field,
  fields,
  orderBy,
  itemSchema,
  where,
}: {
  indexerUrl: string;
  field: string;
  fields: string;
  orderBy: "count" | "created";
  itemSchema: T;
  where: string;
}): Promise<z.output<T>[]> => {
  const pageSchema = z.object({
    // A GraphQL response can contain both partial data and errors with HTTP 200.
    errors: z.tuple([]).optional(),
    data: z.object({
      page: z.object({
        items: z.array(itemSchema),
        pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
      }),
    }),
  });

  const items: z.output<T>[] = [];
  const cursors = new Set<string>();
  let after: Nullable<string> = null;

  for (let page = 0; page < MAX_PAGES; page++) {
    const query = `{ page: ${field}(
      where: {${where}}, orderBy: "${orderBy}", orderDirection: "asc",
      limit: ${PAGE_SIZE}, after: ${JSON.stringify(after)}
    ) { items { ${fields} } pageInfo { hasNextPage endCursor } } }`;
    const body = await request({ indexerUrl, query });

    const parsed = pageSchema.safeParse(body);

    if (!parsed.success) {
      console.error(parsed.error);
      throw new FrankencoinIndexerError("The Frankencoin indexer gave an unexpected answer");
    }

    const { items: pageItems, pageInfo } = parsed.data.data.page;

    items.push(...pageItems);

    if (!pageInfo.hasNextPage) {
      return items;
    }

    if (
      isNullish(pageInfo.endCursor) ||
      pageInfo.endCursor.length === 0 ||
      cursors.has(pageInfo.endCursor)
    ) {
      throw new FrankencoinIndexerError("The Frankencoin indexer gave an incomplete list");
    }

    after = pageInfo.endCursor;
    cursors.add(after);
  }

  throw new FrankencoinIndexerError("The wallet has too many transfers to sync at once");
};

const request = async ({
  indexerUrl,
  ...body
}: {
  indexerUrl: string;
  query: string;
}): Promise<unknown> => {
  let response: Option<Response>;

  try {
    response = await fetch(indexerUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (response.ok) {
      return await response.json();
    }
  } catch (err: unknown) {
    console.error(err);
  }

  throw new FrankencoinIndexerError("The Frankencoin indexer cannot be reached, try again later");
};
