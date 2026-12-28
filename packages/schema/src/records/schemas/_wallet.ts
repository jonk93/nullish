import * as z from "zod";
import { EVM_ADDRESS, WALLET_CHAIN_IDS, ZERO_ADDRESS } from "../../db/constants/wallets";

export const EvmAddressSchema = z
  .string()
  .toLowerCase()
  .regex(EVM_ADDRESS)
  .describe("Address of an EVM wallet, 0x followed by 40 hexadecimal characters");

export const TxHashSchema = z
  .string()
  .toLowerCase()
  .regex(/^0x[0-9a-f]{64}$/);

export const WalletAddressSchema = EvmAddressSchema.refine(
  (address) => address !== ZERO_ADDRESS,
  "A wallet cannot use the zero address",
);

export const WalletChainIdSchema = z
  .literal(WALLET_CHAIN_IDS)
  .describe("EIP-155 ID of the chain of the wallet, e.g. 1 for Ethereum");
