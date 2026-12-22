import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  formatTokenAmount,
  loadConfig,
  parseTokenToStroops,
  stellarExpertContractUrl,
} from "./config.ts";
import { createOrbitGuardFetch, type FirewallAuditEvent } from "./fetch.ts";
import { OrbitGuardStellarClient } from "./stellar.ts";

export { createOrbitGuardFetch } from "./fetch.ts";
export { OrbitGuardStellarClient } from "./stellar.ts";
export { OrbitGuardBlockedError, parseContractError } from "./errors.ts";

const config = loadConfig();
const stellar = new OrbitGuardStellarClient(config);

const auditLog: FirewallAuditEvent[] = [];
const sseClients = new Set<ServerResponse>();
let demoRunning = false;

function broadcast(eventName: string, payload: unknown): void {
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(frame);
    } catch {
      sseClients.delete(client);
    }
  }
}

function recordEvent(event: FirewallAuditEvent): void {
  auditLog.unshift(event);
  if (auditLog.length > 100) auditLog.length = 100;
  broadcast("audit", event);
}

const guardedFetch = createOrbitGuardFetch({
  stellar,
  tokenSymbol: config.tokenSymbol,
  tokenDecimals: config.tokenDecimals,
  onEvent: (event) => {
    recordEvent(event);
  },
});

async function buildStateSnapshot() {
  const [vault, agent] = await Promise.all([
    stellar.getVaultInfo(),
    stellar.getAgentStatus(),
  ]);

  const approvedCount = auditLog.filter((e) => e.kind === "PAYMENT_APPROVED").length;
  const blockedCount = auditLog.filter((e) => e.kind === "PAYMENT_BLOCKED").length;

  return {
    network: config.network,
    rpcUrl: config.rpcUrl,
    contractId: config.contractId,
    contractExplorerUrl: stellarExpertContractUrl(config.contractId),
    token: {
      id: config.tokenId,
      symbol: config.tokenSymbol,
      decimals: config.tokenDecimals,
    },
    identities: {
      owner: config.ownerPublicKey,
      agent: config.agentPublicKey,
      knownMerchants: [
        {
          address: config.approvedMerchantPublicKey,
          name: "AlphaPulse Data API",
          endpoints: ["/api/market-sentiment (2.50)", "/api/deep-research (6.00)"],
        },
        {
          address: config.unapprovedMerchantPublicKey,
          name: "ShadyData Unverified Scraper",
          endpoints: ["/api/untrusted-scraper (2.50)"],
        },
      ],
    },
    vault: {
      ...vault,
      balanceDisplay: formatTokenAmount(vault.balance, config.tokenDecimals),
    },
    agent: {
      ...agent,
      spent24hDisplay: formatTokenAmount(agent.spent24h, config.tokenDecimals),
      remaining24hDisplay: formatTokenAmount(agent.remaining24h, config.tokenDecimals),
      totalSpentLifetimeDisplay: formatTokenAmount(agent.totalSpentLifetime, config.tokenDecimals),
      policy: {
        ...agent.policy,
        maxPerTxDisplay: formatTokenAmount(agent.policy.maxPerTx, config.tokenDecimals),
        dailyLimitDisplay: formatTokenAmount(agent.policy.dailyLimit, config.tokenDecimals),
      },
    },
    stats: {
      approvedCount,
      blockedCount,
      totalAttempts: approvedCount + blockedCount,
    },
    demoRunning,
    events: auditLog,
  };
}

async function broadcastState(): Promise<void> {
  try {
    const state = await buildStateSnapshot();
    broadcast("state", state);
  } catch (err) {
    console.error("[proxy] failed to broadcast state:", err);
  }
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  if (chunks.length === 0) return {} as T;
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(JSON.stringify(body, null, 2));
}

/**
 * Runs the 5-step live Stellar Testnet judge walkthrough (~25 seconds):
 *   1. Approved x402 call #1 (/api/market-sentiment, 2.5 XLM) -> APPROVED on Testnet
 *   2. Approved x402 call #2 (/api/market-sentiment, 2.5 XLM) -> APPROVED on Testnet
 *   3. Unapproved merchant call (/api/untrusted-scraper)      -> BLOCKED (#4 Allowlist)
 *   4. Over-per-tx-cap call (/api/deep-research, 6.0 XLM)     -> BLOCKED (#5 MaxPerTx)
 *   5. Engage on-chain Kill Switch + retry approved endpoint  -> BLOCKED (#3 AgentRevoked)
 */
async function runDemoAgentSequence(): Promise<void> {
  if (demoRunning) return;
  demoRunning = true;
  broadcast("demo", { running: true, step: 0, total: 5, message: "Starting OrbitGuard Demo Agent..." });

  try {
    // Ensure agent is active & default allowlist is clean before running the walkthrough
    const current = await stellar.getAgentStatus();
    if (!current.policy.active) {
      const t0 = Date.now();
      const tx = await stellar.reactivateAgent();
      recordEvent({
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        kind: "CONTROL_ACTION",
        status: "CONFIRMED",
        resource: "reactivate_agent()",
        txHash: tx.txHash,
        ledger: tx.ledger,
        stellarExpertUrl: tx.stellarExpertUrl,
        latencyMs: Date.now() - t0,
        reason: "Re-enabled agent on-chain before starting demo walkthrough",
      });
      await broadcastState();
    }

    // Step 1: Approved x402 call #1
    broadcast("demo", {
      running: true,
      step: 1,
      total: 5,
      message: "Step 1/5: Calling approved /api/market-sentiment (2.50 XLM)...",
    });
    await guardedFetch(`${config.demoApiUrl}/api/market-sentiment`);
    await broadcastState();

    // Step 2: Approved x402 call #2
    broadcast("demo", {
      running: true,
      step: 2,
      total: 5,
      message: "Step 2/5: Calling approved /api/market-sentiment again (2.50 XLM)...",
    });
    await guardedFetch(`${config.demoApiUrl}/api/market-sentiment`);
    await broadcastState();

    // Step 3: Unapproved merchant -> blocked by on-chain allowlist
    broadcast("demo", {
      running: true,
      step: 3,
      total: 5,
      message: "Step 3/5: Calling untrusted /api/untrusted-scraper (expecting Allowlist Block)...",
    });
    await guardedFetch(`${config.demoApiUrl}/api/untrusted-scraper`);
    await broadcastState();

    // Step 4: Over per-tx limit -> blocked by on-chain max_per_tx cap
    broadcast("demo", {
      running: true,
      step: 4,
      total: 5,
      message: "Step 4/5: Calling /api/deep-research for 6.00 XLM (expecting Per-Tx Cap Block)...",
    });
    await guardedFetch(`${config.demoApiUrl}/api/deep-research`);
    await broadcastState();

    // Step 5: Engage on-chain Kill Switch -> next approved call blocked!
    broadcast("demo", {
      running: true,
      step: 5,
      total: 5,
      message: "Step 5/5: Triggering on-chain Kill Switch & retrying /api/market-sentiment...",
    });
    const killStart = Date.now();
    const killTx = await stellar.revokeAgent();
    recordEvent({
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      kind: "CONTROL_ACTION",
      status: "CONFIRMED",
      resource: "revoke_agent() [KILL SWITCH]",
      txHash: killTx.txHash,
      ledger: killTx.ledger,
      stellarExpertUrl: killTx.stellarExpertUrl,
      latencyMs: Date.now() - killStart,
      reason: "Owner engaged instant on-chain Kill Switch on Stellar Testnet",
    });
    await broadcastState();

    await guardedFetch(`${config.demoApiUrl}/api/market-sentiment`);
    await broadcastState();

    broadcast("demo", {
      running: false,
      step: 5,
      total: 5,
      message: "Demo Agent walkthrough complete! Click Kill Switch to reactivate the agent.",
    });
  } catch (err) {
    console.error("[proxy] Demo Agent error:", err);
    broadcast("demo", {
      running: false,
      step: 0,
      total: 5,
      message: `Demo stopped: ${err instanceof Error ? err.message : String(err)}`,
    });
  } finally {
    demoRunning = false;
    await broadcastState();
  }
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end();
    return;
  }

  const url = new URL(req.url ?? "/", `http://127.0.0.1:${config.proxyPort}`);
  const pathname = url.pathname;

  if (req.method === "GET" && pathname === "/health") {
    sendJson(res, 200, { status: "ok", service: "@orbitguard/proxy", contractId: config.contractId });
    return;
  }

  if (req.method === "GET" && pathname === "/api/state") {
    const snapshot = await buildStateSnapshot();
    sendJson(res, 200, snapshot);
    return;
  }

  if (req.method === "GET" && pathname === "/api/stream") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": "*",
    });
    res.write(": connected\n\n");
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    const snapshot = await buildStateSnapshot();
    res.write(`event: state\ndata: ${JSON.stringify(snapshot)}\n\n`);
    return;
  }

  if (req.method === "POST" && pathname === "/api/control/kill-switch") {
    const body = await readJsonBody<{ active: boolean }>(req);
    const start = Date.now();
    const tx = body.active ? await stellar.reactivateAgent() : await stellar.revokeAgent();
    recordEvent({
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      kind: "CONTROL_ACTION",
      status: "CONFIRMED",
      resource: body.active ? "reactivate_agent()" : "revoke_agent() [KILL SWITCH]",
      txHash: tx.txHash,
      ledger: tx.ledger,
      stellarExpertUrl: tx.stellarExpertUrl,
      latencyMs: Date.now() - start,
      reason: body.active
        ? "Owner reactivated agent spending access on-chain"
        : "Owner engaged instant on-chain Kill Switch",
    });
    await broadcastState();
    sendJson(res, 200, { ok: true, active: body.active, tx });
    return;
  }

  if (req.method === "POST" && pathname === "/api/control/merchants") {
    const body = await readJsonBody<{ action: "add" | "remove"; address: string }>(req);
    const addr = body.address?.trim();
    if (!addr || !addr.startsWith("G")) {
      sendJson(res, 400, { error: "Please provide a valid Stellar G... merchant address" });
      return;
    }
    const start = Date.now();
    const tx =
      body.action === "add" ? await stellar.addMerchant(addr) : await stellar.removeMerchant(addr);
    recordEvent({
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      kind: "CONTROL_ACTION",
      status: "CONFIRMED",
      resource: `${body.action}_merchant()`,
      merchant: addr,
      txHash: tx.txHash,
      ledger: tx.ledger,
      stellarExpertUrl: tx.stellarExpertUrl,
      latencyMs: Date.now() - start,
      reason:
        body.action === "add"
          ? `Added merchant ${addr.slice(0, 8)}… to on-chain allowlist`
          : `Removed merchant ${addr.slice(0, 8)}… from on-chain allowlist`,
    });
    await broadcastState();
    sendJson(res, 200, { ok: true, action: body.action, address: addr, tx });
    return;
  }

  if (req.method === "POST" && pathname === "/api/control/policy") {
    const body = await readJsonBody<{ maxPerTx: string; dailyLimit: string }>(req);
    const maxPerTx = parseTokenToStroops(body.maxPerTx, config.tokenDecimals);
    const dailyLimit = parseTokenToStroops(body.dailyLimit, config.tokenDecimals);
    const current = await stellar.getAgentStatus();
    const start = Date.now();
    const tx = await stellar.setPolicy(
      maxPerTx,
      dailyLimit,
      current.policy.allowedMerchants,
      current.policy.active,
    );
    recordEvent({
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      kind: "CONTROL_ACTION",
      status: "CONFIRMED",
      resource: "set_policy()",
      txHash: tx.txHash,
      ledger: tx.ledger,
      stellarExpertUrl: tx.stellarExpertUrl,
      latencyMs: Date.now() - start,
      reason: `Updated guardrails on-chain: max_per_tx=${body.maxPerTx} ${config.tokenSymbol}, daily_limit=${body.dailyLimit} ${config.tokenSymbol}`,
    });
    await broadcastState();
    sendJson(res, 200, { ok: true, tx });
    return;
  }

  if (req.method === "POST" && pathname === "/api/control/fund") {
    const body = await readJsonBody<{ amount: string }>(req);
    const amount = parseTokenToStroops(body.amount || "10", config.tokenDecimals);
    const start = Date.now();
    const tx = await stellar.fundVault(amount);
    recordEvent({
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      kind: "CONTROL_ACTION",
      status: "CONFIRMED",
      resource: "fund()",
      amountStroops: amount.toString(),
      amountDisplay: `${formatTokenAmount(amount, config.tokenDecimals)} ${config.tokenSymbol}`,
      txHash: tx.txHash,
      ledger: tx.ledger,
      stellarExpertUrl: tx.stellarExpertUrl,
      latencyMs: Date.now() - start,
      reason: `Owner deposited ${formatTokenAmount(amount, config.tokenDecimals)} ${config.tokenSymbol} into vault`,
    });
    await broadcastState();
    sendJson(res, 200, { ok: true, tx });
    return;
  }

  if (req.method === "POST" && pathname === "/api/agent/call") {
    const body = await readJsonBody<{ path: string }>(req);
    const allowedPaths = ["/api/market-sentiment", "/api/untrusted-scraper", "/api/deep-research"];
    if (!allowedPaths.includes(body.path)) {
      sendJson(res, 400, { error: "Unsupported demo endpoint path", allowedPaths });
      return;
    }
    const { response, auditEvent } = await guardedFetch(`${config.demoApiUrl}${body.path}`);
    const data = await response.json();
    await broadcastState();
    sendJson(res, 200, { httpStatus: response.status, auditEvent, data });
    return;
  }

  if (req.method === "POST" && pathname === "/api/demo/run") {
    if (demoRunning) {
      sendJson(res, 409, { error: "Demo Agent is already running" });
      return;
    }
    // Kick off asynchronously so UI gets real-time SSE step updates
    void runDemoAgentSequence();
    sendJson(res, 202, { started: true });
    return;
  }

  sendJson(res, 404, { error: "Not found" });
}

const server = createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    console.error("[proxy] request error:", err);
    if (!res.headersSent) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
});

if (import.meta.url === `file://${process.argv[1]}`) {
  server.listen(config.proxyPort, "127.0.0.1", () => {
    console.log(`[@orbitguard/proxy] Listening on http://127.0.0.1:${config.proxyPort}`);
    console.log(`  • Contract: ${config.contractId}`);
    console.log(`  • Explorer: ${stellarExpertContractUrl(config.contractId)}`);
  });
}
