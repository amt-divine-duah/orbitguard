import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { StrKey, rpc, scValToNative } from "@stellar/stellar-sdk";

// Load root `.env` only when started standalone without `scripts/dev.mjs`.
const rootEnvPath = resolve(import.meta.dirname, "../../../.env");
if (!process.env.ORBITGUARD_CONTRACT_ID && existsSync(rootEnvPath)) {
  process.loadEnvFile(rootEnvPath);
}

const PORT = Number(process.env.DEMO_API_PORT ?? 4020);
const RPC_URL = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const CONTRACT_ID = (process.env.ORBITGUARD_CONTRACT_ID ?? "").trim();
const TOKEN_ID = (process.env.ORBITGUARD_TOKEN_ID ?? "").trim();
const TOKEN_SYMBOL = process.env.ORBITGUARD_TOKEN_SYMBOL ?? "XLM";
const TOKEN_DECIMALS = Number(process.env.ORBITGUARD_TOKEN_DECIMALS ?? 7);
const APPROVED_MERCHANT = (process.env.APPROVED_MERCHANT_PUBLIC_KEY ?? "").trim();
const UNAPPROVED_MERCHANT = (process.env.UNAPPROVED_MERCHANT_PUBLIC_KEY ?? "").trim();

const CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const TX_FRESHNESS_SECONDS = 5 * 60;    // 5 minutes
const MAX_PENDING_CHALLENGES = 1_000;
const MAX_REDEEMED_HASHES = 10_000;

const rpcServer = new rpc.Server(RPC_URL);

function tokensToStroops(whole: bigint, tenths: bigint = 0n): string {
  const unit = 10n ** BigInt(TOKEN_DECIMALS);
  const frac = TOKEN_DECIMALS >= 1 ? tenths * 10n ** BigInt(TOKEN_DECIMALS - 1) : 0n;
  return (whole * unit + frac).toString();
}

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
    amountStroops: tokensToStroops(2n, 5n), // 2.5 tokens
    amountDisplay: `2.50 ${TOKEN_SYMBOL}`,
    expectedBehavior: "Approved merchant & under per-tx cap -> settles on Testnet",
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
    amountStroops: tokensToStroops(2n, 5n), // 2.5 tokens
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
    amountStroops: tokensToStroops(6n, 0n), // 6.0 tokens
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

/**
 * Single-use challenge nonces bound to a specific endpoint path (prevents cross-endpoint
 * and pre-existing transaction replay).
 */
const activeChallenges = new Map<string, { path: string; expiresAt: number }>();

/**
 * Case-normalized (`toLowerCase()`) redeemed & in-flight transaction hashes.
 * Reserved synchronously BEFORE awaiting Soroban RPC to eliminate async TOCTOU races.
 */
const redeemedTxHashes = new Map<string, number>();

function pruneExpiredState(nowMs: number): void {
  for (const [resource, entry] of activeChallenges) {
    if (entry.expiresAt <= nowMs) activeChallenges.delete(resource);
  }
  const hashExpiryCutoff = nowMs - TX_FRESHNESS_SECONDS * 2 * 1000;
  for (const [hash, recordedAt] of redeemedTxHashes) {
    if (recordedAt < hashExpiryCutoff) redeemedTxHashes.delete(hash);
  }
}

function issueChallengeResource(path: string): string {
  const now = Date.now();
  pruneExpiredState(now);
  if (activeChallenges.size >= MAX_PENDING_CHALLENGES) {
    const oldestKey = activeChallenges.keys().next().value;
    if (oldestKey) activeChallenges.delete(oldestKey);
  }
  const nonce = randomBytes(8).toString("hex");
  const resource = `GET ${path}#${nonce}`;
  activeChallenges.set(resource, { path, expiresAt: now + CHALLENGE_TTL_MS });
  return resource;
}

interface VerifiedPayment {
  ok: boolean;
  ledger?: number;
  agent?: string;
  amount?: string;
  resourceId?: string;
  reason?: string;
}

/**
 * Cryptographically verifies a Stellar Testnet x402 payment directly against Soroban RPC:
 *  1. Normalizes hex case & reserves hash synchronously (blocks case-variation & TOCTOU replay).
 *  2. Confirms tx status === SUCCESS and tx ledger close time is fresh.
 *  3. Decodes `events.contractEventsXdr` and requires a `PaymentApproved` event emitted
 *     specifically by `CONTRACT_ID` with matching `merchant`, `amount >= endpoint.amountStroops`,
 *     and a valid unspent challenge `resource_id` issued for this exact endpoint.
 */
async function verifyTestnetPayment(
  rawTxHash: string,
  endpoint: PaidEndpoint,
): Promise<VerifiedPayment> {
  if (!CONTRACT_ID) {
    return { ok: false, reason: "Server misconfigured: ORBITGUARD_CONTRACT_ID is unset" };
  }
  if (!/^[a-fA-F0-9]{64}$/.test(rawTxHash)) {
    return { ok: false, reason: "Invalid Stellar transaction hash format" };
  }

  const normalizedHash = rawTxHash.toLowerCase();
  const nowMs = Date.now();
  pruneExpiredState(nowMs);

  // Synchronous reservation BEFORE any `await` closes concurrent TOCTOU replay.
  if (redeemedTxHashes.has(normalizedHash)) {
    return { ok: false, reason: "Transaction hash already redeemed or in flight (replay rejected)" };
  }
  if (redeemedTxHashes.size >= MAX_REDEEMED_HASHES) {
    const oldest = redeemedTxHashes.keys().next().value;
    if (oldest) redeemedTxHashes.delete(oldest);
  }
  redeemedTxHashes.set(normalizedHash, nowMs);

  let verified = false;
  try {
    const txResp = await Promise.race([
      rpcServer.getTransaction(normalizedHash),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Soroban RPC getTransaction timed out")), 10_000),
      ),
    ]);

    if (txResp.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      return {
        ok: false,
        reason: `Transaction status is ${txResp.status} (expected SUCCESS)`,
      };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof txResp.createdAt === "number" && nowSec - txResp.createdAt > TX_FRESHNESS_SECONDS) {
      return {
        ok: false,
        reason: `Transaction is too old (${nowSec - txResp.createdAt}s > ${TX_FRESHNESS_SECONDS}s freshness window)`,
      };
    }

    const expectedAmount = BigInt(endpoint.amountStroops);
    const opEventLists = txResp.events?.contractEventsXdr ?? [];

    for (const opEvents of opEventLists) {
      for (const ev of opEvents) {
        const rawContractId = ev.contractId;
        if (!rawContractId) continue;

        let emitterId: string;
        try {
          emitterId = StrKey.encodeContract(Buffer.from(rawContractId.toXdrObject()));
        } catch {
          continue;
        }
        if (emitterId !== CONTRACT_ID) continue;

        if (ev.body.type !== "v0") continue;
        const v0 = ev.body.v0;
        const topics = v0.topics.map((t) => scValToNative(t));
        if (
          topics.length < 4 ||
          topics[0] !== "orbitguard" ||
          topics[1] !== "payment_approved"
        ) {
          continue;
        }

        const eventAgent = String(topics[2]);
        const eventMerchant = String(topics[3]);
        if (eventMerchant !== endpoint.merchant) {
          return {
            ok: false,
            reason: `Payment merchant mismatch (paid ${eventMerchant}, expected ${endpoint.merchant})`,
          };
        }

        const data = scValToNative(v0.data) as {
          amount?: bigint | number | string;
          resource_id?: string;
        };
        const paidAmount = BigInt(data?.amount ?? 0);
        if (paidAmount < expectedAmount) {
          return {
            ok: false,
            reason: `Insufficient payment amount (paid ${paidAmount}, required ${expectedAmount})`,
          };
        }

        const resourceId = String(data?.resource_id ?? "");
        const challenge = activeChallenges.get(resourceId);
        if (!challenge || challenge.path !== endpoint.path || challenge.expiresAt <= Date.now()) {
          return {
            ok: false,
            reason: `Payment resource_id ("${resourceId}") does not match an active challenge for ${endpoint.path}`,
          };
        }

        // Consume single-use challenge nonce atomically
        activeChallenges.delete(resourceId);
        verified = true;
        return {
          ok: true,
          ledger: txResp.ledger,
          agent: eventAgent,
          amount: paidAmount.toString(),
          resourceId,
        };
      }
    }

    return {
      ok: false,
      reason: `No valid OrbitGuard PaymentApproved event from ${CONTRACT_ID} found in transaction`,
    };
  } catch (err) {
    return {
      ok: false,
      reason: `RPC verification failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (!verified) {
      redeemedTxHashes.delete(normalizedHash);
    }
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(status, {
    "Content-Type": "application/json",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body, null, 2));
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const parsedUrl = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  const pathname = parsedUrl.pathname;

  if (req.method === "GET" && pathname === "/health") {
    sendJson(res, 200, {
      status: "ok",
      service: "@orbitguard/demo-api",
      endpoints: Object.keys(ENDPOINTS),
    });
    return;
  }

  if (req.method === "GET" && pathname === "/api/catalog") {
    sendJson(res, 200, {
      tokenSymbol: TOKEN_SYMBOL,
      tokenDecimals: TOKEN_DECIMALS,
      endpoints: Object.values(ENDPOINTS).map(({ payload: _p, ...meta }) => meta),
    });
    return;
  }

  const endpoint = ENDPOINTS[pathname];
  if (!endpoint || req.method !== "GET") {
    sendJson(res, 404, { error: "Not found", availableEndpoints: Object.keys(ENDPOINTS) });
    return;
  }

  const paymentTxHash = (req.headers["x-payment"] as string | undefined)?.trim();
  if (!paymentTxHash) {
    const resourceChallenge = issueChallengeResource(endpoint.path);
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
      resource: resourceChallenge,
      description: endpoint.description,
    };
    sendJson(res, 402, requirement, {
      "X-Payment-Required": "stellar-orbitguard",
    });
    return;
  }

  const verification = await verifyTestnetPayment(paymentTxHash, endpoint);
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
      txHash: paymentTxHash.toLowerCase(),
      ledger: verification.ledger,
      verifiedAgent: verification.agent,
      verifiedAmount: verification.amount,
      verifiedResource: verification.resourceId,
      endpoint: endpoint.path,
      data: endpoint.payload(),
    },
    {
      "X-Payment-Response": `verified:${paymentTxHash.toLowerCase()}`,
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

if (import.meta.main) {
  server.listen(PORT, "127.0.0.1", () => {
    console.log(`[@orbitguard/demo-api] Listening on http://127.0.0.1:${PORT}`);
    console.log(`  • GET /api/market-sentiment   (2.50 ${TOKEN_SYMBOL} -> Approved Merchant)`);
    console.log(`  • GET /api/untrusted-scraper  (2.50 ${TOKEN_SYMBOL} -> Unapproved Merchant)`);
    console.log(`  • GET /api/deep-research      (6.00 ${TOKEN_SYMBOL} -> Exceeds per-tx cap)`);
  });
}
