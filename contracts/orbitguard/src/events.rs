use soroban_sdk::{contractevent, Address, String};

/// Emitted when the vault owner deposits tokens into the OrbitGuard vault.
#[contractevent(topics = ["orbitguard", "funded"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultFunded {
    #[topic]
    pub owner: Address,
    pub amount: i128,
    pub new_balance: i128,
}

/// Emitted when the vault owner withdraws tokens from the OrbitGuard vault.
#[contractevent(topics = ["orbitguard", "withdrawn"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultWithdrawn {
    #[topic]
    pub owner: Address,
    pub to: Address,
    pub amount: i128,
    pub new_balance: i128,
}

/// Emitted whenever an agent's spend policy or limits are created or updated.
#[contractevent(topics = ["orbitguard", "policy_updated"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyUpdated {
    #[topic]
    pub agent: Address,
    pub max_per_tx: i128,
    pub daily_limit: i128,
    pub merchant_count: u32,
    pub active: bool,
}

/// Emitted when a specific merchant is added to an agent's allowlist.
#[contractevent(topics = ["orbitguard", "merchant_allowed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MerchantAllowed {
    #[topic]
    pub agent: Address,
    #[topic]
    pub merchant: Address,
    pub merchant_count: u32,
}

/// Emitted when a specific merchant is removed from an agent's allowlist.
#[contractevent(topics = ["orbitguard", "merchant_removed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MerchantRemoved {
    #[topic]
    pub agent: Address,
    #[topic]
    pub merchant: Address,
    pub merchant_count: u32,
}

/// Emitted when the owner engages the instant on-chain Kill Switch for an agent.
#[contractevent(topics = ["orbitguard", "agent_revoked"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentRevoked {
    #[topic]
    pub agent: Address,
    pub owner: Address,
    pub timestamp: u64,
}

/// Emitted when the owner re-enables a previously revoked agent.
#[contractevent(topics = ["orbitguard", "agent_reactivated"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentReactivated {
    #[topic]
    pub agent: Address,
    pub owner: Address,
    pub timestamp: u64,
}

/// Emitted when an agent payment passes all on-chain guardrails and settles to the merchant.
#[contractevent(topics = ["orbitguard", "payment_approved"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PaymentApproved {
    #[topic]
    pub agent: Address,
    #[topic]
    pub merchant: Address,
    pub amount: i128,
    pub resource_id: String,
    pub spent_24h: i128,
    pub remaining_24h: i128,
    pub timestamp: u64,
}
