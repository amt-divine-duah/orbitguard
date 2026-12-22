/**
 * Side-effect-free public SDK entrypoint for AI agents.
 *
 * Importing this package NEVER loads `.env`, NEVER touches `OWNER_SECRET_KEY`,
 * and NEVER starts an HTTP server.
 */

export {
  formatTokenAmount,
  parseTokenToStroops,
  stellarExpertContractUrl,
  stellarExpertTxUrl,
} from "./config.ts";
export {
  OrbitGuardBlockedError,
  parseContractError,
  type GuardrailCode,
  type GuardrailInfo,
} from "./errors.ts";
export {
  createOrbitGuardFetch,
  type FirewallAuditEvent,
  type OrbitGuardFetchOptions,
  type X402PaymentRequirement,
} from "./fetch.ts";
export {
  AgentStellarClient,
  type AgentClientOptions,
  type AgentPolicyView,
  type AgentStatusView,
  type PaymentReceiptView,
  type TxResult,
  type VaultInfoView,
} from "./stellar.ts";
