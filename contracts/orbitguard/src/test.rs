#![cfg(test)]

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger},
    token::{Client as TokenClient, StellarAssetClient},
    vec, Address, Env, String,
};

/// 1 USDC in Stellar 7-decimal stroops (10_000_000).
const ONE_USDC: i128 = 10_000_000;
const QUARTER_USDC: i128 = 2_500_000;

struct TestFixture<'a> {
    env: Env,
    owner: Address,
    agent: Address,
    approved_merchant: Address,
    unapproved_merchant: Address,
    token_id: Address,
    vault_id: Address,
    _marker: core::marker::PhantomData<&'a ()>,
}

impl<'a> TestFixture<'a> {
    fn setup() -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().with_mut(|li| {
            li.timestamp = 1_766_380_800; // 2025-12-22 05:20:00 UTC
        });

        let owner = Address::generate(&env);
        let agent = Address::generate(&env);
        let approved_merchant = Address::generate(&env);
        let unapproved_merchant = Address::generate(&env);

        let token_admin = Address::generate(&env);
        let sac = env.register_stellar_asset_contract_v2(token_admin);
        let token_id = sac.address();

        // Mint 100 USDC to the vault owner.
        StellarAssetClient::new(&env, &token_id).mint(&owner, &(100 * ONE_USDC));

        // Deploy OrbitGuardVault with atomic __constructor(owner, token).
        let vault_id = env.register(OrbitGuardVault, (&owner, &token_id));

        Self {
            env,
            owner,
            agent,
            approved_merchant,
            unapproved_merchant,
            token_id,
            vault_id,
            _marker: core::marker::PhantomData,
        }
    }

    fn client(&self) -> OrbitGuardVaultClient<'_> {
        OrbitGuardVaultClient::new(&self.env, &self.vault_id)
    }

    fn token(&self) -> TokenClient<'_> {
        TokenClient::new(&self.env, &self.token_id)
    }

    fn fund_and_configure_default(&self) {
        let client = self.client();
        client.fund(&(10 * ONE_USDC));
        client.set_policy(
            &self.agent,
            &(5_000_000), // 0.50 USDC max per tx
            &(ONE_USDC),  // 1.00 USDC rolling 24h cap
            &vec![&self.env, self.approved_merchant.clone()],
            &true,
        );
    }
}

#[test]
fn vault_fund_and_withdraw_work_and_emit_events() {
    let f = TestFixture::setup();
    let client = f.client();

    let new_bal = client.fund(&(25 * ONE_USDC));
    assert_eq!(new_bal, 25 * ONE_USDC);

    let info = client.get_vault_info();
    assert_eq!(info.owner, f.owner);
    assert_eq!(info.token, f.token_id);
    assert_eq!(info.balance, 25 * ONE_USDC);

    let after_withdraw = client.withdraw(&f.owner, &(10 * ONE_USDC));
    assert_eq!(after_withdraw, 15 * ONE_USDC);
    assert_eq!(f.token().balance(&f.owner), 85 * ONE_USDC);

    // Trying to withdraw more than vault balance fails cleanly.
    let err = client.try_withdraw(&f.owner, &(20 * ONE_USDC));
    assert_eq!(err, Err(Ok(OrbitGuardError::InsufficientVaultBalance)));
}

#[test]
fn approved_payment_settles_and_emits_payment_approved_event() {
    let f = TestFixture::setup();
    f.fund_and_configure_default();
    let client = f.client();

    let resource = String::from_str(&f.env, "GET /api/market-sentiment");
    let receipt = client.pay(&f.agent, &f.approved_merchant, &QUARTER_USDC, &resource);

    // Verify PaymentApproved event was published by `pay` (checked immediately after invocation).
    let emitted = f.env.events().all().filter_by_contract(&f.vault_id);
    assert_eq!(emitted.events().len(), 1);
    let expected_event = PaymentApproved {
        agent: f.agent.clone(),
        merchant: f.approved_merchant.clone(),
        amount: QUARTER_USDC,
        resource_id: resource,
        spent_24h: QUARTER_USDC,
        remaining_24h: 7_500_000,
        timestamp: receipt.timestamp,
    };
    assert_eq!(
        emitted.events().get(0).unwrap(),
        &soroban_sdk::Event::to_xdr(&expected_event, &f.env, &f.vault_id)
    );

    assert_eq!(receipt.amount, QUARTER_USDC);
    assert_eq!(receipt.spent_24h, QUARTER_USDC);
    assert_eq!(receipt.remaining_24h, 7_500_000);
    assert_eq!(f.token().balance(&f.approved_merchant), QUARTER_USDC);
    assert_eq!(f.token().balance(&f.vault_id), 10 * ONE_USDC - QUARTER_USDC);

    let status = client.get_agent_status(&f.agent);
    assert_eq!(status.spent_24h, QUARTER_USDC);
    assert_eq!(status.remaining_24h, 7_500_000);
    assert_eq!(status.total_spent_lifetime, QUARTER_USDC);
    assert_eq!(status.tx_count, 1);
}

#[test]
fn blocks_unapproved_merchant_and_supports_dynamic_allowlist_updates() {
    let f = TestFixture::setup();
    f.fund_and_configure_default();
    let client = f.client();

    // Unapproved merchant is blocked on-chain.
    let err = client.try_pay(
        &f.agent,
        &f.unapproved_merchant,
        &QUARTER_USDC,
        &String::from_str(&f.env, "GET /api/untrusted-scraper"),
    );
    assert_eq!(err, Err(Ok(OrbitGuardError::MerchantNotAllowed)));
    assert_eq!(f.token().balance(&f.unapproved_merchant), 0);

    // Adding merchant allows payment.
    client.add_merchant(&f.agent, &f.unapproved_merchant);
    client.pay(
        &f.agent,
        &f.unapproved_merchant,
        &QUARTER_USDC,
        &String::from_str(&f.env, "GET /api/newly-approved"),
    );
    assert_eq!(f.token().balance(&f.unapproved_merchant), QUARTER_USDC);

    // Removing merchant blocks it again.
    client.remove_merchant(&f.agent, &f.unapproved_merchant);
    let err2 = client.try_pay(
        &f.agent,
        &f.unapproved_merchant,
        &QUARTER_USDC,
        &String::from_str(&f.env, "GET /api/revoked-merchant"),
    );
    assert_eq!(err2, Err(Ok(OrbitGuardError::MerchantNotAllowed)));
}

#[test]
fn enforces_max_per_tx_and_rolling_24h_daily_limit() {
    let f = TestFixture::setup();
    f.fund_and_configure_default();
    let client = f.client();

    // Exceeding max_per_tx (0.50 USDC) is blocked.
    let err = client.try_pay(
        &f.agent,
        &f.approved_merchant,
        &(6_000_000), // 0.60 USDC
        &String::from_str(&f.env, "expensive-call"),
    );
    assert_eq!(err, Err(Ok(OrbitGuardError::MaxPerTxExceeded)));

    // Hour T+0: spend 0.50 USDC
    client.pay(
        &f.agent,
        &f.approved_merchant,
        &(5_000_000),
        &String::from_str(&f.env, "call-1"),
    );

    // Hour T+2h: spend 0.50 USDC -> hits 1.00 USDC daily cap
    f.env.ledger().with_mut(|li| li.timestamp += 2 * 3_600);
    client.pay(
        &f.agent,
        &f.approved_merchant,
        &(5_000_000),
        &String::from_str(&f.env, "call-2"),
    );

    // Another 0.25 USDC within the 24h window is blocked.
    let err_daily = client.try_pay(
        &f.agent,
        &f.approved_merchant,
        &QUARTER_USDC,
        &String::from_str(&f.env, "call-3-over-cap"),
    );
    assert_eq!(err_daily, Err(Ok(OrbitGuardError::DailyLimitExceeded)));
    assert_eq!(
        client.try_can_pay(&f.agent, &f.approved_merchant, &QUARTER_USDC),
        Err(Ok(OrbitGuardError::DailyLimitExceeded))
    );

    // Advance +22h (total T+24h from call-1, T+22h from call-2):
    // call-1 (0.50 USDC) rolls off; call-2 (0.50 USDC) is still inside the 24h window.
    f.env.ledger().with_mut(|li| li.timestamp += 22 * 3_600);
    let status = client.get_agent_status(&f.agent);
    assert_eq!(status.spent_24h, 5_000_000);
    assert_eq!(status.remaining_24h, 5_000_000);

    // Now a 0.50 USDC payment succeeds, while 0.01 USDC more would fail.
    client.pay(
        &f.agent,
        &f.approved_merchant,
        &(5_000_000),
        &String::from_str(&f.env, "call-4-after-rollover"),
    );
    assert_eq!(
        client.try_pay(
            &f.agent,
            &f.approved_merchant,
            &100_000,
            &String::from_str(&f.env, "call-5-over-again"),
        ),
        Err(Ok(OrbitGuardError::DailyLimitExceeded))
    );
}

#[test]
fn kill_switch_revokes_and_reactivates_agent_immediately() {
    let f = TestFixture::setup();
    f.fund_and_configure_default();
    let client = f.client();

    // First payment works.
    client.pay(
        &f.agent,
        &f.approved_merchant,
        &QUARTER_USDC,
        &String::from_str(&f.env, "before-kill-switch"),
    );

    // Owner triggers Kill Switch.
    client.revoke_agent(&f.agent);
    assert!(!client.get_policy(&f.agent).active);

    // Subsequent payment reverts with AgentRevoked.
    let err = client.try_pay(
        &f.agent,
        &f.approved_merchant,
        &QUARTER_USDC,
        &String::from_str(&f.env, "during-kill-switch"),
    );
    assert_eq!(err, Err(Ok(OrbitGuardError::AgentRevoked)));

    // Owner reactivates agent; payment works again.
    client.reactivate_agent(&f.agent);
    client.pay(
        &f.agent,
        &f.approved_merchant,
        &QUARTER_USDC,
        &String::from_str(&f.env, "after-reactivation"),
    );
    assert_eq!(f.token().balance(&f.approved_merchant), 2 * QUARTER_USDC);
}

#[test]
fn rejects_invalid_policies_unregistered_agents_and_low_vault_balance() {
    let f = TestFixture::setup();
    let client = f.client();

    // Unregistered agent cannot pay.
    assert_eq!(
        client.try_pay(
            &f.agent,
            &f.approved_merchant,
            &QUARTER_USDC,
            &String::from_str(&f.env, "unregistered"),
        ),
        Err(Ok(OrbitGuardError::AgentNotRegistered))
    );

    // Invalid policy: max_per_tx > daily_limit.
    assert_eq!(
        client.try_set_policy(
            &f.agent,
            &(2 * ONE_USDC),
            &ONE_USDC,
            &vec![&f.env, f.approved_merchant.clone()],
            &true,
        ),
        Err(Ok(OrbitGuardError::InvalidAmount))
    );

    // Valid policy with duplicate merchants is deduplicated cleanly.
    client.set_policy(
        &f.agent,
        &ONE_USDC,
        &(5 * ONE_USDC),
        &vec![
            &f.env,
            f.approved_merchant.clone(),
            f.approved_merchant.clone(),
        ],
        &true,
    );
    assert_eq!(client.get_policy(&f.agent).allowed_merchants.len(), 1);

    // Vault has 0 balance -> payment fails with InsufficientVaultBalance.
    assert_eq!(
        client.try_pay(
            &f.agent,
            &f.approved_merchant,
            &QUARTER_USDC,
            &String::from_str(&f.env, "empty-vault"),
        ),
        Err(Ok(OrbitGuardError::InsufficientVaultBalance))
    );

    // Zero or negative payment fails with InvalidAmount.
    assert_eq!(
        client.try_pay(
            &f.agent,
            &f.approved_merchant,
            &0,
            &String::from_str(&f.env, "zero"),
        ),
        Err(Ok(OrbitGuardError::InvalidAmount))
    );
}

#[test]
#[should_panic]
fn non_owner_cannot_trigger_kill_switch_without_owner_auth() {
    let f = TestFixture::setup();
    f.fund_and_configure_default();

    // Clear mocked auths so `owner.require_auth()` is strictly enforced.
    f.env.set_auths(&[]);
    f.client().revoke_agent(&f.agent);
}

#[test]
#[should_panic]
fn payment_without_agent_auth_fails() {
    let f = TestFixture::setup();
    f.fund_and_configure_default();

    // Clear mocked auths so `agent.require_auth()` is strictly enforced.
    f.env.set_auths(&[]);
    f.client().pay(
        &f.agent,
        &f.approved_merchant,
        &QUARTER_USDC,
        &String::from_str(&f.env, "unauthorized"),
    );
}
