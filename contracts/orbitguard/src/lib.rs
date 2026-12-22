#![no_std]

mod events;
mod types;

pub use events::{
    AgentReactivated, AgentRevoked, PaymentApproved, PolicyUpdated, VaultFunded, VaultWithdrawn,
};
pub use types::{
    AgentPolicy, AgentStatus, DataKey, HourlyBucket, OrbitGuardError, PaymentReceipt, SpendWindow,
    VaultInfo,
};

use soroban_sdk::{contract, contractimpl, token, Address, Env, String, Vec};

/// Seconds in one hourly bucket (60 * 60).
const BUCKET_SECONDS: u64 = 3_600;
/// Number of hourly buckets in a rolling 24-hour spend window.
const WINDOW_HOURS: u64 = 24;
/// Upper bound on allowlisted merchants per agent to keep gas deterministic.
const MAX_ALLOWED_MERCHANTS: u32 = 64;

/// Soroban TTL maintenance constants (~5s/ledger -> 17,280 ledgers ≈ 1 day, 518,400 ≈ 30 days).
const INSTANCE_LIFETIME_THRESHOLD: u32 = 17_280;
const INSTANCE_BUMP_AMOUNT: u32 = 518_400;
const PERSISTENT_LIFETIME_THRESHOLD: u32 = 17_280;
const PERSISTENT_BUMP_AMOUNT: u32 = 518_400;

/// OrbitGuard Vault & Policy Contract (Stellar Protocol 30 / Soroban SDK 30).
///
/// Gives AI agents bounded, revocable spending power over a SEP-41 token vault
/// (such as Testnet USDC or wrapped XLM) without ever exposing the owner's private key.
#[contract]
pub struct OrbitGuardVault;

#[contractimpl]
impl OrbitGuardVault {
    /// Atomically initializes the vault on deployment with its `owner` and SEP-41 `token`.
    ///
    /// Using Soroban's `__constructor` prevents front-running an uninitialized contract.
    pub fn __constructor(env: Env, owner: Address, token: Address) {
        env.storage().instance().set(&DataKey::Owner, &owner);
        env.storage().instance().set(&DataKey::Token, &token);
        extend_instance_ttl(&env);
    }

    // -------------------------------------------------------------------------
    // Vault Treasury (Owner-only)
    // -------------------------------------------------------------------------

    /// Deposits `amount` of the configured SEP-41 token from `owner` into the vault.
    pub fn fund(env: Env, amount: i128) -> Result<i128, OrbitGuardError> {
        if amount <= 0 {
            return Err(OrbitGuardError::InvalidAmount);
        }

        let owner = get_owner(&env);
        owner.require_auth();

        let token_client = get_token_client(&env);
        let vault_addr = env.current_contract_address();
        token_client.transfer(&owner, &vault_addr, &amount);

        let new_balance = token_client.balance(&vault_addr);
        extend_instance_ttl(&env);

        VaultFunded {
            owner,
            amount,
            new_balance,
        }
        .publish(&env);

        Ok(new_balance)
    }

    /// Withdraws `amount` from the vault back to `to`. Only callable by the vault owner.
    pub fn withdraw(env: Env, to: Address, amount: i128) -> Result<i128, OrbitGuardError> {
        if amount <= 0 {
            return Err(OrbitGuardError::InvalidAmount);
        }

        let owner = get_owner(&env);
        owner.require_auth();

        let token_client = get_token_client(&env);
        let vault_addr = env.current_contract_address();
        let balance = token_client.balance(&vault_addr);
        if balance < amount {
            return Err(OrbitGuardError::InsufficientVaultBalance);
        }

        token_client.transfer(&vault_addr, &to, &amount);
        let new_balance = token_client.balance(&vault_addr);
        extend_instance_ttl(&env);

        VaultWithdrawn {
            owner,
            to,
            amount,
            new_balance,
        }
        .publish(&env);

        Ok(new_balance)
    }

    // -------------------------------------------------------------------------
    // Policy & Kill Switch Management (Owner-only)
    // -------------------------------------------------------------------------

    /// Creates or updates the spending policy for `agent`.
    ///
    /// Enforces that `0 < max_per_tx <= daily_limit` and deduplicates `allowed_merchants`.
    pub fn set_policy(
        env: Env,
        agent: Address,
        max_per_tx: i128,
        daily_limit: i128,
        allowed_merchants: Vec<Address>,
        active: bool,
    ) -> Result<(), OrbitGuardError> {
        let owner = get_owner(&env);
        owner.require_auth();

        if max_per_tx <= 0 || daily_limit <= 0 || max_per_tx > daily_limit {
            return Err(OrbitGuardError::InvalidAmount);
        }

        let deduped = dedupe_addresses(&env, &allowed_merchants)?;
        let merchant_count = deduped.len();

        let policy = AgentPolicy {
            max_per_tx,
            daily_limit,
            allowed_merchants: deduped,
            active,
        };

        save_policy(&env, &agent, &policy);
        extend_instance_ttl(&env);

        PolicyUpdated {
            agent,
            max_per_tx,
            daily_limit,
            merchant_count,
            active,
        }
        .publish(&env);

        Ok(())
    }

    /// Adds a merchant to an existing agent's allowlist (no-op if already present).
    pub fn add_merchant(
        env: Env,
        agent: Address,
        merchant: Address,
    ) -> Result<(), OrbitGuardError> {
        let owner = get_owner(&env);
        owner.require_auth();

        let mut policy = load_policy(&env, &agent)?;
        if !contains_address(&policy.allowed_merchants, &merchant) {
            if policy.allowed_merchants.len() >= MAX_ALLOWED_MERCHANTS {
                return Err(OrbitGuardError::TooManyMerchants);
            }
            policy.allowed_merchants.push_back(merchant);
            save_policy(&env, &agent, &policy);
        }
        extend_instance_ttl(&env);

        PolicyUpdated {
            agent,
            max_per_tx: policy.max_per_tx,
            daily_limit: policy.daily_limit,
            merchant_count: policy.allowed_merchants.len(),
            active: policy.active,
        }
        .publish(&env);

        Ok(())
    }

    /// Removes a merchant from an existing agent's allowlist.
    pub fn remove_merchant(
        env: Env,
        agent: Address,
        merchant: Address,
    ) -> Result<(), OrbitGuardError> {
        let owner = get_owner(&env);
        owner.require_auth();

        let mut policy = load_policy(&env, &agent)?;
        let mut updated = Vec::new(&env);
        for addr in policy.allowed_merchants.iter() {
            if addr != merchant {
                updated.push_back(addr);
            }
        }
        policy.allowed_merchants = updated;
        save_policy(&env, &agent, &policy);
        extend_instance_ttl(&env);

        PolicyUpdated {
            agent,
            max_per_tx: policy.max_per_tx,
            daily_limit: policy.daily_limit,
            merchant_count: policy.allowed_merchants.len(),
            active: policy.active,
        }
        .publish(&env);

        Ok(())
    }

    /// Instant on-chain Kill Switch: immediately blocks all future payments from `agent`.
    pub fn revoke_agent(env: Env, agent: Address) -> Result<(), OrbitGuardError> {
        let owner = get_owner(&env);
        owner.require_auth();

        let mut policy = load_policy(&env, &agent)?;
        policy.active = false;
        save_policy(&env, &agent, &policy);
        extend_instance_ttl(&env);

        AgentRevoked {
            agent,
            owner,
            timestamp: env.ledger().timestamp(),
        }
        .publish(&env);

        Ok(())
    }

    /// Re-enables a previously revoked agent without wiping its limits or allowlist.
    pub fn reactivate_agent(env: Env, agent: Address) -> Result<(), OrbitGuardError> {
        let owner = get_owner(&env);
        owner.require_auth();

        let mut policy = load_policy(&env, &agent)?;
        policy.active = true;
        save_policy(&env, &agent, &policy);
        extend_instance_ttl(&env);

        AgentReactivated {
            agent,
            owner,
            timestamp: env.ledger().timestamp(),
        }
        .publish(&env);

        Ok(())
    }

    // -------------------------------------------------------------------------
    // Agent Payment Execution (Agent-authenticated)
    // -------------------------------------------------------------------------

    /// Executes a policy-checked payment from the vault to `merchant` on behalf of `agent`.
    ///
    /// Guardrail check order:
    /// 1. `agent.require_auth()` (agent signs with its own restricted key)
    /// 2. `amount > 0`
    /// 3. Policy exists & `policy.active == true` (Kill Switch check)
    /// 4. `merchant` is in `policy.allowed_merchants`
    /// 5. `amount <= policy.max_per_tx`
    /// 6. Rolling 24-hour `spent_24h + amount <= policy.daily_limit`
    /// 7. Vault balance `>= amount`
    ///
    /// Follows Checks-Effects-Interactions: updates spend state before calling `token.transfer`.
    pub fn pay(
        env: Env,
        agent: Address,
        merchant: Address,
        amount: i128,
        resource_id: String,
    ) -> Result<PaymentReceipt, OrbitGuardError> {
        agent.require_auth();

        let now = env.ledger().timestamp();
        let current_hour = now / BUCKET_SECONDS;

        let policy = load_policy(&env, &agent)?;
        let window = load_spend_window(&env, &agent);
        let (pruned_buckets, spent_before) = prune_and_sum(&env, &window.buckets, current_hour)?;

        validate_payment(&env, &policy, &merchant, amount, spent_before)?;

        let new_spent_24h = spent_before
            .checked_add(amount)
            .ok_or(OrbitGuardError::Overflow)?;
        let remaining_24h = policy
            .daily_limit
            .checked_sub(new_spent_24h)
            .ok_or(OrbitGuardError::Overflow)?;

        // Effects: persist updated rolling 24h bucket and lifetime counters before external token call.
        let updated_buckets = record_in_bucket(&env, pruned_buckets, current_hour, amount)?;
        let updated_window = SpendWindow {
            buckets: updated_buckets,
            total_spent_lifetime: window
                .total_spent_lifetime
                .checked_add(amount)
                .ok_or(OrbitGuardError::Overflow)?,
            tx_count: window
                .tx_count
                .checked_add(1)
                .ok_or(OrbitGuardError::Overflow)?,
        };
        save_spend_window(&env, &agent, &updated_window);
        extend_instance_ttl(&env);

        // Interactions: settle payment from vault to merchant via SEP-41 token contract.
        let token_client = get_token_client(&env);
        let vault_addr = env.current_contract_address();
        token_client.transfer(&vault_addr, &merchant, &amount);

        PaymentApproved {
            agent: agent.clone(),
            merchant: merchant.clone(),
            amount,
            resource_id: resource_id.clone(),
            spent_24h: new_spent_24h,
            remaining_24h,
            timestamp: now,
        }
        .publish(&env);

        Ok(PaymentReceipt {
            agent,
            merchant,
            amount,
            resource_id,
            spent_24h: new_spent_24h,
            remaining_24h,
            timestamp: now,
        })
    }

    // -------------------------------------------------------------------------
    // Read-only Inspection Views (Dashboard & Proxy)
    // -------------------------------------------------------------------------

    /// Returns the vault's owner, token address, and current token balance.
    pub fn get_vault_info(env: Env) -> VaultInfo {
        let owner = get_owner(&env);
        let token = get_token_address(&env);
        let balance = token::Client::new(&env, &token).balance(&env.current_contract_address());
        VaultInfo {
            owner,
            token,
            balance,
        }
    }

    /// Returns the raw `AgentPolicy` configured for `agent`.
    pub fn get_policy(env: Env, agent: Address) -> Result<AgentPolicy, OrbitGuardError> {
        load_policy(&env, &agent)
    }

    /// Returns policy + live rolling 24-hour spend metrics + vault balance for `agent`.
    pub fn get_agent_status(env: Env, agent: Address) -> Result<AgentStatus, OrbitGuardError> {
        let policy = load_policy(&env, &agent)?;
        let window = load_spend_window(&env, &agent);
        let current_hour = env.ledger().timestamp() / BUCKET_SECONDS;
        let (_, spent_24h) = prune_and_sum(&env, &window.buckets, current_hour)?;
        let remaining_24h = if spent_24h >= policy.daily_limit {
            0
        } else {
            policy.daily_limit - spent_24h
        };
        let vault_balance = get_token_client(&env).balance(&env.current_contract_address());

        Ok(AgentStatus {
            policy,
            spent_24h,
            remaining_24h,
            total_spent_lifetime: window.total_spent_lifetime,
            tx_count: window.tx_count,
            vault_balance,
        })
    }

    /// Dry-run guardrail evaluator returning `Ok(())` if `pay` would succeed,
    /// or the exact `OrbitGuardError` explaining why it would be blocked.
    pub fn can_pay(
        env: Env,
        agent: Address,
        merchant: Address,
        amount: i128,
    ) -> Result<(), OrbitGuardError> {
        let policy = load_policy(&env, &agent)?;
        let window = load_spend_window(&env, &agent);
        let current_hour = env.ledger().timestamp() / BUCKET_SECONDS;
        let (_, spent_24h) = prune_and_sum(&env, &window.buckets, current_hour)?;
        validate_payment(&env, &policy, &merchant, amount, spent_24h)
    }
}

// -----------------------------------------------------------------------------
// Internal Helpers
// -----------------------------------------------------------------------------

fn get_owner(env: &Env) -> Address {
    env.storage()
        .instance()
        .get(&DataKey::Owner)
        .expect("vault owner not initialized")
}

fn get_token_address(env: &Env) -> Address {
    env.storage()
        .instance()
        .get(&DataKey::Token)
        .expect("vault token not initialized")
}

fn get_token_client<'a>(env: &'a Env) -> token::Client<'a> {
    token::Client::new(env, &get_token_address(env))
}

fn extend_instance_ttl(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_LIFETIME_THRESHOLD, INSTANCE_BUMP_AMOUNT);
}

fn load_policy(env: &Env, agent: &Address) -> Result<AgentPolicy, OrbitGuardError> {
    let key = DataKey::Policy(agent.clone());
    let policy: AgentPolicy = env
        .storage()
        .persistent()
        .get(&key)
        .ok_or(OrbitGuardError::AgentNotRegistered)?;
    env.storage()
        .persistent()
        .extend_ttl(&key, PERSISTENT_LIFETIME_THRESHOLD, PERSISTENT_BUMP_AMOUNT);
    Ok(policy)
}

fn save_policy(env: &Env, agent: &Address, policy: &AgentPolicy) {
    let key = DataKey::Policy(agent.clone());
    env.storage().persistent().set(&key, policy);
    env.storage()
        .persistent()
        .extend_ttl(&key, PERSISTENT_LIFETIME_THRESHOLD, PERSISTENT_BUMP_AMOUNT);
}

fn load_spend_window(env: &Env, agent: &Address) -> SpendWindow {
    let key = DataKey::SpendWindow(agent.clone());
    if let Some(window) = env.storage().persistent().get::<DataKey, SpendWindow>(&key) {
        env.storage()
            .persistent()
            .extend_ttl(&key, PERSISTENT_LIFETIME_THRESHOLD, PERSISTENT_BUMP_AMOUNT);
        window
    } else {
        SpendWindow {
            buckets: Vec::new(env),
            total_spent_lifetime: 0,
            tx_count: 0,
        }
    }
}

fn save_spend_window(env: &Env, agent: &Address, window: &SpendWindow) {
    let key = DataKey::SpendWindow(agent.clone());
    env.storage().persistent().set(&key, window);
    env.storage()
        .persistent()
        .extend_ttl(&key, PERSISTENT_LIFETIME_THRESHOLD, PERSISTENT_BUMP_AMOUNT);
}

fn contains_address(list: &Vec<Address>, target: &Address) -> bool {
    for item in list.iter() {
        if item == *target {
            return true;
        }
    }
    false
}

fn dedupe_addresses(env: &Env, list: &Vec<Address>) -> Result<Vec<Address>, OrbitGuardError> {
    let mut out = Vec::new(env);
    for addr in list.iter() {
        if !contains_address(&out, &addr) {
            if out.len() >= MAX_ALLOWED_MERCHANTS {
                return Err(OrbitGuardError::TooManyMerchants);
            }
            out.push_back(addr);
        }
    }
    Ok(out)
}

/// Drops buckets older than `WINDOW_HOURS` (24h) and sums remaining spend.
fn prune_and_sum(
    env: &Env,
    buckets: &Vec<HourlyBucket>,
    current_hour: u64,
) -> Result<(Vec<HourlyBucket>, i128), OrbitGuardError> {
    let mut kept = Vec::new(env);
    let mut sum: i128 = 0;

    for bucket in buckets.iter() {
        // Keep buckets whose hour_index falls within [current_hour - 23, current_hour].
        if bucket.hour_index.saturating_add(WINDOW_HOURS) > current_hour {
            sum = sum
                .checked_add(bucket.amount)
                .ok_or(OrbitGuardError::Overflow)?;
            kept.push_back(bucket);
        }
    }

    Ok((kept, sum))
}

fn record_in_bucket(
    env: &Env,
    buckets: Vec<HourlyBucket>,
    current_hour: u64,
    amount: i128,
) -> Result<Vec<HourlyBucket>, OrbitGuardError> {
    let mut out = Vec::new(env);
    let mut merged = false;

    for mut bucket in buckets.iter() {
        if bucket.hour_index == current_hour {
            bucket.amount = bucket
                .amount
                .checked_add(amount)
                .ok_or(OrbitGuardError::Overflow)?;
            merged = true;
        }
        out.push_back(bucket);
    }

    if !merged {
        out.push_back(HourlyBucket {
            hour_index: current_hour,
            amount,
        });
    }

    Ok(out)
}

fn validate_payment(
    env: &Env,
    policy: &AgentPolicy,
    merchant: &Address,
    amount: i128,
    spent_24h: i128,
) -> Result<(), OrbitGuardError> {
    if amount <= 0 {
        return Err(OrbitGuardError::InvalidAmount);
    }
    if !policy.active {
        return Err(OrbitGuardError::AgentRevoked);
    }
    if !contains_address(&policy.allowed_merchants, merchant) {
        return Err(OrbitGuardError::MerchantNotAllowed);
    }
    if amount > policy.max_per_tx {
        return Err(OrbitGuardError::MaxPerTxExceeded);
    }
    let projected = spent_24h
        .checked_add(amount)
        .ok_or(OrbitGuardError::Overflow)?;
    if projected > policy.daily_limit {
        return Err(OrbitGuardError::DailyLimitExceeded);
    }

    let vault_balance = get_token_client(env).balance(&env.current_contract_address());
    if vault_balance < amount {
        return Err(OrbitGuardError::InsufficientVaultBalance);
    }

    Ok(())
}

#[cfg(test)]
mod test;
