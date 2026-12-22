import { Networks } from "@stellar/stellar-sdk";

export interface OrbitGuardConfig {
  networkPassphrase: string;
  rpcUrl: string;
  contractId: string;
}

export const DEFAULT_TESTNET_CONFIG: OrbitGuardConfig = {
  networkPassphrase: Networks.TESTNET,
  rpcUrl: "https://soroban-testnet.stellar.org",
  contractId: process.env.ORBITGUARD_CONTRACT_ID ?? "",
};

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log("@orbitguard/proxy ready", DEFAULT_TESTNET_CONFIG);
}
