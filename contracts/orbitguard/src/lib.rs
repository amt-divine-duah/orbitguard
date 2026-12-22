#![no_std]

mod events;
mod types;

pub use events::{
    AgentReactivated, AgentRevoked, MerchantAllowed, MerchantRemoved, PaymentApproved,
    PolicyUpdated, VaultFunded, VaultWithdrawn,
};
pub use types::{
    AgentPolicy, AgentStatus, DataKey, HourlyBucket, OrbitGuardError, PaymentReceipt, SpendWindow,
    VaultInfo,
};

use soroban_sdk::{contract, contractimpl, token, Address, Env, String, Vec};

/// Seconds in one hourly bucket (60 * 60).
const BUCKET_SECONDS: u64 = 3_600;
/// Rolling window span in hours. Retaining `[current_hour - 24, current_hour]` (25 buckets)
/// guarantees conservative >= 24h enforcement across clock-hour boundaries.
const WINDOW_HOURS: u64 = 24;
/// Upper bound on allowlisted merchants per agent to keep gas deterministic.
const MAX_ALLOWED_MERCHANTS: u32 = 64;
/// Maximum UTF-8 byte length for `resource_id` emitted on-chain.
const MAX_RESOURCE_ID_LEN: u32 = 128;

/// Soroban TTL maintenance constants (~5s/ledger).
/// Note: `instance().extend_ttl()` also extends the ~20 KB contract WASM bytecode, so keeping
/// the instance bump at ~3.5 days (renewed whenever < 1.75 days remain) avoids excessive rent
/// fees under Testnet surge pricing while continuously extending active vaults.
/// Small per-agent persistent entries (`Policy`, `SpendWindow`) bump to ~7 days (renewed < 3.5 days).
const INSTANCE_LIFETIME_THRESHOLD: u32 = 30_240;
const INSTANCE_BUMP_AMOUNT: u32 = 60_480;
const PERSISTENT_LIFETIME_THRESHOLD: u32 = 60_480;
const PERSISTENT_BUMP_AMOUNT: u32 = 120_960;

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
        if !matches!(token_client.try_transfer(&owner, &vault_addr, &amount), Ok(Ok(()))) {
            return Err(OrbitGuardError::TokenTransferFailed);
        }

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

        if !matches!(token_client.try_transfer(&vault_addr, &to, &amount), Ok(Ok(()))) {
            return Err(OrbitGuardError::TokenTransferFailed);
        }
        let new_balance = balance - amount;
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

    /// Creates or replaces the complete spending policy for `agent`.
    ///
    /// Enforces `0 < max_per_tx <= daily_limit` and deduplicates `allowed_merchants`.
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
        bump_spend_window_ttl_if_present(&env, &agent);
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

    /// Atomically updates only `max_per_tx` and `daily_limit` without touching
    /// `active` (Kill Switch) or `allowed_merchants` (prevents read-modify-write races).
    pub fn update_limits(
        env: Env,
        agent: Address,
        max_per_tx: i128,
        daily_limit: i128,
    ) -> Result<(), OrbitGuardError> {
        let owner = get_owner(&env);
        owner.require_auth();

        if max_per_tx <= 0 || daily_limit <= 0 || max_per_tx > daily_limit {
            return Err(OrbitGuardError::InvalidAmount);
        }

        let mut policy = load_policy_mut(&env, &agent)?;
        policy.max_per_tx = max_per_tx;
        policy.daily_limit = daily_limit;
        let merchant_count = policy.allowed_merchants.len();
        let active = policy.active;

        save_policy(&env, &agent, &policy);
        bump_spend_window_ttl_if_present(&env, &agent);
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

    /// Adds a merchant to an existing agent's allowlist (no-op without event if already present).
    pub fn add_merchant(
        env: Env,
        agent: Address,
        merchant: Address,
    ) -> Result<(), OrbitGuardError> {
        let owner = get_owner(&env);
        owner.require_auth();

        let mut policy = load_policy_mut(&env, &agent)?;
        if contains_address(&policy.allowed_merchants, &merchant) {
            extend_instance_ttl(&env);
            return Ok(());
        }
        if policy.allowed_merchants.len() >= MAX_ALLOWED_MERCHANTS {
            return Err(OrbitGuardError::TooManyMerchants);
        }

        policy.allowed_merchants.push_back(merchant.clone());
        let merchant_count = policy.allowed_merchants.len();
        save_policy(&env, &agent, &policy);
        extend_instance_ttl(&env);

        MerchantAllowed {
            agent,
            merchant,
            merchant_count,
        }
        .publish(&env);

        Ok(())
    }

    /// Removes a merchant from an existing agent's allowlist using O(1) swap-remove
    /// (no-op without event if the merchant was not allowlisted).
    pub fn remove_merchant(
        env: Env,
        agent: Address,
        merchant: Address,
    ) -> Result<(), OrbitGuardError> {
        let owner = get_owner(&env);
        owner.require_auth();

        let mut policy = load_policy_mut(&env, &agent)?;
        let Some(idx) = find_address_index(&policy.allowed_merchants, &merchant) else {
            extend_instance_ttl(&env);
            return Ok(());
        };

        let last_idx = policy.allowed_merchants.len() - 1;
        if idx != last_idx {
            let last = policy.allowed_merchants.get(last_idx).unwrap();
            policy.allowed_merchants.set(idx, last);
        }
        policy.allowed_merchants.pop_back();
        let merchant_count = policy.allowed_merchants.len();

        save_policy(&env, &agent, &policy);
        extend_instance_ttl(&env);

        MerchantRemoved {
            agent,
            merchant,
            merchant_count,
        }
        .publish(&env);

        Ok(())
    }

    /// Instant on-chain Kill Switch: immediately blocks all future payments from `agent`.
    pub fn revoke_agent(env: Env, agent: Address) -> Result<(), OrbitGuardError> {
        let owner = get_owner(&env);
        owner.require_auth();

        let mut policy = load_policy_mut(&env, &agent)?;
        if !policy.active {
            extend_instance_ttl(&env);
            return Ok(());
        }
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

        let mut policy = load_policy_mut(&env, &agent)?;
        if policy.active {
            extend_instance_ttl(&env);
            return Ok(());
        }
        policy.active = true;
        save_policy(&env, &agent, &policy);
        bump_spend_window_ttl_if_present(&env, &agent);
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
    /// Guardrail check order (cheap/policy-only checks run before loading `SpendWindow`):
    /// 1. `agent.require_auth()` (agent signs with its own restricted key)
    /// 2. `amount > 0` and `0 < resource_id.len() <= 128`
    /// 3. Policy exists & `policy.active == true` (Kill Switch check)
    /// 4. `merchant` is in `policy.allowed_merchants`
    /// 5. `amount <= policy.max_per_tx`
    /// 6. Rolling 24-hour `spent_24h + amount <= policy.daily_limit`
    /// 7. Vault balance `>= amount`
    ///
    /// Follows Checks-Effects-Interactions: updates spend state before calling `token.try_transfer`.
    pub fn pay(
        env: Env,
        agent: Address,
        merchant: Address,
        amount: i128,
        resource_id: String,
    ) -> Result<PaymentReceipt, OrbitGuardError> {
        agent.require_auth();

        if amount <= 0 {
            return Err(OrbitGuardError::InvalidAmount);
        }
        if resource_id.is_empty() || resource_id.len() > MAX_RESOURCE_ID_LEN {
            return Err(OrbitGuardError::InvalidResource);
        }

        // Load policy first and fail fast on revoked/disallowed/over-per-tx calls before touching SpendWindow.
        let policy = load_policy_mut(&env, &agent)?;
        validate_policy_static(&policy, &merchant, amount)?;

        let now = env.ledger().timestamp();
        let current_hour = now / BUCKET_SECONDS;
        let window = load_spend_window_readonly(&env, &agent);
        let (updated_buckets, new_spent_24h) =
            prune_and_record(&env, &window.buckets, current_hour, amount)?;

        if new_spent_24h > policy.daily_limit {
            return Err(OrbitGuardError::DailyLimitExceeded);
        }
        let remaining_24h = policy
            .daily_limit
            .checked_sub(new_spent_24h)
            .ok_or(OrbitGuardError::Overflow)?;

        let token_client = get_token_client(&env);
        let vault_addr = env.current_contract_address();
        if token_client.balance(&vault_addr) < amount {
            return Err(OrbitGuardError::InsufficientVaultBalance);
        }

        // Effects: persist updated rolling window & lifetime counters before external token call.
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

        // Interactions: settle via SEP-41 token contract; map any token error to TokenTransferFailed (#11).
        if !matches!(
            token_client.try_transfer(&vault_addr, &merchant, &amount),
            Ok(Ok(()))
        ) {
            return Err(OrbitGuardError::TokenTransferFailed);
        }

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
    // Pure Read-Only Inspection Views (No Storage / TTL Mutations)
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

    /// Returns the raw `AgentPolicy` configured for `agent` without mutating TTLs.
    pub fn get_policy(env: Env, agent: Address) -> Result<AgentPolicy, OrbitGuardError> {
        load_policy_readonly(&env, &agent)
    }

    /// Returns policy + live rolling 24-hour spend metrics + vault balance for `agent`.
    pub fn get_agent_status(env: Env, agent: Address) -> Result<AgentStatus, OrbitGuardError> {
        let policy = load_policy_readonly(&env, &agent)?;
        let window = load_spend_window_readonly(&env, &agent);
        let current_hour = env.ledger().timestamp() / BUCKET_SECONDS;
        let spent_24h = sum_active_buckets(&window.buckets, current_hour)?;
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

    /// Pure dry-run guardrail evaluator returning `Ok(())` if `pay` would succeed,
    /// or the exact `OrbitGuardError` explaining why it would be blocked.
    pub fn can_pay(
        env: Env,
        agent: Address,
        merchant: Address,
        amount: i128,
    ) -> Result<(), OrbitGuardError> {
        if amount <= 0 {
            return Err(OrbitGuardError::InvalidAmount);
        }
        let policy = load_policy_readonly(&env, &agent)?;
        validate_policy_static(&policy, &merchant, amount)?;

        let window = load_spend_window_readonly(&env, &agent);
        let current_hour = env.ledger().timestamp() / BUCKET_SECONDS;
        let spent_24h = sum_active_buckets(&window.buckets, current_hour)?;
        let projected = spent_24h
            .checked_add(amount)
            .ok_or(OrbitGuardError::Overflow)?;
        if projected > policy.daily_limit {
            return Err(OrbitGuardError::DailyLimitExceeded);
        }

        let vault_balance = get_token_client(&env).balance(&env.current_contract_address());
        if vault_balance < amount {
            return Err(OrbitGuardError::InsufficientVaultBalance);
        }
        Ok(())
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

fn load_policy_readonly(env: &Env, agent: &Address) -> Result<AgentPolicy, OrbitGuardError> {
    let key = DataKey::Policy(agent.clone());
    env.storage()
        .persistent()
        .get(&key)
        .ok_or(OrbitGuardError::AgentNotRegistered)
}

fn load_policy_mut(env: &Env, agent: &Address) -> Result<AgentPolicy, OrbitGuardError> {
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

fn load_spend_window_readonly(env: &Env, agent: &Address) -> SpendWindow {
    let key = DataKey::SpendWindow(agent.clone());
    env.storage()
        .persistent()
        .get::<DataKey, SpendWindow>(&key)
        .unwrap_or_else(|| SpendWindow {
            buckets: Vec::new(env),
            total_spent_lifetime: 0,
            tx_count: 0,
        })
}

fn bump_spend_window_ttl_if_present(env: &Env, agent: &Address) {
    let key = DataKey::SpendWindow(agent.clone());
    if env.storage().persistent().has(&key) {
        env.storage()
            .persistent()
            .extend_ttl(&key, PERSISTENT_LIFETIME_THRESHOLD, PERSISTENT_BUMP_AMOUNT);
    }
}

fn save_spend_window(env: &Env, agent: &Address, window: &SpendWindow) {
    let key = DataKey::SpendWindow(agent.clone());
    env.storage().persistent().set(&key, window);
    env.storage()
        .persistent()
        .extend_ttl(&key, PERSISTENT_LIFETIME_THRESHOLD, PERSISTENT_BUMP_AMOUNT);
}

fn find_address_index(list: &Vec<Address>, target: &Address) -> Option<u32> {
    for (idx, item) in list.iter().enumerate() {
        if item == *target {
            return Some(idx as u32);
        }
    }
    None
}

fn contains_address(list: &Vec<Address>, target: &Address) -> bool {
    find_address_index(list, target).is_some()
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

fn validate_policy_static(
    policy: &AgentPolicy,
    merchant: &Address,
    amount: i128,
) -> Result<(), OrbitGuardError> {
    if !policy.active {
        return Err(OrbitGuardError::AgentRevoked);
    }
    if !contains_address(&policy.allowed_merchants, merchant) {
        return Err(OrbitGuardError::MerchantNotAllowed);
    }
    if amount > policy.max_per_tx {
        return Err(OrbitGuardError::MaxPerTxExceeded);
    }
    Ok(())
}

/// Pure sum over active buckets in `[current_hour - 24, current_hour]` (conservative >= 24h window).
fn sum_active_buckets(
    buckets: &Vec<HourlyBucket>,
    current_hour: u64,
) -> Result<i128, OrbitGuardError> {
    let mut sum: i128 = 0;
    for bucket in buckets.iter() {
        if bucket.hour_index.saturating_add(WINDOW_HOURS) >= current_hour {
            sum = sum
                .checked_add(bucket.amount)
                .ok_or(OrbitGuardError::Overflow)?;
        }
    }
    Ok(sum)
}

/// Single-pass prune + current-hour merge returning `(updated_buckets, new_spent_24h)`.
/// Retains buckets where `hour_index + 24 >= current_hour` (at most 25 buckets) so an agent
/// can never exceed `daily_limit` across any 86,400-second span.
fn prune_and_record(
    env: &Env,
    buckets: &Vec<HourlyBucket>,
    current_hour: u64,
    amount: i128,
) -> Result<(Vec<HourlyBucket>, i128), OrbitGuardError> {
    let mut out = Vec::new(env);
    let mut sum: i128 = 0;
    let mut merged = false;

    for mut bucket in buckets.iter() {
        if bucket.hour_index.saturating_add(WINDOW_HOURS) >= current_hour {
            if bucket.hour_index == current_hour {
                bucket.amount = bucket
                    .amount
                    .checked_add(amount)
                    .ok_or(OrbitGuardError::Overflow)?;
                merged = true;
            }
            sum = sum
                .checked_add(bucket.amount)
                .ok_or(OrbitGuardError::Overflow)?;
            out.push_back(bucket);
        }
    }

    if !merged {
        sum = sum.checked_add(amount).ok_or(OrbitGuardError::Overflow)?;
        out.push_back(HourlyBucket {
            hour_index: current_hour,
            amount,
        });
    }

    Ok((out, sum))
}

#[cfg(test)]
mod test;
