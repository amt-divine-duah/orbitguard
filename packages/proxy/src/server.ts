import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StrKey } from "@stellar/stellar-sdk";
import {
  formatTokenAmount,
  loadServerConfig,
  parseTokenToStroops,
  stellarExpertContractUrl,
} from "./config.ts";
import { createOrbitGuardFetch, type FirewallAuditEvent } from "./fetch.ts";
import { AgentStellarClient, OwnerStellarClient } from "./stellar.ts";

const MAX_BODY_BYTES = 16 * 1024; // 16 KB
const MAX_SSE_CLIENTS = 20;
const SSE_HEARTBEAT_MS = 20_000;

const config = loadServerConfig();
const controlToken = config.controlToken || randomBytes(24).toString("hex");
const controlTokenBuf = Buffer.from(controlToken, "utf8");

const ownerClient = new OwnerStellarClient({
  contractId: config.contractId,
  rpcUrl: config.rpcUrl,
  networkPassphrase: config.networkPassphrase,
  network: config.network,
  ownerSecretKey: config.ownerSecretKey,
});

const agentClient = new AgentStellarClient({
  contractId: config.contractId,
  rpcUrl: config.rpcUrl,
  networkPassphrase: config.networkPassphrase,
  network: config.network,
  agentSecretKey: config.agentSecretKey,
  // Stellar Fee-Bump sponsorship: Agent holds only minimal XLM reserve; outer gas is sponsored.
  feeSponsor: (innerTx) => ownerClient.sponsorTransaction(innerTx),
});

/** Immutable vault metadata cached once at startup (cuts snapshot reads from 4 RPCs -> 1 RPC). */
let cachedVaultMeta: { owner: string; token: string } | null = null;
async function getImmutableVaultMeta(): Promise<{ owner: string; token: string }> {
  if (!cachedVaultMeta) {
    const info = await ownerClient.getVaultInfo();
    cachedVaultMeta = { owner: info.owner, token: info.token };
  }
  return cachedVaultMeta;
}

const auditLog: FirewallAuditEvent[] = [];
const sseClients = new Set<ServerResponse>();
let demoRunning = false;
let latestSnapshotSeq = 0;

function broadcast(eventName: string, payload: unknown): void {
  if (sseClients.size === 0) return;
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) {
    if (client.destroyed || client.writableEnded) {
      sseClients.delete(client);
      continue;
    }
    try {
      const ok = client.write(frame);
      if (!ok) {
        // Drop severely backed-up clients rather than growing memory unboundedly.
        sseClients.delete(client);
        client.end();
      }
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
  stellar: agentClient,
  expectedNetwork: config.network,
  expectedContractId: config.contractId,
  expectedTokenId: config.tokenId,
  tokenSymbol: config.tokenSymbol,
  tokenDecimals: config.tokenDecimals,
  onEvent: (event) => {
    recordEvent(event);
  },
});

/**
 * Fetches live on-chain state in a SINGLE Soroban RPC call (`get_agent_status` already
 * includes `vault_balance` and uses a local zero-sequence read account).
 */
async function buildStateSnapshot(includeEvents = true) {
  const [meta, agent] = await Promise.all([
    getImmutableVaultMeta(),
    agentClient.getMyStatus(),
  ]);

  const approvedCount = auditLog.filter((e) => e.kind === "PAYMENT_APPROVED").length;
  const blockedCount = auditLog.filter((e) => e.kind === "PAYMENT_BLOCKED").length;

  return {
    network: config.network,
    rpcUrl: config.rpcUrl,
    contractId: config.contractId,
    contractExplorerUrl: stellarExpertContractUrl(config.contractId, config.network),
    token: {
      id: config.tokenId,
      symbol: config.tokenSymbol,
      decimals: config.tokenDecimals,
    },
    identities: {
      owner: meta.owner,
      agent: agentClient.agentPublicKey,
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
      owner: meta.owner,
      token: meta.token,
      balance: agent.vaultBalance,
      balanceDisplay: formatTokenAmount(agent.vaultBalance, config.tokenDecimals),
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
    ...(includeEvents ? { events: auditLog } : {}),
  };
}

/**
 * Broadcasts state without resending the full 100-event audit array and with monotonic
 * sequence ordering so slower RPC replies never overwrite fresher dashboard state.
 */
async function broadcastState(): Promise<void> {
  if (sseClients.size === 0) return;
  const seq = ++latestSnapshotSeq;
  try {
    const state = await buildStateSnapshot(false);
    if (seq < latestSnapshotSeq) return; // superseded by newer snapshot
    broadcast("state", state);
  } catch (err) {
    console.error("[proxy] failed to broadcast state:", err);
  }
}

class HttpError extends Error {
  public readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function validateHostAndOrigin(req: IncomingMessage): void {
  const allowedHosts = new Set([
    `127.0.0.1:${config.proxyPort}`,
    `localhost:${config.proxyPort}`,
    `127.0.0.1:${config.dashboardPort}`,
    `localhost:${config.dashboardPort}`,
  ]);
  const host = (req.headers.host ?? "").toLowerCase();
  if (!allowedHosts.has(host)) {
    throw new HttpError(403, "Forbidden Host header");
  }

  const origin = req.headers.origin;
  if (origin) {
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(origin);
    } catch {
      throw new HttpError(403, "Forbidden Origin header");
    }
    const isLoopback =
      parsedOrigin.protocol === "http:" &&
      (parsedOrigin.hostname === "127.0.0.1" ||
        parsedOrigin.hostname === "localhost" ||
        parsedOrigin.hostname === "[::1]");
    if (!isLoopback) {
      throw new HttpError(403, "Forbidden Origin header");
    }
  }
}

function requireBearerAuth(req: IncomingMessage): void {
  const header = req.headers.authorization ?? "";
  if (!header.startsWith("Bearer ")) {
    throw new HttpError(401, "Missing control bearer token");
  }
  const supplied = Buffer.from(header.slice("Bearer ".length).trim(), "utf8");
  if (supplied.length !== controlTokenBuf.length || !timingSafeEqual(supplied, controlTokenBuf)) {
    throw new HttpError(401, "Invalid control bearer token");
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const ct = (req.headers["content-type"] ?? "").toLowerCase();
  if (!ct.startsWith("application/json")) {
    throw new HttpError(415, "Content-Type must be application/json");
  }

  let totalBytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new HttpError(413, `Request body exceeds ${MAX_BODY_BYTES} byte limit`);
    }
    chunks.push(buf);
  }

  if (chunks.length === 0) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Malformed JSON body");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "JSON body must be an object");
  }
  return parsed as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(body, null, 2));
}

function isValidStellarAddress(addr: unknown): addr is string {
  return (
    typeof addr === "string" &&
    (StrKey.isValidEd25519PublicKey(addr) || StrKey.isValidContract(addr))
  );
}

/**
 * Runs the 5-step live Stellar Testnet judge walkthrough (~25 seconds):
 *   0. Restores clean demo allowlist & active state if modified during manual testing.
 *   1. Approved x402 call #1 (/api/market-sentiment, 2.50) -> APPROVED on Testnet
 *   2. Approved x402 call #2 (/api/market-sentiment, 2.50) -> APPROVED on Testnet
 *   3. Unapproved merchant call (/api/untrusted-scraper)   -> BLOCKED (#4 Allowlist)
 *   4. Over-per-tx-cap call (/api/deep-research, 6.00)     -> BLOCKED (#5 MaxPerTx)
 *   5. Engage on-chain Kill Switch + retry approved call   -> BLOCKED (#3 AgentRevoked)
 */
async function runDemoAgentSequence(): Promise<void> {
  if (demoRunning) return;
  demoRunning = true;
  const sym = config.tokenSymbol;
  broadcast("demo", { running: true, step: 0, total: 5, message: "Starting OrbitGuard Demo Agent..." });

  try {
    const current = await agentClient.getMyStatus();
    const needsAllowlistReset =
      current.policy.allowedMerchants.length !== 1 ||
      current.policy.allowedMerchants[0] !== config.approvedMerchantPublicKey;

    if (needsAllowlistReset) {
      const t0 = Date.now();
      const tx = await ownerClient.setPolicy(
        agentClient.agentPublicKey,
        BigInt(current.policy.maxPerTx),
        BigInt(current.policy.dailyLimit),
        [config.approvedMerchantPublicKey],
        true,
      );
      recordEvent({
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        kind: "CONTROL_ACTION",
        status: "CONFIRMED",
        resource: "set_policy() [DEMO RESET]",
        txHash: tx.txHash,
        ledger: tx.ledger,
        stellarExpertUrl: tx.stellarExpertUrl,
        latencyMs: Date.now() - t0,
        reason: "Restored default demo allowlist ([AlphaPulse]) and active state",
      });
      await broadcastState();
    } else if (!current.policy.active) {
      const t0 = Date.now();
      const tx = await ownerClient.reactivateAgent(agentClient.agentPublicKey);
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

    const demoMinCost = parseTokenToStroops("5", config.tokenDecimals);
    if (BigInt(current.remaining24h) < demoMinCost) {
      const bumpedDaily = BigInt(current.spent24h) + parseTokenToStroops("10", config.tokenDecimals);
      const t0 = Date.now();
      const tx = await ownerClient.updateLimits(
        agentClient.agentPublicKey,
        BigInt(current.policy.maxPerTx),
        bumpedDaily,
      );
      recordEvent({
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        kind: "CONTROL_ACTION",
        status: "CONFIRMED",
        resource: "update_limits() [DEMO HEADROOM]",
        txHash: tx.txHash,
        ledger: tx.ledger,
        stellarExpertUrl: tx.stellarExpertUrl,
        latencyMs: Date.now() - t0,
        reason: `Expanded 24h cap to ${formatTokenAmount(bumpedDaily, config.tokenDecimals)} ${sym} so repeated demo run has headroom`,
      });
      await broadcastState();
    }

    // Step 1
    broadcast("demo", {
      running: true,
      step: 1,
      total: 5,
      message: `Step 1/5: Calling approved /api/market-sentiment (2.50 ${sym})...`,
    });
    await guardedFetch(`${config.demoApiUrl}/api/market-sentiment`);
    await broadcastState();

    // Step 2
    broadcast("demo", {
      running: true,
      step: 2,
      total: 5,
      message: `Step 2/5: Calling approved /api/market-sentiment again (2.50 ${sym})...`,
    });
    await guardedFetch(`${config.demoApiUrl}/api/market-sentiment`);
    await broadcastState();

    // Step 3
    broadcast("demo", {
      running: true,
      step: 3,
      total: 5,
      message: "Step 3/5: Calling untrusted /api/untrusted-scraper (expecting Allowlist Block)...",
    });
    await guardedFetch(`${config.demoApiUrl}/api/untrusted-scraper`);
    await broadcastState();

    // Step 4
    broadcast("demo", {
      running: true,
      step: 4,
      total: 5,
      message: `Step 4/5: Calling /api/deep-research for 6.00 ${sym} (expecting Per-Tx Cap Block)...`,
    });
    await guardedFetch(`${config.demoApiUrl}/api/deep-research`);
    await broadcastState();

    // Step 5
    broadcast("demo", {
      running: true,
      step: 5,
      total: 5,
      message: "Step 5/5: Triggering on-chain Kill Switch & retrying /api/market-sentiment...",
    });
    const killStart = Date.now();
    const killTx = await ownerClient.revokeAgent(agentClient.agentPublicKey);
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
      message: "Demo Agent walkthrough complete! Click Reactivate Agent to re-enable spending.",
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
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${config.proxyPort}`);
  const pathname = url.pathname;

  if (req.method === "GET" && pathname === "/health") {
    sendJson(res, 200, { status: "ok", service: "@orbitguard/proxy", contractId: config.contractId });
    return;
  }

  // Enforce Host/Origin allowlist and per-startup Bearer token on EVERY /api/* route.
  validateHostAndOrigin(req);
  requireBearerAuth(req);

  if (req.method === "GET" && pathname === "/api/state") {
    const snapshot = await buildStateSnapshot(true);
    sendJson(res, 200, snapshot);
    return;
  }

  if (req.method === "GET" && pathname === "/api/stream") {
    if (sseClients.size >= MAX_SSE_CLIENTS) {
      throw new HttpError(503, "Too many concurrent SSE clients");
    }
    // Fetch initial snapshot BEFORE writing 200 headers so RPC failures return clean JSON errors.
    const snapshot = await buildStateSnapshot(true);
    if (req.destroyed || res.destroyed) return;

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Content-Type-Options": "nosniff",
    });
    res.write(": connected\n\n");
    res.write(`event: state\ndata: ${JSON.stringify(snapshot)}\n\n`);
    sseClients.add(res);

    const cleanup = () => sseClients.delete(res);
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
    return;
  }

  if (req.method === "POST" && pathname === "/api/control/kill-switch") {
    const body = await readJsonBody(req);
    if (typeof body.active !== "boolean") {
      throw new HttpError(400, '`active` must be a boolean (true or false)');
    }
    const start = Date.now();
    const tx = body.active
      ? await ownerClient.reactivateAgent(agentClient.agentPublicKey)
      : await ownerClient.revokeAgent(agentClient.agentPublicKey);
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
    void broadcastState();
    sendJson(res, 200, { ok: true, active: body.active, tx });
    return;
  }

  if (req.method === "POST" && pathname === "/api/control/merchants") {
    const body = await readJsonBody(req);
    if (body.action !== "add" && body.action !== "remove") {
      throw new HttpError(400, '`action` must be "add" or "remove"');
    }
    const addr = typeof body.address === "string" ? body.address.trim() : "";
    if (!isValidStellarAddress(addr)) {
      throw new HttpError(400, "Please provide a valid Stellar G... or C... address");
    }
    const start = Date.now();
    const tx =
      body.action === "add"
        ? await ownerClient.addMerchant(agentClient.agentPublicKey, addr)
        : await ownerClient.removeMerchant(agentClient.agentPublicKey, addr);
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
    void broadcastState();
    sendJson(res, 200, { ok: true, action: body.action, address: addr, tx });
    return;
  }

  if (req.method === "POST" && pathname === "/api/control/policy") {
    const body = await readJsonBody(req);
    if (typeof body.maxPerTx !== "string" && typeof body.maxPerTx !== "number") {
      throw new HttpError(400, "`maxPerTx` is required");
    }
    if (typeof body.dailyLimit !== "string" && typeof body.dailyLimit !== "number") {
      throw new HttpError(400, "`dailyLimit` is required");
    }
    let maxPerTx: bigint;
    let dailyLimit: bigint;
    try {
      maxPerTx = parseTokenToStroops(body.maxPerTx, config.tokenDecimals);
      dailyLimit = parseTokenToStroops(body.dailyLimit, config.tokenDecimals);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : "Invalid limit values");
    }
    if (maxPerTx > dailyLimit) {
      throw new HttpError(400, "`maxPerTx` cannot exceed `dailyLimit`");
    }

    const start = Date.now();
    // Atomic on-chain `update_limits` — never overwrites Kill Switch or allowlist!
    const tx = await ownerClient.updateLimits(agentClient.agentPublicKey, maxPerTx, dailyLimit);
    recordEvent({
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      kind: "CONTROL_ACTION",
      status: "CONFIRMED",
      resource: "update_limits()",
      txHash: tx.txHash,
      ledger: tx.ledger,
      stellarExpertUrl: tx.stellarExpertUrl,
      latencyMs: Date.now() - start,
      reason: `Updated guardrails atomically: max_per_tx=${formatTokenAmount(maxPerTx, config.tokenDecimals)} ${config.tokenSymbol}, daily_limit=${formatTokenAmount(dailyLimit, config.tokenDecimals)} ${config.tokenSymbol}`,
    });
    void broadcastState();
    sendJson(res, 200, { ok: true, tx });
    return;
  }

  if (req.method === "POST" && pathname === "/api/control/fund") {
    const body = await readJsonBody(req);
    if (typeof body.amount !== "string" && typeof body.amount !== "number") {
      throw new HttpError(400, "`amount` is required");
    }
    let amount: bigint;
    try {
      amount = parseTokenToStroops(body.amount, config.tokenDecimals);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : "Invalid fund amount");
    }

    const start = Date.now();
    const tx = await ownerClient.fundVault(amount);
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
    void broadcastState();
    sendJson(res, 200, { ok: true, tx });
    return;
  }

  if (req.method === "POST" && pathname === "/api/agent/call") {
    const body = await readJsonBody(req);
    const allowedPaths = ["/api/market-sentiment", "/api/untrusted-scraper", "/api/deep-research"];
    if (typeof body.path !== "string" || !allowedPaths.includes(body.path)) {
      throw new HttpError(400, `Unsupported demo endpoint path. Allowed: ${allowedPaths.join(", ")}`);
    }
    const { response, auditEvent } = await guardedFetch(`${config.demoApiUrl}${body.path}`);
    const data = await response.json();
    void broadcastState();
    sendJson(res, 200, { httpStatus: response.status, auditEvent, data });
    return;
  }

  if (req.method === "POST" && pathname === "/api/demo/run") {
    if (demoRunning) {
      throw new HttpError(409, "Demo Agent is already running");
    }
    void runDemoAgentSequence();
    sendJson(res, 202, { started: true });
    return;
  }

  throw new HttpError(404, "Not found");
}

const server = createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    if (err instanceof HttpError) {
      if (!res.headersSent) sendJson(res, err.status, { error: err.message });
      return;
    }
    console.error("[proxy] internal error:", err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: "Internal server error" });
    } else if (!res.writableEnded) {
      res.end();
    }
  });
});

// Keep-alive heartbeat to detect dead SSE peers promptly.
const heartbeat = setInterval(() => {
  for (const client of sseClients) {
    if (client.destroyed || client.writableEnded) {
      sseClients.delete(client);
      continue;
    }
    try {
      client.write(": ping\n\n");
    } catch {
      sseClients.delete(client);
    }
  }
}, SSE_HEARTBEAT_MS);
heartbeat.unref();

if (import.meta.main) {
  server.listen(config.proxyPort, "127.0.0.1", () => {
    console.log(`[@orbitguard/proxy] Listening on http://127.0.0.1:${config.proxyPort} (auth=Bearer)`);
    console.log(`  • Contract: ${config.contractId}`);
    console.log(`  • Explorer: ${stellarExpertContractUrl(config.contractId, config.network)}`);
  });
}
