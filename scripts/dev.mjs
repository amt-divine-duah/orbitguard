#!/usr/bin/env node
/**
 * One-command launcher for OrbitGuard:
 *   - @orbitguard/demo-api  (http://127.0.0.1:4020)
 *   - @orbitguard/proxy     (http://127.0.0.1:4021)
 *   - @orbitguard/dashboard (http://127.0.0.1:5173)
 *
 * Loads `.env` from the repository root automatically (zero external dependencies).
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const ENV_PATH = resolve(ROOT, ".env");

function loadEnvFile(filePath) {
  if (!existsSync(filePath)) return {};
  const out = {};
  for (const rawLine of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (!(key in process.env)) {
      out[key] = val;
    }
  }
  return out;
}

const env = { ...process.env, ...loadEnvFile(ENV_PATH) };

if (!env.ORBITGUARD_CONTRACT_ID) {
  console.error(
    "⚠️  ORBITGUARD_CONTRACT_ID is not set in `.env`.\n" +
      "   Run `npm run setup:testnet` first to deploy and fund your Testnet vault.",
  );
  process.exit(1);
}

const services = [
  { name: "demo-api", cmd: "node", args: ["packages/demo-api/src/index.ts"] },
  { name: "proxy", cmd: "node", args: ["packages/proxy/src/index.ts"] },
  {
    name: "dashboard",
    cmd: "npm",
    args: ["run", "dev", "--workspace=@orbitguard/dashboard"],
  },
];

const children = [];

function shutdown(signal) {
  for (const child of children) {
    if (!child.killed) child.kill(signal);
  }
}

process.on("SIGINT", () => {
  shutdown("SIGINT");
  process.exit(0);
});
process.on("SIGTERM", () => {
  shutdown("SIGTERM");
  process.exit(0);
});

console.log("🚀 Launching OrbitGuard stack...\n");
console.log(`  Contract:  ${env.ORBITGUARD_CONTRACT_ID}`);
console.log(`  Demo API:  http://127.0.0.1:${env.DEMO_API_PORT || 4020}`);
console.log(`  Proxy API: http://127.0.0.1:${env.PROXY_PORT || 4021}`);
console.log(`  Dashboard: http://127.0.0.1:${env.DASHBOARD_PORT || 5173}\n`);

for (const svc of services) {
  const child = spawn(svc.cmd, svc.args, {
    cwd: ROOT,
    env,
    stdio: "inherit",
  });
  child.on("exit", (code) => {
    if (code && code !== 0) {
      console.error(`[${svc.name}] exited with code ${code}`);
    }
  });
  children.push(child);
}
