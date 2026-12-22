import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";

/**
 * Loads root `.env` when running standalone without `scripts/dev.mjs`.
 */
function loadRootEnv(): void {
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

loadRootEnv();

const PORT = Number(process.env.DEMO_API_PORT ?? 4020);
const RPC_URL = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const CONTRACT_ID = process.env.ORBITGUARD_CONTRACT_ID ?? "";
const TOKEN_ID = process.env.ORBITGUARD_TOKEN_ID ?? "";
const TOKEN_SYMBOL = process.env.ORBITGUARD_TOKEN_SYMBOL ?? "XLM";
const TOKEN_DECIMALS = Number(process.env.ORBITGUARD_TOKEN_DECIMALS ?? 7);
const APPROVED_MERCHANT = process.env.APPROVED_MERCHANT_PUBLIC_KEY ?? "";
const UNAPPROVED_MERCHANT = process.env.UNAPPROVED_MERCHANT_PUBLIC_KEY ?? "";

interface PaidEndpoint {
  path: string;
  name: string;
  description: string;
  merchant: string;
  merchantLabel: string;
  amountStroops: string;
  amountDisplay: string;
  expectedBehavior: string;
  payload: () => Record<string, unknown>;
}

const ENDPOINTS: Record<string, PaidEndpoint> = {
  "/api/market-sentiment": {
    path: "/api/market-sentiment",
    name: "AlphaPulse Market Sentiment",
    description: "Real-time AI sentiment & funding-rate feed for Stellar DEX pairs.",
    merchant: APPROVED_MERCHANT,
    merchantLabel: "AlphaPulse Data (Approved)",
    amountStroops: "25000000", // 2.5 XLM
    amountDisplay: `2.50 ${TOKEN_SYMBOL}`,
    expectedBehavior: "Approved merchant & under 5.0 cap -> settles on Testnet",
    payload: () => ({
      provider: "AlphaPulse Analytics",
      pair: "XLM/USDC",
      sentimentScore: 0.78,
      signal: "BULLISH_MOMENTUM",
      fundingRateBps: 1.4,
      generatedAt: new Date().toISOString(),
    }),
  },
  "/api/untrusted-scraper": {
    path: "/api/untrusted-scraper",
    name: "ShadyData Web Scraper",
    description: "Unverified third-party endpoint NOT in the agent's on-chain allowlist.",
    merchant: UNAPPROVED_MERCHANT,
    merchantLabel: "ShadyData Scraper (Unapproved)",
    amountStroops: "25000000", // 2.5 XLM
    amountDisplay: `2.50 ${TOKEN_SYMBOL}`,
    expectedBehavior: "Blocked on-chain by MerchantNotAllowed (#4) unless allowlisted",
    payload: () => ({
      provider: "ShadyData Unverified Scraper",
      recordsScraped: 42,
      warning: "Only returned if owner explicitly allowlisted this merchant!",
      generatedAt: new Date().toISOString(),
    }),
  },
  "/api/deep-research": {
    path: "/api/deep-research",
    name: "AlphaPulse Deep Quant Dossier",
    description: "High-cost premium report (6.0 tokens) exceeding the default 5.0 per-tx cap.",
    merchant: APPROVED_MERCHANT,
    merchantLabel: "AlphaPulse Data (Approved)",
    amountStroops: "60000000", // 6.0 XLM
    amountDisplay: `6.00 ${TOKEN_SYMBOL}`,
    expectedBehavior: "Blocked on-chain by MaxPerTxExceeded (#5) under default 5.0 cap",
    payload: () => ({
      provider: "AlphaPulse Deep Quant",
      reportId: `quant-${Date.now()}`,
      horizon: "30d",
      thesis: "Cross-border USDC liquidity growth on Stellar Protocol 30.",
      generatedAt: new Date().toISOString(),
    }),
  },
};

/** Prevents replay of already-redeemed Stellar transaction hashes. */
const redeemedTxHashes = new Set<string>();

/**
 * Verifies a submitted Stellar Testnet transaction hash directly via Soroban RPC.
 */
async function verifyTestnetTransaction(txHash: string): Promise<{ ok: boolean; ledger?: number; reason?: string }> {
  if (!/^[a-fA-F0-9]{64}$/.test(txHash)) {
    return { ok: false, reason: "Invalid Stellar transaction hash format" };
  }
  if (redeemedTxHashes.has(txHash)) {
    return { ok: false, reason: "Transaction hash already redeemed (replay rejected)" };
  }

  try {
    const res = await fetch(RPC_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getTransaction",
        params: { hash: txHash },
      }),
    });
    if (!res.ok) {
      return { ok: false, reason: `Soroban RPC HTTP ${res.status}` };
    }
    const json = (await res.json()) as {
      result?: { status?: string; ledger?: number };
      error?: { message?: string };
    };
    if (json.error) {
      return { ok: false, reason: json.error.message ?? "RPC error" };
    }
    if (json.result?.status !== "SUCCESS") {
      return {
        ok: false,
        reason: `Transaction status is ${json.result?.status ?? "UNKNOWN"} (expected SUCCESS)`,
      };
    }
    redeemedTxHashes.add(txHash);
    return { ok: true, ledger: json.result.ledger };
  } catch (err) {
    return {
      ok: false,
      reason: `RPC verification failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, X-PAYMENT",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body, null, 2));
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-PAYMENT",
    });
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  const pathname = parsedUrl.pathname;

  if (pathname === "/health") {
    sendJson(res, 200, {
      status: "ok",
      service: "@orbitguard/demo-api",
      endpoints: Object.keys(ENDPOINTS),
    });
    return;
  }

  if (pathname === "/api/catalog") {
    sendJson(res, 200, {
      tokenSymbol: TOKEN_SYMBOL,
      tokenDecimals: TOKEN_DECIMALS,
      endpoints: Object.values(ENDPOINTS).map(({ payload: _p, ...meta }) => meta),
    });
    return;
  }

  const endpoint = ENDPOINTS[pathname];
  if (!endpoint) {
    sendJson(res, 404, { error: "Not found", availableEndpoints: Object.keys(ENDPOINTS) });
    return;
  }

  // Check for x402 payment proof header
  const paymentTxHash = (req.headers["x-payment"] as string | undefined)?.trim();
  if (!paymentTxHash) {
    // Return HTTP 402 Payment Required with OrbitGuard / x402 terms
    const requirement = {
      x402Version: 1,
      scheme: "stellar-orbitguard",
      network: "stellar-testnet",
      contractId: CONTRACT_ID,
      token: TOKEN_ID,
      tokenSymbol: TOKEN_SYMBOL,
      decimals: TOKEN_DECIMALS,
      payTo: endpoint.merchant,
      merchantName: endpoint.merchantLabel,
      amount: endpoint.amountStroops,
      amountDisplay: endpoint.amountDisplay,
      resource: `GET ${endpoint.path}`,
      description: endpoint.description,
    };
    sendJson(res, 402, requirement, {
      "X-Payment-Required": "stellar-orbitguard",
    });
    return;
  }

  // Verify submitted Stellar Testnet transaction hash before serving paid data
  const verification = await verifyTestnetTransaction(paymentTxHash);
  if (!verification.ok) {
    sendJson(res, 402, {
      error: "Payment verification failed",
      reason: verification.reason,
      txHash: paymentTxHash,
    });
    return;
  }

  sendJson(
    res,
    200,
    {
      paid: true,
      txHash: paymentTxHash,
      ledger: verification.ledger,
      endpoint: endpoint.path,
      data: endpoint.payload(),
    },
    {
      "X-Payment-Response": `verified:${paymentTxHash}`,
    },
  );
}

const server = createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    console.error("[demo-api] unexpected error:", err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: "Internal server error" });
    }
  });
});

if (import.meta.url === `file://${process.argv[1]}`) {
  server.listen(PORT, "127.0.0.1", () => {
    console.log(`[@orbitguard/demo-api] Listening on http://127.0.0.1:${PORT}`);
    console.log(`  • GET /api/market-sentiment   (2.50 ${TOKEN_SYMBOL} -> Approved Merchant)`);
    console.log(`  • GET /api/untrusted-scraper  (2.50 ${TOKEN_SYMBOL} -> Unapproved Merchant)`);
    console.log(`  • GET /api/deep-research      (6.00 ${TOKEN_SYMBOL} -> Exceeds 5.0 per-tx cap)`);
  });
}
