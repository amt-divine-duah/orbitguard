#!/usr/bin/env node
/**
 * One-command Stellar Testnet bootstrapper for OrbitGuard.
 *
 * What this script does:
 *  1. Generates 4 Testnet accounts (Owner, Agent, Approved Merchant, Unapproved Merchant).
 *  2. Funds all 4 via Stellar Testnet Friendbot (10,000 Testnet XLM each).
 *  3. Deploys `target/wasm32v1-none/release/orbitguard.wasm` to Stellar Testnet with
 *     atomic `__constructor(owner, token)` using Native XLM SEP-41 SAC (or ORBITGUARD_TOKEN_ID).
 *  4. Calls `fund(25 XLM)` from Owner to fund the vault.
 *  5. Calls `set_policy(agent, max_per_tx=5 XLM, daily_limit=10 XLM, allowed=[approved], active=true)`.
 *  6. Writes `.env` (gitignored) so `npm run dev` connects immediately to your live Testnet vault.
 */

import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Asset, Keypair, Networks } from "@stellar/stellar-sdk";

const ROOT = resolve(import.meta.dirname, "..");
const WASM_PATH = resolve(ROOT, "target/wasm32v1-none/release/orbitguard.wasm");
const ENV_PATH = resolve(ROOT, ".env");

const RPC_URL = process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
const NETWORK_PASSPHRASE = Networks.TESTNET;
const DEFAULT_XLM_SAC = Asset.native().contractId(Networks.TESTNET);
const TOKEN_ID = process.env.ORBITGUARD_TOKEN_ID || DEFAULT_XLM_SAC;
const TOKEN_SYMBOL = process.env.ORBITGUARD_TOKEN_SYMBOL || (TOKEN_ID === DEFAULT_XLM_SAC ? "XLM" : "USDC");
const TOKEN_DECIMALS = Number(process.env.ORBITGUARD_TOKEN_DECIMALS || 7);

// Initial vault funding and guardrails (7 decimals: 10_000_000 = 1 token)
const UNIT = 10n ** BigInt(TOKEN_DECIMALS);
const INITIAL_FUND = (25n * UNIT).toString();     // 25 XLM
const MAX_PER_TX = (5n * UNIT).toString();        // 5 XLM max per single tx
const DAILY_LIMIT = (10n * UNIT).toString();      // 10 XLM rolling 24h cap

function runStellar(args, sourceSecret) {
  const env = {
    ...process.env,
    PATH: `${process.env.HOME}/.cargo/bin:${process.env.HOME}/.local/bin:${process.env.PATH}`,
  };
  if (sourceSecret) {
    env.STELLAR_ACCOUNT = sourceSecret;
  }
  return execFileSync("stellar", args, {
    cwd: ROOT,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function fundWithFriendbot(label, publicKey) {
  const url = `https://friendbot.stellar.org/?addr=${encodeURIComponent(publicKey)}`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(url);
    if (res.ok) {
      console.log(`  [Friendbot] Funded ${label}: ${publicKey}`);
      return;
    }
    const text = await res.text();
    if (text.includes("createAccountAlreadyExist")) {
      console.log(`  [Friendbot] Already funded ${label}: ${publicKey}`);
      return;
    }
    if (attempt === 3) {
      throw new Error(`Friendbot failed for ${label} (${res.status}): ${text}`);
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
}

async function main() {
  console.log("=== OrbitGuard Stellar Testnet Setup ===\n");

  if (!existsSync(WASM_PATH)) {
    console.log("WASM artifact not found; running `stellar contract build`...");
    runStellar(["contract", "build"]);
  }

  // 1. Generate fresh Testnet keypairs
  const owner = Keypair.random();
  const agent = Keypair.random();
  const approvedMerchant = Keypair.random();
  const unapprovedMerchant = Keypair.random();

  console.log("1. Funding 4 Testnet accounts via Friendbot...");
  await Promise.all([
    fundWithFriendbot("Owner", owner.publicKey()),
    fundWithFriendbot("Agent", agent.publicKey()),
    fundWithFriendbot("Approved Merchant", approvedMerchant.publicKey()),
    fundWithFriendbot("Unapproved Merchant", unapprovedMerchant.publicKey()),
  ]);

  // 2. Deploy OrbitGuardVault with atomic __constructor(owner, token)
  console.log(`\n2. Deploying OrbitGuardVault to Stellar Testnet (token=${TOKEN_SYMBOL} ${TOKEN_ID})...`);
  const contractId = runStellar(
    [
      "contract",
      "deploy",
      "--wasm",
      WASM_PATH,
      "--rpc-url",
      RPC_URL,
      "--network-passphrase",
      NETWORK_PASSPHRASE,
      "--",
      "--owner",
      owner.publicKey(),
      "--token",
      TOKEN_ID,
    ],
    owner.secret(),
  );
  console.log(`  Contract deployed: ${contractId}`);
  console.log(`  Stellar Expert:    https://stellar.expert/explorer/testnet/contract/${contractId}`);

  // 3. Fund the vault from Owner (25 XLM)
  console.log(`\n3. Funding vault with 25 ${TOKEN_SYMBOL} from Owner...`);
  const fundOut = runStellar(
    [
      "contract",
      "invoke",
      "--id",
      contractId,
      "--rpc-url",
      RPC_URL,
      "--network-passphrase",
      NETWORK_PASSPHRASE,
      "--",
      "fund",
      "--amount",
      INITIAL_FUND,
    ],
    owner.secret(),
  );
  console.log(`  Vault balance (stroops): ${fundOut}`);

  // 4. Configure initial Agent policy
  console.log(`\n4. Setting Agent spend policy (max_per_tx=5 ${TOKEN_SYMBOL}, daily_limit=10 ${TOKEN_SYMBOL}, allowlist=[Approved Merchant])...`);
  runStellar(
    [
      "contract",
      "invoke",
      "--id",
      contractId,
      "--rpc-url",
      RPC_URL,
      "--network-passphrase",
      NETWORK_PASSPHRASE,
      "--",
      "set_policy",
      "--agent",
      agent.publicKey(),
      "--max-per-tx",
      MAX_PER_TX,
      "--daily-limit",
      DAILY_LIMIT,
      "--allowed-merchants",
      JSON.stringify([approvedMerchant.publicKey()]),
      "--active",
    ],
    owner.secret(),
  );
  console.log("  Agent policy active on-chain.");

  // 5. Write .env
  const envContents = [
    "# Generated by `npm run setup:testnet` — DO NOT COMMIT",
    "STELLAR_NETWORK=testnet",
    `STELLAR_RPC_URL=${RPC_URL}`,
    `STELLAR_NETWORK_PASSPHRASE=${NETWORK_PASSPHRASE}`,
    `ORBITGUARD_CONTRACT_ID=${contractId}`,
    `ORBITGUARD_TOKEN_ID=${TOKEN_ID}`,
    `ORBITGUARD_TOKEN_SYMBOL=${TOKEN_SYMBOL}`,
    `ORBITGUARD_TOKEN_DECIMALS=${TOKEN_DECIMALS}`,
    `OWNER_PUBLIC_KEY=${owner.publicKey()}`,
    `OWNER_SECRET_KEY=${owner.secret()}`,
    `AGENT_PUBLIC_KEY=${agent.publicKey()}`,
    `AGENT_SECRET_KEY=${agent.secret()}`,
    `APPROVED_MERCHANT_PUBLIC_KEY=${approvedMerchant.publicKey()}`,
    `UNAPPROVED_MERCHANT_PUBLIC_KEY=${unapprovedMerchant.publicKey()}`,
    "DEMO_API_PORT=4020",
    "PROXY_PORT=4021",
    "DASHBOARD_PORT=5173",
    "",
  ].join("\n");

  writeFileSync(ENV_PATH, envContents, { mode: 0o600 });
  console.log(`\n5. Saved configuration to ${ENV_PATH} (chmod 600).`);
  console.log("\n✅ Ready! Run `npm run dev` to launch Demo API + OrbitGuard Proxy + Dashboard.");
}

main().catch((err) => {
  console.error("\n❌ Testnet setup failed:", err?.stderr?.toString?.() || err?.message || err);
  process.exit(1);
});
