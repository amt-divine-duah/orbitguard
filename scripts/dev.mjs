#!/usr/bin/env node
/**
 * One-command least-privilege launcher for OrbitGuard:
 *   - @orbitguard/demo-api  (http://127.0.0.1:4020) — receives ONLY public keys & contract/token IDs
 *   - @orbitguard/proxy     (http://127.0.0.1:4021) — authenticated with ephemeral session Bearer token
 *   - @orbitguard/dashboard (http://127.0.0.1:5173) — receives ONLY ports + Bearer token (zero Stellar keys)
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const ENV_PATH = resolve(ROOT, ".env");

if (existsSync(ENV_PATH)) {
  process.loadEnvFile(ENV_PATH);
}

if (!process.env.ORBITGUARD_CONTRACT_ID) {
  console.error(
    "⚠️  ORBITGUARD_CONTRACT_ID is not set in `.env`.\n" +
      "   Run `npm run setup:testnet` first to deploy and fund your Testnet vault.",
  );
  process.exit(1);
}

// Ephemeral per-session control token shared ONLY between proxy server and Vite's dev proxy.
const controlToken = process.env.ORBITGUARD_CONTROL_TOKEN || randomBytes(24).toString("hex");
const baseEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  NODE_ENV: process.env.NODE_ENV ?? "development",
};

const demoApiPort = process.env.DEMO_API_PORT || "4020";
const proxyPort = process.env.PROXY_PORT || "4021";
const dashboardPort = process.env.DASHBOARD_PORT || "5173";

const demoApiEnv = {
  ...baseEnv,
  DEMO_API_PORT: demoApiPort,
  STELLAR_RPC_URL: process.env.STELLAR_RPC_URL,
  ORBITGUARD_CONTRACT_ID: process.env.ORBITGUARD_CONTRACT_ID,
  ORBITGUARD_TOKEN_ID: process.env.ORBITGUARD_TOKEN_ID,
  ORBITGUARD_TOKEN_SYMBOL: process.env.ORBITGUARD_TOKEN_SYMBOL,
  ORBITGUARD_TOKEN_DECIMALS: process.env.ORBITGUARD_TOKEN_DECIMALS,
  APPROVED_MERCHANT_PUBLIC_KEY: process.env.APPROVED_MERCHANT_PUBLIC_KEY,
  UNAPPROVED_MERCHANT_PUBLIC_KEY: process.env.UNAPPROVED_MERCHANT_PUBLIC_KEY,
};

const proxyEnv = {
  ...demoApiEnv,
  STELLAR_NETWORK: process.env.STELLAR_NETWORK,
  STELLAR_NETWORK_PASSPHRASE: process.env.STELLAR_NETWORK_PASSPHRASE,
  OWNER_PUBLIC_KEY: process.env.OWNER_PUBLIC_KEY,
  OWNER_SECRET_KEY: process.env.OWNER_SECRET_KEY,
  AGENT_PUBLIC_KEY: process.env.AGENT_PUBLIC_KEY,
  AGENT_SECRET_KEY: process.env.AGENT_SECRET_KEY,
  PROXY_PORT: proxyPort,
  DASHBOARD_PORT: dashboardPort,
  ORBITGUARD_CONTROL_TOKEN: controlToken,
};

const dashboardEnv = {
  ...baseEnv,
  PROXY_PORT: proxyPort,
  DASHBOARD_PORT: dashboardPort,
  ORBITGUARD_CONTROL_TOKEN: controlToken,
};

const viteBin = resolve(ROOT, "node_modules/vite/bin/vite.js");
const services = [
  { name: "demo-api", cmd: process.execPath, args: ["packages/demo-api/src/index.ts"], cwd: ROOT, env: demoApiEnv },
  { name: "proxy", cmd: process.execPath, args: ["packages/proxy/src/server.ts"], cwd: ROOT, env: proxyEnv },
  { name: "dashboard", cmd: process.execPath, args: [viteBin], cwd: resolve(ROOT, "apps/dashboard"), env: dashboardEnv },
];

const children = [];
let shuttingDown = false;

function shutdown(signal, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    if (!child.killed) child.kill(signal);
  }
  setTimeout(() => process.exit(exitCode), 200).unref();
}

process.on("SIGINT", () => shutdown("SIGINT", 0));
process.on("SIGTERM", () => shutdown("SIGTERM", 0));

console.log("🚀 Launching OrbitGuard stack (least-privilege env isolation)...\n");
console.log(`  Contract:  ${process.env.ORBITGUARD_CONTRACT_ID}`);
console.log(`  Demo API:  http://127.0.0.1:${demoApiPort} (no secret keys in env)`);
console.log(`  Proxy API: http://127.0.0.1:${proxyPort} (Bearer auth + Host/Origin checks)`);
console.log(`  Dashboard: http://127.0.0.1:${dashboardPort} (no secret keys in env)\n`);

for (const svc of services) {
  const child = spawn(svc.cmd, svc.args, {
    cwd: svc.cwd,
    env: svc.env,
    stdio: "inherit",
  });
  child.on("exit", (code, signal) => {
    if (!shuttingDown) {
      console.error(`\n[${svc.name}] exited unexpectedly (code=${code}, signal=${signal}). Stopping stack.`);
      shutdown("SIGTERM", code || 1);
    }
  });
  children.push(child);
}
