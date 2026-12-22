export type GuardrailCode =
  | "INVALID_AMOUNT"
  | "AGENT_NOT_REGISTERED"
  | "AGENT_REVOKED"
  | "MERCHANT_NOT_ALLOWED"
  | "MAX_PER_TX_EXCEEDED"
  | "DAILY_LIMIT_EXCEEDED"
  | "INSUFFICIENT_VAULT_BALANCE"
  | "OVERFLOW"
  | "TOO_MANY_MERCHANTS"
  | "UNKNOWN_CONTRACT_ERROR";

export interface GuardrailInfo {
  contractCode: number;
  code: GuardrailCode;
  label: string;
  description: string;
}

const ERROR_TABLE: Record<number, GuardrailInfo> = {
  1: {
    contractCode: 1,
    code: "INVALID_AMOUNT",
    label: "Invalid Amount",
    description: "Amount or policy limit is invalid (must be > 0 and max_per_tx <= daily_limit).",
  },
  2: {
    contractCode: 2,
    code: "AGENT_NOT_REGISTERED",
    label: "Agent Not Registered",
    description: "No spending policy exists on-chain for this agent address.",
  },
  3: {
    contractCode: 3,
    code: "AGENT_REVOKED",
    label: "Kill Switch Active",
    description: "Agent spending access was revoked on-chain by the vault owner.",
  },
  4: {
    contractCode: 4,
    code: "MERCHANT_NOT_ALLOWED",
    label: "Merchant Not Allowlisted",
    description: "Target merchant is not in the agent's on-chain allowed_merchants list.",
  },
  5: {
    contractCode: 5,
    code: "MAX_PER_TX_EXCEEDED",
    label: "Per-Tx Cap Exceeded",
    description: "Requested payment exceeds the agent's on-chain max_per_tx guardrail.",
  },
  6: {
    contractCode: 6,
    code: "DAILY_LIMIT_EXCEEDED",
    label: "24h Rolling Cap Exceeded",
    description: "Requested payment would push rolling 24-hour spend past daily_limit.",
  },
  7: {
    contractCode: 7,
    code: "INSUFFICIENT_VAULT_BALANCE",
    label: "Insufficient Vault Funds",
    description: "The OrbitGuard vault holds fewer tokens than required for this payment.",
  },
  8: {
    contractCode: 8,
    code: "OVERFLOW",
    label: "Arithmetic Overflow",
    description: "Checked arithmetic overflow inside the contract.",
  },
  9: {
    contractCode: 9,
    code: "TOO_MANY_MERCHANTS",
    label: "Allowlist Limit Reached",
    description: "Merchant allowlist exceeds the 64-address safety limit.",
  },
};

export class OrbitGuardBlockedError extends Error {
  public readonly info: GuardrailInfo;
  public readonly rawError: string;

  constructor(info: GuardrailInfo, rawError: string) {
    super(`${info.label} (Soroban #${info.contractCode}): ${info.description}`);
    this.name = "OrbitGuardBlockedError";
    this.info = info;
    this.rawError = rawError;
  }
}

/**
 * Extracts `Error(Contract, #N)` from a Soroban simulation/transaction error string.
 */
export function parseContractError(rawError: string): GuardrailInfo | null {
  const match = rawError.match(/Error\(Contract,\s*#(\d+)\)/);
  if (!match) return null;
  const codeNum = Number(match[1]);
  return (
    ERROR_TABLE[codeNum] ?? {
      contractCode: codeNum,
      code: "UNKNOWN_CONTRACT_ERROR",
      label: `Contract Error #${codeNum}`,
      description: rawError,
    }
  );
}
