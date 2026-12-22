import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Asset, Networks } from "@stellar/stellar-sdk";

const MAX_I128 = (1n << 127n) - 1n;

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
  dashboardPort: number;
  controlToken: string;
}

export function loadRootEnvIfNeeded(): void {
  const envPath = resolve(import.meta.dirname, "../../../.env");
  if (!process.env.ORBITGUARD_CONTRACT_ID && existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }
}

export function loadServerConfig(): OrbitGuardEnvConfig {
  loadRootEnvIfNeeded();
  const demoApiPort = Number(process.env.DEMO_API_PORT ?? 4020);
  const dashboardPort = Number(process.env.DASHBOARD_PORT ?? 5173);
  return {
    network: process.env.STELLAR_NETWORK ?? "testnet",
    rpcUrl: process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org",
    networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE ?? Networks.TESTNET,
    contractId: (process.env.ORBITGUARD_CONTRACT_ID ?? "").trim(),
    tokenId: (
      process.env.ORBITGUARD_TOKEN_ID ?? Asset.native().contractId(Networks.TESTNET)
    ).trim(),
    tokenSymbol: process.env.ORBITGUARD_TOKEN_SYMBOL ?? "XLM",
    tokenDecimals: Number(process.env.ORBITGUARD_TOKEN_DECIMALS ?? 7),
    ownerPublicKey: (process.env.OWNER_PUBLIC_KEY ?? "").trim(),
    ownerSecretKey: (process.env.OWNER_SECRET_KEY ?? "").trim(),
    agentPublicKey: (process.env.AGENT_PUBLIC_KEY ?? "").trim(),
    agentSecretKey: (process.env.AGENT_SECRET_KEY ?? "").trim(),
    approvedMerchantPublicKey: (process.env.APPROVED_MERCHANT_PUBLIC_KEY ?? "").trim(),
    unapprovedMerchantPublicKey: (process.env.UNAPPROVED_MERCHANT_PUBLIC_KEY ?? "").trim(),
    demoApiUrl: process.env.DEMO_API_URL ?? `http://127.0.0.1:${demoApiPort}`,
    proxyPort: Number(process.env.PROXY_PORT ?? 4021),
    dashboardPort,
    controlToken: (process.env.ORBITGUARD_CONTROL_TOKEN ?? "").trim(),
  };
}

/**
 * Formats smallest-unit token amounts preserving ALL non-zero fractional precision
 * (minimum 2 decimal places when `decimals >= 2`, no trailing dot when `decimals === 0`).
 */
export function formatTokenAmount(stroops: bigint | string | number, decimals = 7): string {
  const value = BigInt(stroops);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const sign = negative ? "-" : "";

  if (decimals <= 0) {
    return `${sign}${abs.toString()}`;
  }

  const divisor = 10n ** BigInt(decimals);
  const whole = abs / divisor;
  const rawFrac = (abs % divisor).toString().padStart(decimals, "0");
  const trimmed = rawFrac.replace(/0+$/, "");
  const minDigits = Math.min(2, decimals);
  const frac = trimmed.length < minDigits ? rawFrac.slice(0, minDigits) : trimmed;
  return `${sign}${whole.toString()}.${frac}`;
}

/**
 * Strictly parses a human-readable positive decimal token amount into `i128` stroops.
 * Rejects excess fractional digits, non-positive values, and values exceeding `i128::MAX`.
 */
export function parseTokenToStroops(amount: string | number, decimals = 7): bigint {
  const str = String(amount).trim();
  if (!/^\d+(\.\d+)?$/.test(str)) {
    throw new Error(`Invalid token amount: "${amount}"`);
  }
  const [wholePart, fracPart = ""] = str.split(".");
  if (fracPart.length > decimals) {
    throw new Error(`Amount "${amount}" exceeds maximum precision of ${decimals} decimal places`);
  }
  const paddedFrac = fracPart.padEnd(decimals, "0");
  const result = BigInt(wholePart) * 10n ** BigInt(decimals) + BigInt(paddedFrac || "0");
  if (result <= 0n) {
    throw new Error(`Token amount must be strictly positive`);
  }
  if (result > MAX_I128) {
    throw new Error(`Token amount exceeds i128::MAX`);
  }
  return result;
}

function explorerNetworkSlug(network: string): "public" | "testnet" {
  return network === "mainnet" || network === "public" ? "public" : "testnet";
}

export function stellarExpertTxUrl(txHash: string, network = "testnet"): string {
  return `https://stellar.expert/explorer/${explorerNetworkSlug(network)}/tx/${txHash}`;
}

export function stellarExpertContractUrl(contractId: string, network = "testnet"): string {
  return `https://stellar.expert/explorer/${explorerNetworkSlug(network)}/contract/${contractId}`;
}
