export interface KnownMerchant {
  address: string;
  name: string;
  endpoints: string[];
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
  guardrailCode?: string;
  contractErrorCode?: number;
  reason: string;
  httpStatus?: number;
}

export interface DashboardState {
  network: string;
  rpcUrl: string;
  contractId: string;
  contractExplorerUrl: string;
  token: {
    id: string;
    symbol: string;
    decimals: number;
  };
  identities: {
    owner: string;
    agent: string;
    knownMerchants: KnownMerchant[];
  };
  vault: {
    owner: string;
    token: string;
    balance: string;
    balanceDisplay: string;
  };
  agent: {
    policy: {
      maxPerTx: string;
      dailyLimit: string;
      maxPerTxDisplay: string;
      dailyLimitDisplay: string;
      allowedMerchants: string[];
      active: boolean;
    };
    spent24h: string;
    remaining24h: string;
    totalSpentLifetime: string;
    spent24hDisplay: string;
    remaining24hDisplay: string;
    totalSpentLifetimeDisplay: string;
    txCount: number;
    vaultBalance: string;
  };
  stats: {
    approvedCount: number;
    blockedCount: number;
    totalAttempts: number;
  };
  demoRunning: boolean;
  events: FirewallAuditEvent[];
}

export interface DemoProgress {
  running: boolean;
  step: number;
  total: number;
  message: string;
}
