use soroban_sdk::{contracterror, contracttype, Address, String, Vec};

/// Persistent and instance storage keys for the OrbitGuard Vault.
///
/// - `Owner` and `Token` live in **instance storage** (small, immutable contract config).
/// - `Policy(agent)` and `SpendWindow(agent)` live in **persistent storage** so the
///   vault can scale across many agents without hitting instance size limits.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Owner,
    Token,
    Policy(Address),
    SpendWindow(Address),
}

/// On-chain spending guardrails assigned by the vault owner to an AI agent.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentPolicy {
    /// Maximum token amount (in smallest units, e.g. stroops / 1e-7) allowed in a single call.
    pub max_per_tx: i128,
    /// Maximum cumulative token amount allowed within any rolling 24-hour window.
    pub daily_limit: i128,
    /// Allowlist of merchant addresses this agent is permitted to pay.
    pub allowed_merchants: Vec<Address>,
    /// Kill Switch flag. When `false`, every `pay` call from this agent reverts immediately.
    pub active: bool,
}

/// A single 1-hour bucket inside an agent's conservative rolling 24-hour spend tracker.
///
/// Retaining 25 hourly buckets (`[current_hour - 24, current_hour]`) guarantees O(1) storage
/// and compute while ensuring an agent can NEVER exceed `daily_limit` inside any true 24h span.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HourlyBucket {
    /// Ledger timestamp divided by 3600 (UTC hour index).
    pub hour_index: u64,
    /// Cumulative spend recorded during this hour.
    pub amount: i128,
}

/// Rolling 24-hour spend tracker plus lifetime telemetry for an agent.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SpendWindow {
    pub buckets: Vec<HourlyBucket>,
    pub total_spent_lifetime: i128,
    pub tx_count: u64,
}

/// Snapshot of the vault's owner, configured token, and current token balance.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultInfo {
    pub owner: Address,
    pub token: Address,
    pub balance: i128,
}

/// Combined policy + live rolling spend status returned to the dashboard and proxy.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentStatus {
    pub policy: AgentPolicy,
    pub spent_24h: i128,
    pub remaining_24h: i128,
    pub total_spent_lifetime: i128,
    pub tx_count: u64,
    pub vault_balance: i128,
}

/// Receipt returned by a successful `pay` invocation.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PaymentReceipt {
    pub agent: Address,
    pub merchant: Address,
    pub amount: i128,
    pub resource_id: String,
    pub spent_24h: i128,
    pub remaining_24h: i128,
    pub timestamp: u64,
}

/// Typed on-chain errors so the x402 proxy and dashboard can explain exactly
/// which firewall guardrail blocked an agent payment.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum OrbitGuardError {
    /// Amount or policy limit is <= 0, or `max_per_tx > daily_limit`.
    InvalidAmount = 1,
    /// No policy has been configured for this agent address.
    AgentNotRegistered = 2,
    /// Kill Switch is engaged (`policy.active == false`).
    AgentRevoked = 3,
    /// Target merchant is not present in `policy.allowed_merchants`.
    MerchantNotAllowed = 4,
    /// Requested payment exceeds `policy.max_per_tx`.
    MaxPerTxExceeded = 5,
    /// Requested payment would exceed the rolling 24-hour `policy.daily_limit`.
    DailyLimitExceeded = 6,
    /// Vault holds fewer tokens than the requested payment or withdrawal.
    InsufficientVaultBalance = 7,
    /// Checked arithmetic overflow.
    Overflow = 8,
    /// Merchant allowlist exceeds the safety cap (64 addresses).
    TooManyMerchants = 9,
    /// Resource identifier is empty or exceeds the 128-byte safety bound.
    InvalidResource = 10,
    /// Underlying SEP-41 token transfer failed (e.g. missing trustline or frozen account).
    TokenTransferFailed = 11,
}
