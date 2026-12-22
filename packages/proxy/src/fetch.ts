import { randomUUID } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import { formatTokenAmount } from "./config.ts";
import { OrbitGuardBlockedError, type GuardrailCode } from "./errors.ts";
import type { AgentStellarClient } from "./stellar.ts";

export interface X402PaymentRequirement {
  x402Version: number;
  scheme: string;
  network: string;
  contractId: string;
  token: string;
  tokenSymbol: string;
  decimals: number;
  payTo: string;
  merchantName?: string;
  amount: string;
  resource?: string;
}

export interface FirewallAuditEvent {
  id: string;
  timestamp: string;
  kind: "PAYMENT_APPROVED" | "PAYMENT_BLOCKED" | "CONTROL_ACTION";
  status: "APPROVED" | "BLOCKED" | "CONFIRMED";
  resource: string;
  merchant?: string;
  merchantName?: string;
  amountStroops?: string;
  amountDisplay?: string;
  txHash?: string;
  ledger?: number;
  stellarExpertUrl?: string;
  latencyMs: number;
  guardrailCode?: GuardrailCode;
  contractErrorCode?: number;
  reason: string;
  httpStatus?: number;
}

export interface OrbitGuardFetchOptions {
  stellar: AgentStellarClient;
  expectedNetwork: string;
  expectedContractId: string;
  expectedTokenId: string;
  tokenSymbol: string;
  tokenDecimals: number;
  /** Optional client-side ceiling on any single payment before even simulating on-chain. */
  maxAmountStroops?: bigint;
  fetchTimeoutMs?: number;
  onEvent?: (event: FirewallAuditEvent) => void;
}

function isValidStellarAddress(addr: unknown): addr is string {
  return (
    typeof addr === "string" &&
    (StrKey.isValidEd25519PublicKey(addr) || StrKey.isValidContract(addr))
  );
}

/**
 * Validates untrusted HTTP 402 JSON before signing any on-chain transaction.
 */
function parseAndValidate402(
  raw: unknown,
  options: OrbitGuardFetchOptions,
  requestMethod: string,
  requestPathname: string,
): {
  payTo: string;
  amountStroops: bigint;
  resource: string;
  merchantName: string;
} {
  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid 402 payload: expected JSON object");
  }
  const body = raw as Partial<X402PaymentRequirement>;

  if (body.scheme !== "stellar-orbitguard") {
    throw new Error(`Unsupported x402 scheme: ${String(body.scheme)}`);
  }
  const expectedNetTag = `stellar-${options.expectedNetwork}`;
  if (body.network !== expectedNetTag && body.network !== options.expectedNetwork) {
    throw new Error(
      `Network mismatch in 402 challenge (got ${String(body.network)}, expected ${expectedNetTag})`,
    );
  }
  if (body.contractId !== options.expectedContractId) {
    throw new Error(`Contract ID mismatch in 402 challenge`);
  }
  if (body.token !== options.expectedTokenId) {
    throw new Error(`Token mismatch in 402 challenge`);
  }
  if (body.decimals !== options.tokenDecimals) {
    throw new Error(
      `Token decimals mismatch in 402 challenge (got ${String(body.decimals)}, expected ${options.tokenDecimals})`,
    );
  }
  if (!isValidStellarAddress(body.payTo)) {
    throw new Error(`Invalid Stellar payTo address in 402 challenge`);
  }
  if (typeof body.amount !== "string" || !/^\d+$/.test(body.amount)) {
    throw new Error(`Invalid integer amount in 402 challenge`);
  }
  const amountStroops = BigInt(body.amount);
  if (amountStroops <= 0n) {
    throw new Error("402 payment amount must be strictly positive");
  }
  if (options.maxAmountStroops !== undefined && amountStroops > options.maxAmountStroops) {
    throw new Error(
      `402 amount ${amountStroops} exceeds client ceiling ${options.maxAmountStroops}`,
    );
  }

  // Derive resource from our own request pathname; preserve only a strict 16-hex challenge nonce
  // so an untrusted merchant cannot spoof arbitrary resource strings or exceed the 128-byte cap.
  const baseResource = `${requestMethod} ${requestPathname}`.slice(0, 100);
  let resource = baseResource;
  if (typeof body.resource === "string") {
    const challengeMatch = body.resource.match(/^([A-Z]+) (\/[^\s#]{1,90})#([0-9a-f]{16,32})$/);
    if (
      challengeMatch &&
      challengeMatch[1] === requestMethod &&
      challengeMatch[2] === requestPathname
    ) {
      resource = `${requestMethod} ${requestPathname}#${challengeMatch[3]}`.slice(0, 128);
    }
  }

  const merchantName =
    typeof body.merchantName === "string" && body.merchantName.trim()
      ? body.merchantName.trim().slice(0, 80)
      : `${body.payTo.slice(0, 10)}…`;

  return { payTo: body.payTo, amountStroops, resource, merchantName };
}

/**
 * Creates a drop-in `fetch` wrapper for AI agents.
 *
 * Security & reliability guarantees:
 *  - Uses ONLY `AgentStellarClient` (`agentSecretKey`); never touches `OWNER_SECRET_KEY`.
 *  - Validates all 402 fields (`scheme`, `network`, `contractId`, `token`, `decimals`, `payTo`, `amount`).
 *  - Emits `PAYMENT_APPROVED` immediately after on-chain settlement (never lost if retry fails).
 *  - Sets `redirect: "error"` on the `X-PAYMENT` retry so tx proofs never leak across origins.
 */
export function createOrbitGuardFetch(options: OrbitGuardFetchOptions) {
  const timeoutMs = options.fetchTimeoutMs ?? 15_000;

  return async function orbitGuardFetch(
    input: string | URL,
    init?: RequestInit,
  ): Promise<{ response: Response; auditEvent?: FirewallAuditEvent }> {
    const start = Date.now();
    const targetUrl = input instanceof URL ? input : new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();

    const firstResp = await fetch(targetUrl, {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(timeoutMs),
    });

    if (firstResp.status !== 402) {
      return { response: firstResp };
    }

    let raw402: unknown;
    try {
      raw402 = await firstResp.json();
    } catch {
      return { response: firstResp };
    }

    const terms = parseAndValidate402(raw402, options, method, targetUrl.pathname);
    const amountDisplay = `${formatTokenAmount(terms.amountStroops, options.tokenDecimals)} ${options.tokenSymbol}`;

    let tx: Awaited<ReturnType<AgentStellarClient["payAsAgent"]>>;
    try {
      tx = await options.stellar.payAsAgent(terms.payTo, terms.amountStroops, terms.resource);
    } catch (err) {
      const latencyMs = Date.now() - start;
      if (err instanceof OrbitGuardBlockedError) {
        const auditEvent: FirewallAuditEvent = {
          id: randomUUID(),
          timestamp: new Date().toISOString(),
          kind: "PAYMENT_BLOCKED",
          status: "BLOCKED",
          resource: terms.resource,
          merchant: terms.payTo,
          merchantName: terms.merchantName,
          amountStroops: terms.amountStroops.toString(),
          amountDisplay,
          txHash: err.txHash,
          latencyMs,
          guardrailCode: err.info.code,
          contractErrorCode: err.info.contractCode,
          reason: `${err.info.label}: ${err.info.description}`,
          httpStatus: 403,
        };
        options.onEvent?.(auditEvent);

        const blockedResponse = new Response(
          JSON.stringify(
            {
              blocked: true,
              firewall: "OrbitGuard",
              code: err.info.code,
              contractErrorCode: err.info.contractCode,
              label: err.info.label,
              reason: err.info.description,
              resource: terms.resource,
              merchant: terms.payTo,
              amount: amountDisplay,
            },
            null,
            2,
          ),
          {
            status: 403,
            headers: { "Content-Type": "application/json" },
          },
        );
        return { response: blockedResponse, auditEvent };
      }
      throw err;
    }

    // Retry paid request (with 1 transient network retry) and guarantee the settlement audit
    // event is ALWAYS emitted because funds have already moved on-chain.
    const retryHeaders = new Headers(init?.headers);
    retryHeaders.set("X-PAYMENT", tx.txHash);

    let paidResp: Response | undefined;
    let retryError: string | undefined;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        paidResp = await fetch(targetUrl, {
          ...init,
          headers: retryHeaders,
          redirect: "error",
          signal: init?.signal ?? AbortSignal.timeout(timeoutMs),
        });
        break;
      } catch (err) {
        retryError = err instanceof Error ? err.message : String(err);
        if (attempt === 1) await new Promise((r) => setTimeout(r, 400));
      }
    }

    const latencyMs = Date.now() - start;
    const auditEvent: FirewallAuditEvent = {
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      kind: "PAYMENT_APPROVED",
      status: "APPROVED",
      resource: terms.resource,
      merchant: terms.payTo,
      merchantName: terms.merchantName,
      amountStroops: terms.amountStroops.toString(),
      amountDisplay,
      txHash: tx.txHash,
      ledger: tx.ledger,
      stellarExpertUrl: tx.stellarExpertUrl,
      latencyMs,
      reason: paidResp
        ? `Settled on Stellar ${options.expectedNetwork} (ledger #${tx.ledger}) — API returned HTTP ${paidResp.status}`
        : `Settled on-chain (ledger #${tx.ledger}), but API retry failed: ${retryError}`,
      httpStatus: paidResp?.status,
    };
    options.onEvent?.(auditEvent);

    if (!paidResp) {
      throw new Error(
        `Payment settled (tx=${tx.txHash}) but paid API retry failed: ${retryError}`,
      );
    }
    return { response: paidResp, auditEvent };
  };
}
