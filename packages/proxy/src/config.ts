import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Asset, Networks } from "@stellar/stellar-sdk";

export interface OrbitGuardEnvConfig {
  network: string;
  rpcUrl: string;
  networkPassphrase: string;
  contractId: string;
  tokenId: string;
  tokenSymbol: string;
  tokenDecimals: number;
  ownerPublicKey: string;
  ownerSecretKey: string;
  agentPublicKey: string;
  agentSecretKey: string;
  approvedMerchantPublicKey: string;
  unapprovedMerchantPublicKey: string;
  demoApiUrl: string;
  proxyPort: number;
}

export function loadRootEnv(): void {
  const envPath = resolve(import.meta.dirname, "../../../.env");
  if (!existsSync(envPath)) return;
  for (const rawLine of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

export function loadConfig(): OrbitGuardEnvConfig {
  loadRootEnv();
  const demoApiPort = Number(process.env.DEMO_API_PORT ?? 4020);
  return {
    network: process.env.STELLAR_NETWORK ?? "testnet",
    rpcUrl: process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org",
    networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE ?? Networks.TESTNET,
    contractId: process.env.ORBITGUARD_CONTRACT_ID ?? "",
    tokenId: process.env.ORBITGUARD_TOKEN_ID ?? Asset.native().contractId(Networks.TESTNET),
    tokenSymbol: process.env.ORBITGUARD_TOKEN_SYMBOL ?? "XLM",
    tokenDecimals: Number(process.env.ORBITGUARD_TOKEN_DECIMALS ?? 7),
    ownerPublicKey: process.env.OWNER_PUBLIC_KEY ?? "",
    ownerSecretKey: process.env.OWNER_SECRET_KEY ?? "",
    agentPublicKey: process.env.AGENT_PUBLIC_KEY ?? "",
    agentSecretKey: process.env.AGENT_SECRET_KEY ?? "",
    approvedMerchantPublicKey: process.env.APPROVED_MERCHANT_PUBLIC_KEY ?? "",
    unapprovedMerchantPublicKey: process.env.UNAPPROVED_MERCHANT_PUBLIC_KEY ?? "",
    demoApiUrl: process.env.DEMO_API_URL ?? `http://127.0.0.1:${demoApiPort}`,
    proxyPort: Number(process.env.PROXY_PORT ?? 4021),
  };
}

export function formatTokenAmount(stroops: bigint | string | number, decimals = 7): string {
  const value = BigInt(stroops);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const divisor = 10n ** BigInt(decimals);
  const whole = abs / divisor;
  const frac = (abs % divisor).toString().padStart(decimals, "0").slice(0, 2);
  return `${negative ? "-" : ""}${whole}.${frac}`;
}

export function parseTokenToStroops(amount: string | number, decimals = 7): bigint {
  const str = String(amount).trim();
  if (!/^\d+(\.\d+)?$/.test(str)) {
    throw new Error(`Invalid token amount: "${amount}"`);
  }
  const [wholePart, fracPart = ""] = str.split(".");
  const paddedFrac = fracPart.slice(0, decimals).padEnd(decimals, "0");
  return BigInt(wholePart) * 10n ** BigInt(decimals) + BigInt(paddedFrac);
}

export function stellarExpertTxUrl(txHash: string): string {
  return `https://stellar.expert/explorer/testnet/tx/${txHash}`;
}

export function stellarExpertContractUrl(contractId: string): string {
  return `https://stellar.expert/explorer/testnet/contract/${contractId}`;
}
