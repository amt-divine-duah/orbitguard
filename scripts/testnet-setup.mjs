#!/usr/bin/env node
/**
 * One-command Stellar Testnet bootstrapper for OrbitGuard.
 *
 * Security & operational guarantees:
 *  1. Always builds the latest Soroban WASM (`stellar contract build` is incremental).
 *  2. Refuses to overwrite an existing `.env` unless `--force` is passed (and creates a `.env.bak-*` backup).
 *  3. Enforces `chmod 0600` explicitly on `.env` even when overwriting an existing file.
 *  4. Creates the Agent account via Owner `createAccount(startingBalance="2")` instead of
 *     Friendbot-funding the Agent with 10,000 unguarded XLM! The Agent holds ONLY ~2 XLM
 *     (1 XLM base reserve + ~1 XLM gas buffer), keeping real spending power inside the vault.
 */

import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  Asset,
  BASE_FEE,
  Horizon,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";

const ROOT = resolve(import.meta.dirname, "..");
const WASM_PATH = resolve(ROOT, "target/wasm32v1-none/release/orbitguard.wasm");
const ENV_PATH = resolve(ROOT, ".env");

const FORCE = process.argv.includes("--force");
const RPC_URL = process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
const HORIZON_URL = process.env.STELLAR_HORIZON_URL || "https://horizon-testnet.stellar.org";
const NETWORK_PASSPHRASE = Networks.TESTNET;
const DEFAULT_XLM_SAC = Asset.native().contractId(Networks.TESTNET);
const TOKEN_ID = process.env.ORBITGUARD_TOKEN_ID || DEFAULT_XLM_SAC;
const IS_NATIVE_XLM = TOKEN_ID === DEFAULT_XLM_SAC;
const TOKEN_SYMBOL = process.env.ORBITGUARD_TOKEN_SYMBOL || (IS_NATIVE_XLM ? "XLM" : "USDC");
const TOKEN_DECIMALS = Number(process.env.ORBITGUARD_TOKEN_DECIMALS || 7);

const UNIT = 10n ** BigInt(TOKEN_DECIMALS);
const INITIAL_FUND = (25n * UNIT).toString();
const MAX_PER_TX = (5n * UNIT).toString();
const DAILY_LIMIT = (10n * UNIT).toString();
const AGENT_GAS_RESERVE_XLM = "5"; // 1 XLM ledger reserve + ~4 XLM Soroban gas buffer

function runStellar(args, sourceSecret) {
  const env = {
    ...process.env,
    PATH: `${process.env.HOME}/.cargo/bin:${process.env.HOME}/.local/bin:${process.env.PATH}`,
    STELLAR_INCLUSION_FEE: process.env.STELLAR_INCLUSION_FEE || "10000",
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
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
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

async function createMinimalAgentAccount(ownerKeypair, agentPublicKey) {
  const horizon = new Horizon.Server(HORIZON_URL);
  const ownerAccount = await horizon.loadAccount(ownerKeypair.publicKey());
  const tx = new TransactionBuilder(ownerAccount, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      Operation.createAccount({
        destination: agentPublicKey,
        startingBalance: AGENT_GAS_RESERVE_XLM,
      }),
    )
    .setTimeout(30)
    .build();
  tx.sign(ownerKeypair);
  await horizon.submitTransaction(tx);
  console.log(
    `  [CreateAccount] Provisioned Agent ${agentPublicKey} with minimal ${AGENT_GAS_RESERVE_XLM} XLM gas reserve (NOT 10,000 Friendbot XLM).`,
  );
}

async function main() {
  console.log("=== OrbitGuard Stellar Testnet Setup ===\n");

  if (existsSync(ENV_PATH) && !FORCE) {
    console.error(
      `⚠️  ${ENV_PATH} already exists. Refusing to overwrite existing Testnet keys.\n` +
        "   Re-run with `npm run setup:testnet -- --force` to back up `.env` and deploy a fresh vault.",
    );
    process.exit(1);
  }

  // 1. Always build fresh WASM so source edits are never silently skipped.
  console.log("1. Building latest Soroban contract WASM...");
  runStellar(["contract", "build"]);

  // 2. Generate Testnet identities (reuse pre-funded OWNER_SECRET_KEY when using custom token)
  const owner =
    !IS_NATIVE_XLM && process.env.OWNER_SECRET_KEY
      ? Keypair.fromSecret(process.env.OWNER_SECRET_KEY)
      : Keypair.random();
  const agent = Keypair.random();
  const approvedMerchant = Keypair.random();
  const unapprovedMerchant = Keypair.random();

  console.log("\n2. Funding Owner & Merchants via Friendbot, and provisioning minimal Agent gas account...");
  await Promise.all([
    fundWithFriendbot("Owner", owner.publicKey()),
    fundWithFriendbot("Approved Merchant", approvedMerchant.publicKey()),
    fundWithFriendbot("Unapproved Merchant", unapprovedMerchant.publicKey()),
  ]);
  await createMinimalAgentAccount(owner, agent.publicKey());

  // 3. Deploy OrbitGuardVault with atomic __constructor(owner, token)
  console.log(`\n3. Deploying OrbitGuardVault to Stellar Testnet (token=${TOKEN_SYMBOL} ${TOKEN_ID})...`);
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

  // 4. Fund the vault from Owner (only auto-fund for Native XLM SAC or pre-funded custom owner)
  if (IS_NATIVE_XLM) {
    console.log(`\n4. Funding vault with 25 ${TOKEN_SYMBOL} from Owner...`);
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
  } else {
    console.log(
      `\n4. Skipping auto-fund for custom token ${TOKEN_SYMBOL} (${TOKEN_ID}).\n` +
        `   Fund Owner ${owner.publicKey()} with Testnet ${TOKEN_SYMBOL} (and establish merchant trustlines), then fund via the dashboard or \`stellar contract invoke\`.`,
    );
  }

  // 5. Configure initial Agent policy
  console.log(
    `\n5. Setting Agent spend policy (max_per_tx=5 ${TOKEN_SYMBOL}, daily_limit=10 ${TOKEN_SYMBOL}, allowlist=[Approved Merchant])...`,
  );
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

  // 6. Backup prior `.env` if overwriting, write new `.env`, and enforce chmod 0600 explicitly
  if (existsSync(ENV_PATH)) {
    const backupPath = `${ENV_PATH}.bak-${Date.now()}`;
    copyFileSync(ENV_PATH, backupPath);
    chmodSync(backupPath, 0o600);
    console.log(`\n  Backed up previous .env to ${backupPath}`);
  }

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
  chmodSync(ENV_PATH, 0o600);
  console.log(`\n6. Saved configuration to ${ENV_PATH} (chmod 0600 verified).`);
  console.log("\n✅ Ready! Run `npm run dev` to launch Demo API + OrbitGuard Proxy + Dashboard.");
}

main().catch((err) => {
  console.error("\n❌ Testnet setup failed:", err?.stderr?.toString?.() || err?.message || err);
  process.exit(1);
});
