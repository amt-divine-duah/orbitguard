import { randomUUID } from "node:crypto";
import { formatTokenAmount } from "./config.ts";
import { OrbitGuardBlockedError, type GuardrailCode } from "./errors.ts";
import type { OrbitGuardStellarClient } from "./stellar.ts";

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
  resource: string;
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
  stellar: OrbitGuardStellarClient;
  tokenSymbol: string;
  tokenDecimals: number;
  onEvent?: (event: FirewallAuditEvent) => void;
}

/**
 * Creates a drop-in `fetch` replacement for AI agents.
 *
 * When a paid API replies `402 Payment Required`, this wrapper:
 *  1. Parses the x402 payment requirement (`payTo`, `amount`, `resource`).
 *  2. Calls `OrbitGuardVault.pay(...)` on Stellar Testnet using ONLY the agent's keypair.
 *  3. If an on-chain guardrail rejects the call, emits a `PAYMENT_BLOCKED` audit event
 *     and returns a structured `403 Forbidden` response to the agent.
 *  4. If approved and settled on-chain, emits `PAYMENT_APPROVED`, attaches `X-PAYMENT: <txHash>`,
 *     and retries the original API request transparently.
 */
export function createOrbitGuardFetch(options: OrbitGuardFetchOptions) {
  return async function orbitGuardFetch(
    input: string | URL,
    init?: RequestInit,
  ): Promise<{ response: Response; auditEvent?: FirewallAuditEvent }> {
    const start = Date.now();
    const firstResp = await fetch(input, init);

    if (firstResp.status !== 402) {
      return { response: firstResp };
    }

    const reqBody = (await firstResp.json()) as X402PaymentRequirement;
    const amountStroops = BigInt(reqBody.amount);
    const amountDisplay = `${formatTokenAmount(amountStroops, options.tokenDecimals)} ${options.tokenSymbol}`;
    const resource = reqBody.resource || String(input);
    const merchantName = reqBody.merchantName || reqBody.payTo.slice(0, 10) + "…";

    try {
      const tx = await options.stellar.payAsAgent(reqBody.payTo, amountStroops, resource);

      // Retry original request with verified Stellar tx proof
      const retryHeaders = new Headers(init?.headers);
      retryHeaders.set("X-PAYMENT", tx.txHash);
      const paidResp = await fetch(input, { ...init, headers: retryHeaders });
      const latencyMs = Date.now() - start;

      const auditEvent: FirewallAuditEvent = {
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        kind: "PAYMENT_APPROVED",
        status: "APPROVED",
        resource,
        merchant: reqBody.payTo,
        merchantName,
        amountStroops: amountStroops.toString(),
        amountDisplay,
        txHash: tx.txHash,
        ledger: tx.ledger,
        stellarExpertUrl: tx.stellarExpertUrl,
        latencyMs,
        reason: `Settled on Stellar Testnet (ledger #${tx.ledger}) — API returned HTTP ${paidResp.status}`,
        httpStatus: paidResp.status,
      };
      options.onEvent?.(auditEvent);
      return { response: paidResp, auditEvent };
    } catch (err) {
      const latencyMs = Date.now() - start;
      if (err instanceof OrbitGuardBlockedError) {
        const auditEvent: FirewallAuditEvent = {
          id: randomUUID(),
          timestamp: new Date().toISOString(),
          kind: "PAYMENT_BLOCKED",
          status: "BLOCKED",
          resource,
          merchant: reqBody.payTo,
          merchantName,
          amountStroops: amountStroops.toString(),
          amountDisplay,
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
              resource,
              merchant: reqBody.payTo,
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
  };
}
