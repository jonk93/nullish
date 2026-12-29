import { CryptoHasher as BunCryptoHasher } from "bun";
import { isEmptyString, type Nullable, type Option } from "@usenullish/nullish-common";
import { isSavingsModule, WALLET_CHAINS, type WalletChainId } from "@usenullish/nullish-schema/db";
import type { FrankencoinTransfer, FrankencoinTransferReference } from "./frankencoin";
import type { Records } from "@usenullish/nullish-schema/records";
import { EngineError } from "../../errors";

type Movement = Records["Banking"]["Movements"]["Select"];

type Wallet = Records["Core"]["BankRelations"]["Select"];

export const walletCounterparties = (wallets: Wallet[]) => {
  const owned = Map.groupBy(
    wallets,
    ({ walletChainId, walletAddress }) => `${walletChainId}/${walletAddress?.toLowerCase()}`,
  );
  return ({ chainId, address }: { chainId: Wallet["walletChainId"]; address: string }) => {
    const recipient = address.toLowerCase();
    return {
      savings: isSavingsModule({ chainId, address: recipient }),
      owned: owned.get(`${chainId}/${recipient}`),
    };
  };
};

export class WalletUnbalancedError extends EngineError {}

export type WalletMovement = Pick<
  Movement,
  "bankReference" | "dedupeHash" | "bookedOn" | "amount" | "counterpartyName" | "creditorReference"
> & { walletEvent: NonNullable<Movement["walletEvent"]>; balance: bigint; description?: string };

export const toUtcDate = (seconds: bigint): Date => {
  const date = new Date(Number(seconds) * 1000);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
};

const REFERENCE_MAX_LENGTH = 140;

export const toWalletMovements = ({
  chainId,
  walletAddress,
  transfers,
  references,
}: {
  chainId: WalletChainId;
  walletAddress: string;
  transfers: FrankencoinTransfer[];
  references: FrankencoinTransferReference[];
}): WalletMovement[] => {
  const referencesByTransfer = Map.groupBy(references, transferKey);
  const transfersByKey = Map.groupBy(transfers, transferKey);
  const occurrences = new Map<string, number>();

  return (
    transfers
      // A transfer of nothing or to oneself leaves the balance as it is. Transfers of nothing are
      // also a common scam, to get a look-alike address in the history of the wallet.
      .filter(({ from, to, amount }) => amount > 0n && from !== to)
      .map((transfer) => {
        const { txHash, created, from, to, amount, balanceFrom, balanceTo } = transfer;

        const key = transferKey(transfer);

        // One transaction can hold identical transfers, told apart by their order.
        const occurrence = (occurrences.get(key) ?? 0) + 1;
        occurrences.set(key, occurrence);

        const incoming = to === walletAddress;
        // Identical transfers can have a mixture of plain and referenced payments. There is no
        // log index to identify the referenced one when the counts differ.
        const candidates = referencesByTransfer.get(key);
        const reference =
          candidates?.length === transfersByKey.get(key)?.length
            ? candidates?.at(occurrence - 1)?.reference
            : undefined;

        return {
          walletEvent: "transfer" as const,
          bankReference: txHash,
          dedupeHash: new BunCryptoHasher("sha256")
            .update(JSON.stringify([chainId, WALLET_CHAINS[chainId].token, key, occurrence]))
            .digest("hex"),
          bookedOn: toUtcDate(created),
          amount: incoming ? amount : -amount,
          balance: incoming ? balanceTo : balanceFrom,
          counterpartyName: incoming ? from : to,
          creditorReference: sanitizeReference(reference),
        };
      })
  );
};

const transferKey = ({
  txHash,
  from,
  to,
  amount,
}: Pick<FrankencoinTransfer, "txHash" | "from" | "to" | "amount">): string =>
  [txHash, from, to, amount].join(":");

// Anyone can write anything in the reference of a transfer.
const sanitizeReference = (reference: Option<string>): Nullable<string> => {
  const text = reference?.replace(/\p{C}/gu, "").trim().slice(0, REFERENCE_MAX_LENGTH);

  return isEmptyString(text) ? null : text;
};
