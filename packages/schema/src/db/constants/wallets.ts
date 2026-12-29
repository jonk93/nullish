export const EVM_ADDRESS = /^0x[0-9a-f]{40}$/i;
export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export const WALLET_CURRENCY = "ZCHF";
export const WALLET_DECIMALS = 18;

// The transfer page of the Frankencoin app, which reads the recipient, the chain, the amount in the
// smallest unit and the reference from the URL, and sends the reference with the transfer.
// Source: https://github.com/Frankencoin-ZCHF/frankencoin-dapp (components/PageTransfer)
export const WALLET_PAY_URL = "https://app.frankencoin.com/transfer";

// The rate at which an exact payment is booked without asking, for the wallets which enable it.
export const WALLET_PARITY = { baseCurrency: "CHF", baseDecimals: 2, exchangeRate: 1 } as const;

// Both payment links and exact matching use unrounded amounts in the smallest token unit.
export const toWalletAmount = ({
  currency,
  amount,
}: {
  currency: string;
  amount: bigint;
}): bigint | undefined => {
  if (currency === WALLET_CURRENCY) {
    return amount;
  }

  return currency === WALLET_PARITY.baseCurrency
    ? amount * 10n ** BigInt(WALLET_DECIMALS - WALLET_PARITY.baseDecimals)
    : undefined;
};

const TOKEN_ON_BRIDGED_CHAINS = "0xd4dd9e2f021bb459d5a5f6c24c12fe09c5d45553";

// The chains Frankencoin is deployed on and its indexer covers, by EIP-155 ID, with the address of
// its token.
// Source: https://github.com/Frankencoin-ZCHF/Frankencoin/blob/main/exports/address.config.ts
export const WALLET_CHAINS = {
  1: {
    name: "Ethereum",
    explorer: "https://etherscan.io",
    token: "0xb58e61c3098d85632df34eecfb899a1ed80921cb",
  },
  10: {
    name: "Optimism",
    explorer: "https://optimistic.etherscan.io",
    token: TOKEN_ON_BRIDGED_CHAINS,
  },
  100: { name: "Gnosis", explorer: "https://gnosisscan.io", token: TOKEN_ON_BRIDGED_CHAINS },
  137: { name: "Polygon", explorer: "https://polygonscan.com", token: TOKEN_ON_BRIDGED_CHAINS },
  8453: { name: "Base", explorer: "https://basescan.org", token: TOKEN_ON_BRIDGED_CHAINS },
  42161: { name: "Arbitrum", explorer: "https://arbiscan.io", token: TOKEN_ON_BRIDGED_CHAINS },
} as const;

export const SAVINGS_V2 = "0x3bf301b0e2003e75a3e86ab82bd1eff6a9dfb2ae";

const SAVINGS_REFERRAL: Record<WalletChainId, string> = {
  1: "0x27d9ad987bde08a0d083ef7e0e4043c857a17b38",
  10: "0x6426324af1b14df3cd03b2d500529083c5ea61bc",
  100: "0xbf594d0fed79ae56d910cb01b5dd4f4c57b04402",
  137: "0xb519bae359727e69990c27241bef29b394a0acbd",
  8453: "0x6426324af1b14df3cd03b2d500529083c5ea61bc",
  42161: "0xb41715e54e9f0827821a149ae8ec1af70aa70180",
};

export type WalletChainId = keyof typeof WALLET_CHAINS;

export const WALLET_CHAIN_IDS = Object.keys(WALLET_CHAINS).map(Number) as WalletChainId[];

export const isWalletChainId = (chainId: number): chainId is WalletChainId =>
  chainId in WALLET_CHAINS;

interface WalletRelation {
  currency: string;
  walletSavings: boolean;
  walletAddress: string | null;
  walletChainId: number | null;
}

export const isPaymentWallet = <T extends WalletRelation>(
  relation: T,
): relation is T & { walletAddress: string; walletChainId: WalletChainId } =>
  relation.currency === WALLET_CURRENCY &&
  !relation.walletSavings &&
  relation.walletAddress !== null &&
  EVM_ADDRESS.test(relation.walletAddress) &&
  relation.walletAddress.toLowerCase() !== ZERO_ADDRESS &&
  relation.walletChainId !== null &&
  isWalletChainId(relation.walletChainId);

export const isPaymentAccount = (relation: WalletRelation & { iban: string | null }): boolean =>
  relation.iban !== null || isPaymentWallet(relation);

export const isSavingsModule = ({
  chainId,
  address,
}: {
  chainId: number | null;
  address: string;
}): boolean =>
  chainId !== null &&
  isWalletChainId(chainId) &&
  (SAVINGS_REFERRAL[chainId] === address || (chainId === 1 && address === SAVINGS_V2));
