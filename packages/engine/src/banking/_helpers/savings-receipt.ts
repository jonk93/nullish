import * as z from "zod";
import { RecordsSchema } from "@usenullish/nullish-schema/records";
import { EngineError } from "../../errors";
import type { FrankencoinSavingsActivity } from "./frankencoin";

// AbstractSavings.InterestCollected(address indexed account, uint256 interest, uint256 referrerFee)
const INTEREST_COLLECTED = "0x9bbd517758fbae61197f1c1c04c8614064e89512dbaf4350dcdf76fcaa5e2161";
const { EvmAddressSchema, TxHashSchema } = RecordsSchema.Core.BankSchema;

const ReceiptSchema = z.object({
  transactionHash: TxHashSchema,
  status: z.literal("0x1"),
  logs: z.array(
    z.object({
      address: EvmAddressSchema,
      topics: z.array(z.string().toLowerCase()),
      data: z.string(),
    }),
  ),
});

export const readReferralFee = async ({
  rpcUrl,
  walletAddress,
  activity: { module, txHash, amount },
}: {
  rpcUrl: string;
  walletAddress: string;
  activity: FrankencoinSavingsActivity;
}): Promise<bigint> => {
  const invalid = new EngineError(
    "Could not verify the savings referral fee, nothing was imported",
  );
  let receipt: z.infer<typeof ReceiptSchema>;
  try {
    const response = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_getTransactionReceipt",
        params: [txHash],
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw invalid;
    receipt = z.object({ result: ReceiptSchema }).parse(await response.json()).result;
  } catch {
    throw invalid;
  }

  const account = `0x${walletAddress.slice(2).padStart(64, "0")}`;

  // One transaction can collect interest more than once. The collections of this amount are told
  // apart by nothing else, so they must agree on the fee.
  const fees = new Set(
    receipt.logs
      .filter(
        ({ address, topics, data }) =>
          address === module &&
          topics.length === 2 &&
          topics[0] === INTEREST_COLLECTED &&
          topics[1] === account &&
          /^0x[0-9a-f]{128}$/i.test(data) &&
          BigInt(data.slice(0, 66)) === amount,
      )
      .map(({ data }) => BigInt(`0x${data.slice(66)}`)),
  );
  const [fee] = fees;

  if (receipt.transactionHash !== txHash || fees.size !== 1 || fee === undefined || fee > amount) {
    throw invalid;
  }

  return fee;
};
