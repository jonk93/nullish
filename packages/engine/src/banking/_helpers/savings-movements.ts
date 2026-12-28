import { CryptoHasher as BunCryptoHasher } from "bun";
import { isNullish } from "@usenullish/nullish-common";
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

export const toSavingsMovements = async ({
  chainId,
  walletAddress,
  from,
  activities,
}: {
  chainId: WalletChainId;
  walletAddress: string;
  from: number;
  activities: FrankencoinSavingsActivity[];
}): Promise<WalletMovement[]> => {
  const history = activities.toSorted(
    (a, b) =>
      Number(a.created - b.created) ||
      a.module.localeCompare(b.module) ||
      Number(a.count - b.count),
  );
  const balances = new Map<string, bigint>();
  const movements: WalletMovement[] = [];
  let total = 0n;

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

    let amount = gross;
    if (kind === "InterestCollected" && module !== SAVINGS_V2) {
      const rpcUrl = envFrankencoinRpcUrl(chainId);
      if (isNullish(rpcUrl)) {
        throw new WalletUnbalancedError(
          `Configure NULLISH_FRANKENCOIN_RPC_URL_${chainId} to verify savings referral fees`,
        );
      }
      amount -= await readReferralFee({ rpcUrl, walletAddress, activity });
    }

    total += amount;
    if (amount === 0n || created < BigInt(from)) {
      continue;
    }
    movements.push({
      walletEvent: kind,
      bankReference: txHash,
      dedupeHash: new BunCryptoHasher("sha256")
        .update(JSON.stringify([chainId, "savings", module, `${count}`]))
        .digest("hex"),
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
