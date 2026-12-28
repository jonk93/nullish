import { CryptoHasher as BunCryptoHasher } from "bun";
import { isNullish, nonNullish } from "@usenullish/nullish-common";
import { EngineError } from "../../errors";
import { envFrankencoinRpcUrl } from "@usenullish/nullish-env";
import { isSavingsModule, SAVINGS_V2, type WalletChainId } from "@usenullish/nullish-schema/db";
import type { FrankencoinSavingsActivity } from "./frankencoin";
import { type WalletMovement, WalletUnbalancedError, toUtcDate } from "./wallet-movements";
import { readReferralFee } from "./savings-receipt";

const SAVINGS_DESCRIPTIONS: Record<FrankencoinSavingsActivity["kind"], string> = {
  Saved: "Frankencoin Savings: deposit",
  InterestCollected: "Frankencoin Savings: interest",
  Withdrawn: "Frankencoin Savings: withdrawal",
};

class WalletSavingsRpcRequiredError extends EngineError {}

export const savingsDedupeHash = ({
  chainId,
  module,
  count,
}: { chainId: WalletChainId } & Pick<FrankencoinSavingsActivity, "module" | "count">): string =>
  new BunCryptoHasher("sha256")
    .update(JSON.stringify([chainId, "savings", module, `${count}`]))
    .digest("hex");

// What the previous syncs imported: the balance they ended with and, by dedupe hash, the amounts of
// the movements imported since `from`. It spares reading the fee of every past interest again.
export interface SavingsResume {
  balance: bigint;
  imported: ReadonlyMap<string, bigint>;
}

export const toSavingsMovements = async ({
  chainId,
  walletAddress,
  from,
  activities,
  resume,
}: {
  chainId: WalletChainId;
  walletAddress: string;
  from: number;
  activities: FrankencoinSavingsActivity[];
  resume?: SavingsResume;
}): Promise<WalletMovement[]> => {
  const history = activities.toSorted(
    (a, b) =>
      Number(a.created - b.created) ||
      a.module.localeCompare(b.module) ||
      Number(a.count - b.count),
  );
  const balances = new Map<string, bigint>();
  const movements: WalletMovement[] = [];
  // With a previous sync, the balance at `from` is what that sync ended with, less what it imported
  // since `from`.
  let total = isNullish(resume)
    ? 0n
    : resume.balance - [...resume.imported.values()].reduce((sum, amount) => sum + amount, 0n);

  for (const activity of history) {
    const { module, txHash, created, count, kind, amount: value, balance } = activity;
    if (!isSavingsModule({ chainId, address: module })) {
      throw new WalletUnbalancedError("Unrecognized Frankencoin savings module");
    }

    // Ponder's activity and running balance are both gross. The contract credits only the net.
    const gross = kind === "Withdrawn" ? -value : value;
    if ((balances.get(module) ?? 0n) + gross !== balance) {
      throw new WalletUnbalancedError(
        "The savings of the wallet do not add up to their balance, nothing was imported",
      );
    }
    balances.set(module, balance);

    const recent = created >= BigInt(from);
    if (nonNullish(resume) && !recent) {
      continue;
    }

    const dedupeHash = savingsDedupeHash({ chainId, module, count });
    const known = resume?.imported.get(dedupeHash);

    let amount = known ?? gross;
    if (isNullish(known) && kind === "InterestCollected" && module !== SAVINGS_V2) {
      const rpcUrl = envFrankencoinRpcUrl(chainId);
      if (isNullish(rpcUrl)) {
        throw new WalletSavingsRpcRequiredError(
          `Configure NULLISH_FRANKENCOIN_RPC_URL_${chainId} to verify savings referral fees`,
        );
      }
      amount -= await readReferralFee({ rpcUrl, walletAddress, activity });
    }

    total += amount;
    if (amount === 0n || !recent) {
      continue;
    }
    movements.push({
      walletEvent: kind,
      bankReference: txHash,
      dedupeHash,
      bookedOn: toUtcDate(created),
      amount,
      balance: total,
      counterpartyName: module,
      creditorReference: null,
      description: SAVINGS_DESCRIPTIONS[kind],
    });
  }
  return movements;
};
