#!/usr/bin/env node
/**
 * OrbitGuard Model Context Protocol (MCP) Server — JSON-RPC 2.0 over stdio.
 *
 * Zero external dependencies. Strict key-isolation guarantee:
 *  - Uses ONLY `AgentStellarClient` (`AGENT_SECRET_KEY`).
 *  - NEVER reads `OWNER_SECRET_KEY` and NEVER exposes owner controls (Kill Switch,
 *    policy edits, allowlist edits, or vault withdrawals).
 *
 * Exposed MCP Tools:
 *  1. `orbitguard_budget_status` — Live on-chain policy, rolling 24h spend, remaining cap & Kill Switch state.
 *  2. `orbitguard_check_payment` — Pure dry-run on-chain guardrail check (`can_pay`, 0 fees).
 *  3. `orbitguard_paid_fetch`    — Policy-guarded HTTP `fetch` that auto-settles HTTP 402 via OrbitGuard on Stellar.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { Asset, Networks, StrKey } from "@stellar/stellar-sdk";
import {
  formatTokenAmount,
  parseTokenToStroops,
  stellarExpertContractUrl,
} from "./config.ts";
import { createOrbitGuardFetch } from "./fetch.ts";
import { AgentStellarClient } from "./stellar.ts";

const SERVER_NAME = "orbitguard-mcp";
const SERVER_VERSION = "0.1.0";
const SUPPORTED_PROTOCOL_VERSION = "2024-11-05";
const MAX_LINE_BYTES = 64 * 1024;

// Load root `.env` if needed, then strip OWNER_SECRET_KEY from this process immediately.
const rootEnvPath = resolve(import.meta.dirname, "../../../.env");
if (!process.env.ORBITGUARD_CONTRACT_ID && existsSync(rootEnvPath)) {
  process.loadEnvFile(rootEnvPath);
}
delete process.env.OWNER_SECRET_KEY;

const network = process.env.STELLAR_NETWORK ?? "testnet";
const rpcUrl = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const networkPassphrase = process.env.STELLAR_NETWORK_PASSPHRASE ?? Networks.TESTNET;
const contractId = (process.env.ORBITGUARD_CONTRACT_ID ?? "").trim();
const tokenId = (
  process.env.ORBITGUARD_TOKEN_ID ?? Asset.native().contractId(Networks.TESTNET)
).trim();
const tokenSymbol = process.env.ORBITGUARD_TOKEN_SYMBOL ?? "XLM";
const tokenDecimals = Number(process.env.ORBITGUARD_TOKEN_DECIMALS ?? 7);
const agentSecretKey = (process.env.AGENT_SECRET_KEY ?? "").trim();

if (!contractId || !agentSecretKey) {
  console.error(
    `[${SERVER_NAME}] Missing ORBITGUARD_CONTRACT_ID or AGENT_SECRET_KEY. Run \`npm run setup:testnet\` or pass them in env.`,
  );
  process.exit(1);
}

const agentClient = new AgentStellarClient({
  contractId,
  rpcUrl,
  networkPassphrase,
  network,
  agentSecretKey,
});

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: "orbitguard_budget_status",
    description:
      "Inspect the AI agent's live on-chain OrbitGuard spending policy on Stellar (vault balance, max_per_tx, rolling 24h daily_limit, spent_24h, remaining_24h, allowed_merchants, and Kill Switch active state). Free read-only simulation.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "orbitguard_check_payment",
    description:
      "Dry-run an on-chain OrbitGuard guardrail check (`can_pay`) before calling a paid API. Returns whether paying `merchant` the given `amount` would pass or which exact Soroban guardrail would block it. Free read-only simulation.",
    inputSchema: {
      type: "object",
      properties: {
        merchant: {
          type: "string",
          description: "Target merchant Stellar address (G... account or C... contract).",
        },
        amount: {
          type: "string",
          description: `Human-readable positive token amount in ${tokenSymbol} (e.g. "2.50").`,
        },
      },
      required: ["merchant", "amount"],
      additionalProperties: false,
    },
  },
  {
    name: "orbitguard_paid_fetch",
    description:
      "Fetch a URL through the OrbitGuard x402 spend firewall. If the server replies HTTP 402 Payment Required, OrbitGuard validates the payment terms, settles on Stellar via the agent's on-chain policy vault, retries with X-PAYMENT proof, and returns the API payload + Stellar Expert transaction link (or the exact on-chain guardrail block reason).",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "HTTP or HTTPS URL of the paid x402 API endpoint.",
        },
        method: {
          type: "string",
          enum: ["GET", "POST"],
          description: "HTTP method (default: GET).",
        },
        maxAmount: {
          type: "string",
          description: `Optional per-call spending ceiling in ${tokenSymbol} (e.g. "3.00") enforced client-side in addition to on-chain guardrails.`,
        },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
];

function isValidStellarAddress(addr: unknown): addr is string {
  return (
    typeof addr === "string" &&
    (StrKey.isValidEd25519PublicKey(addr) || StrKey.isValidContract(addr))
  );
}

function writeJsonRpc(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id: string | number | null, result: unknown): void {
  writeJsonRpc({ jsonrpc: "2.0", id, result });
}

function sendError(id: string | number | null, code: number, message: string): void {
  writeJsonRpc({ jsonrpc: "2.0", id, error: { code, message } });
}

function toolTextResult(payload: unknown, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError,
  };
}

async function handleToolCall(
  name: string,
  args: Record<string, unknown>,
): Promise<ReturnType<typeof toolTextResult>> {
  if (name === "orbitguard_budget_status") {
    const status = await agentClient.getMyStatus();
    return toolTextResult({
      network,
      contractId,
      contractExplorerUrl: stellarExpertContractUrl(contractId, network),
      agent: agentClient.agentPublicKey,
      tokenSymbol,
      vaultBalance: `${formatTokenAmount(status.vaultBalance, tokenDecimals)} ${tokenSymbol}`,
      active: status.policy.active,
      maxPerTx: `${formatTokenAmount(status.policy.maxPerTx, tokenDecimals)} ${tokenSymbol}`,
      dailyLimit: `${formatTokenAmount(status.policy.dailyLimit, tokenDecimals)} ${tokenSymbol}`,
      spent24h: `${formatTokenAmount(status.spent24h, tokenDecimals)} ${tokenSymbol}`,
      remaining24h: `${formatTokenAmount(status.remaining24h, tokenDecimals)} ${tokenSymbol}`,
      totalSpentLifetime: `${formatTokenAmount(status.totalSpentLifetime, tokenDecimals)} ${tokenSymbol}`,
      txCount: status.txCount,
      allowedMerchants: status.policy.allowedMerchants,
    });
  }

  if (name === "orbitguard_check_payment") {
    const merchant = typeof args.merchant === "string" ? args.merchant.trim() : "";
    if (!isValidStellarAddress(merchant)) {
      return toolTextResult({ error: "Invalid Stellar merchant address (expected G... or C...)" }, true);
    }
    if (typeof args.amount !== "string" && typeof args.amount !== "number") {
      return toolTextResult({ error: "`amount` must be a positive decimal string" }, true);
    }
    let stroops: bigint;
    try {
      stroops = parseTokenToStroops(args.amount, tokenDecimals);
    } catch (err) {
      return toolTextResult({ error: err instanceof Error ? err.message : "Invalid amount" }, true);
    }

    const verdict = await agentClient.canIPay(merchant, stroops);
    return toolTextResult({
      merchant,
      amount: `${formatTokenAmount(stroops, tokenDecimals)} ${tokenSymbol}`,
      amountStroops: stroops.toString(),
      ...verdict,
    });
  }

  if (name === "orbitguard_paid_fetch") {
    if (typeof args.url !== "string" || !args.url.trim()) {
      return toolTextResult({ error: "`url` is required" }, true);
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(args.url.trim());
    } catch {
      return toolTextResult({ error: `Invalid URL: ${args.url}` }, true);
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      return toolTextResult(
        { error: `Unsupported URL protocol "${parsedUrl.protocol}" (only http/https allowed)` },
        true,
      );
    }

    const method = args.method === "POST" ? "POST" : "GET";
    let maxAmountStroops: bigint | undefined;
    if (args.maxAmount !== undefined) {
      try {
        maxAmountStroops = parseTokenToStroops(String(args.maxAmount), tokenDecimals);
      } catch (err) {
        return toolTextResult(
          { error: err instanceof Error ? err.message : "Invalid maxAmount" },
          true,
        );
      }
    }

    const guardedFetch = createOrbitGuardFetch({
      stellar: agentClient,
      expectedNetwork: network,
      expectedContractId: contractId,
      expectedTokenId: tokenId,
      tokenSymbol,
      tokenDecimals,
      maxAmountStroops,
    });

    const { response, auditEvent } = await guardedFetch(parsedUrl, { method });
    const rawText = await response.text();
    let parsedBody: unknown = rawText;
    try {
      parsedBody = JSON.parse(rawText);
    } catch {
      // leave as plain text
    }

    const blocked = auditEvent?.kind === "PAYMENT_BLOCKED";
    return toolTextResult(
      {
        httpStatus: response.status,
        blocked,
        auditEvent: auditEvent ?? null,
        body: parsedBody,
      },
      blocked || !response.ok,
    );
  }

  throw new Error(`Unknown tool: ${name}`);
}

async function handleRequest(req: JsonRpcRequest): Promise<void> {
  const id = req.id ?? null;

  // JSON-RPC notifications have no `id` and must not receive a response.
  if (req.id === undefined) {
    return;
  }

  switch (req.method) {
    case "initialize": {
      const clientVersion =
        typeof req.params?.protocolVersion === "string"
          ? req.params.protocolVersion
          : SUPPORTED_PROTOCOL_VERSION;
      sendResult(id, {
        protocolVersion: clientVersion,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      });
      return;
    }

    case "ping": {
      sendResult(id, {});
      return;
    }

    case "tools/list": {
      sendResult(id, { tools: TOOLS });
      return;
    }

    case "tools/call": {
      const toolName = typeof req.params?.name === "string" ? req.params.name : "";
      const toolArgs =
        req.params?.arguments && typeof req.params.arguments === "object"
          ? (req.params.arguments as Record<string, unknown>)
          : {};
      if (!toolName) {
        sendError(id, -32602, "Missing required param `name`");
        return;
      }
      try {
        const result = await handleToolCall(toolName, toolArgs);
        sendResult(id, result);
      } catch (err) {
        sendResult(
          id,
          toolTextResult(
            { error: err instanceof Error ? err.message : String(err) },
            true,
          ),
        );
      }
      return;
    }

    default: {
      sendError(id, -32601, `Method not found: ${req.method}`);
    }
  }
}

if (import.meta.main) {
  console.error(
    `[${SERVER_NAME}] Ready over stdio (network=${network}, contract=${contractId}, agent=${agentClient.agentPublicKey})`,
  );

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (Buffer.byteLength(trimmed, "utf8") > MAX_LINE_BYTES) {
      sendError(null, -32600, `Request exceeds ${MAX_LINE_BYTES} byte limit`);
      return;
    }
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      sendError(null, -32700, "Parse error");
      return;
    }
    if (!req || req.jsonrpc !== "2.0" || typeof req.method !== "string") {
      sendError(req?.id ?? null, -32600, "Invalid JSON-RPC 2.0 request");
      return;
    }
    void handleRequest(req).catch((err) => {
      console.error(`[${SERVER_NAME}] unhandled request error:`, err);
      if (req.id !== undefined) {
        sendError(req.id, -32603, "Internal server error");
      }
    });
  });
}
