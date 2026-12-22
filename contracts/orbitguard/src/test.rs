#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, AuthorizedFunction, AuthorizedInvocation, Events as _, Ledger},
    token::{Client as TokenClient, StellarAssetClient},
    vec, Address, Env, IntoVal, String, Symbol,
};

/// 1 USDC / XLM in Stellar 7-decimal stroops (10_000_000).
const ONE_TOKEN: i128 = 10_000_000;
const QUARTER_TOKEN: i128 = 2_500_000;

struct TestFixture {
    env: Env,
    owner: Address,
    agent: Address,
    approved_merchant: Address,
    unapproved_merchant: Address,
    token_id: Address,
    vault_id: Address,
}

impl TestFixture {
    fn setup() -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().with_mut(|li| {
            li.timestamp = 1_766_383_200; // exact UTC hour boundary (divisible by 3600)
        });

        let owner = Address::generate(&env);
        let agent = Address::generate(&env);
        let approved_merchant = Address::generate(&env);
        let unapproved_merchant = Address::generate(&env);

        let token_admin = Address::generate(&env);
        let sac = env.register_stellar_asset_contract_v2(token_admin);
        let token_id = sac.address();

        StellarAssetClient::new(&env, &token_id).mint(&owner, &(100 * ONE_TOKEN));
        let vault_id = env.register(OrbitGuardVault, (&owner, &token_id));

        Self {
            env,
            owner,
            agent,
            approved_merchant,
            unapproved_merchant,
            token_id,
            vault_id,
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
        client.fund(&(10 * ONE_TOKEN));
        client.set_policy(
            &self.agent,
            &(5_000_000), // 0.50 max per tx
            &ONE_TOKEN,   // 1.00 rolling 24h cap
            &vec![&self.env, self.approved_merchant.clone()],
            &true,
        );
    }
}

#[test]
fn vault_fund_and_withdraw_work_and_pin_owner_auth() {
    let f = TestFixture::setup();
    let client = f.client();

    let new_bal = client.fund(&(25 * ONE_TOKEN));
    assert_eq!(new_bal, 25 * ONE_TOKEN);

    let info = client.get_vault_info();
    assert_eq!(info.owner, f.owner);
    assert_eq!(info.token, f.token_id);
    assert_eq!(info.balance, 25 * ONE_TOKEN);

    let recipient = Address::generate(&f.env);
    let after_withdraw = client.withdraw(&recipient, &(10 * ONE_TOKEN));

    // Pin that `withdraw` required ONLY owner authorization (checked immediately after invocation).
    assert_eq!(
        f.env.auths(),
        std::vec![(
            f.owner.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    f.vault_id.clone(),
                    Symbol::new(&f.env, "withdraw"),
                    (&recipient, 10 * ONE_TOKEN).into_val(&f.env),
                )),
                sub_invocations: std::vec![],
            }
        )]
    );

    assert_eq!(after_withdraw, 15 * ONE_TOKEN);
    assert_eq!(f.token().balance(&recipient), 10 * ONE_TOKEN);
    assert_eq!(f.token().balance(&f.vault_id), 15 * ONE_TOKEN);

    let err = client.try_withdraw(&f.owner, &(20 * ONE_TOKEN));
    assert_eq!(err, Err(Ok(OrbitGuardError::InsufficientVaultBalance)));
}

#[test]
fn approved_payment_settles_pins_agent_only_auth_and_emits_event() {
    let f = TestFixture::setup();
    f.fund_and_configure_default();
    let client = f.client();

    let resource = String::from_str(&f.env, "GET /api/market-sentiment#deadbeef12345678");
    let receipt = client.pay(&f.agent, &f.approved_merchant, &QUARTER_TOKEN, &resource);

    // Pin that ONLY `agent` (never `owner`) authorized `pay`.
    assert_eq!(
        f.env.auths(),
        std::vec![(
            f.agent.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    f.vault_id.clone(),
                    Symbol::new(&f.env, "pay"),
                    (&f.agent, &f.approved_merchant, QUARTER_TOKEN, &resource).into_val(&f.env),
                )),
                sub_invocations: std::vec![],
            }
        )]
    );

    // Verify exact PaymentApproved XDR event.
    let emitted = f.env.events().all().filter_by_contract(&f.vault_id);
    assert_eq!(emitted.events().len(), 1);
    let expected_event = PaymentApproved {
        agent: f.agent.clone(),
        merchant: f.approved_merchant.clone(),
        amount: QUARTER_TOKEN,
        resource_id: resource.clone(),
        spent_24h: QUARTER_TOKEN,
        remaining_24h: 7_500_000,
        timestamp: receipt.timestamp,
    };
    assert_eq!(
        emitted.events().get(0).unwrap(),
        &soroban_sdk::Event::to_xdr(&expected_event, &f.env, &f.vault_id)
    );

    // Same-hour second payment merges into the existing bucket cleanly.
    client.pay(&f.agent, &f.approved_merchant, &QUARTER_TOKEN, &resource);
    let status = client.get_agent_status(&f.agent);
    assert_eq!(status.spent_24h, 2 * QUARTER_TOKEN);
    assert_eq!(status.remaining_24h, 5_000_000);
    assert_eq!(status.total_spent_lifetime, 2 * QUARTER_TOKEN);
    assert_eq!(status.tx_count, 2);
}

#[test]
fn blocks_unapproved_merchant_emits_specific_merchant_events_and_skips_noops() {
    let f = TestFixture::setup();
    f.fund_and_configure_default();
    let client = f.client();

    let err = client.try_pay(
        &f.agent,
        &f.unapproved_merchant,
        &QUARTER_TOKEN,
        &String::from_str(&f.env, "GET /api/untrusted-scraper"),
    );
    assert_eq!(err, Err(Ok(OrbitGuardError::MerchantNotAllowed)));

    // Adding new merchant emits MerchantAllowed with exact address.
    client.add_merchant(&f.agent, &f.unapproved_merchant);
    let add_events = f.env.events().all().filter_by_contract(&f.vault_id);
    assert_eq!(add_events.events().len(), 1);
    let expected_add = MerchantAllowed {
        agent: f.agent.clone(),
        merchant: f.unapproved_merchant.clone(),
        merchant_count: 2,
    };
    assert_eq!(
        add_events.events().get(0).unwrap(),
        &soroban_sdk::Event::to_xdr(&expected_add, &f.env, &f.vault_id)
    );

    // Duplicate add_merchant is a silent no-op (no event emitted).
    client.add_merchant(&f.agent, &f.unapproved_merchant);
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.vault_id).events().len(),
        0
    );

    client.pay(
        &f.agent,
        &f.unapproved_merchant,
        &QUARTER_TOKEN,
        &String::from_str(&f.env, "GET /api/newly-approved"),
    );
    assert_eq!(f.token().balance(&f.unapproved_merchant), QUARTER_TOKEN);

    // Removing merchant emits MerchantRemoved and blocks subsequent calls.
    client.remove_merchant(&f.agent, &f.unapproved_merchant);
    let rem_events = f.env.events().all().filter_by_contract(&f.vault_id);
    assert_eq!(rem_events.events().len(), 1);
    let expected_rem = MerchantRemoved {
        agent: f.agent.clone(),
        merchant: f.unapproved_merchant.clone(),
        merchant_count: 1,
    };
    assert_eq!(
        rem_events.events().get(0).unwrap(),
        &soroban_sdk::Event::to_xdr(&expected_rem, &f.env, &f.vault_id)
    );

    // Removing an absent merchant is a silent no-op.
    client.remove_merchant(&f.agent, &f.unapproved_merchant);
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.vault_id).events().len(),
        0
    );

    let err2 = client.try_pay(
        &f.agent,
        &f.unapproved_merchant,
        &QUARTER_TOKEN,
        &String::from_str(&f.env, "GET /api/revoked-merchant"),
    );
    assert_eq!(err2, Err(Ok(OrbitGuardError::MerchantNotAllowed)));
}

#[test]
fn rolling_window_prevents_2x_bypass_at_23h_boundary_and_rolls_over_at_25h() {
    let f = TestFixture::setup();
    f.fund_and_configure_default();
    let client = f.client();

    // Spend full 1.00 daily limit at HH:59:59 (t0 = base + 3599).
    f.env.ledger().with_mut(|li| li.timestamp += 3_599);
    client.pay(
        &f.agent,
        &f.approved_merchant,
        &(5_000_000),
        &String::from_str(&f.env, "call-1"),
    );
    client.pay(
        &f.agent,
        &f.approved_merchant,
        &(5_000_000),
        &String::from_str(&f.env, "call-2"),
    );

    // Advance 23h 00m 01s (now at hour H + 24, 82_801s later): MUST STILL BE BLOCKED!
    f.env.ledger().with_mut(|li| li.timestamp += 23 * 3_600 + 1);
    assert_eq!(
        client.try_pay(
            &f.agent,
            &f.approved_merchant,
            &(100_000),
            &String::from_str(&f.env, "attack-at-23h00m01s"),
        ),
        Err(Ok(OrbitGuardError::DailyLimitExceeded))
    );

    // Advance +1h (hour H + 25, > 24h elapsed): bucket H has now safely rolled off.
    f.env.ledger().with_mut(|li| li.timestamp += 3_600);
    let status = client.get_agent_status(&f.agent);
    assert_eq!(status.spent_24h, 0);
    assert_eq!(status.remaining_24h, ONE_TOKEN);

    client.pay(
        &f.agent,
        &f.approved_merchant,
        &(5_000_000),
        &String::from_str(&f.env, "call-after-rollover"),
    );
}

#[test]
fn update_limits_preserves_kill_switch_and_allowlist_atomically() {
    let f = TestFixture::setup();
    f.fund_and_configure_default();
    let client = f.client();

    // Engage Kill Switch first.
    client.revoke_agent(&f.agent);
    assert!(!client.get_policy(&f.agent).active);

    // Updating limits MUST NOT reactivate the agent or clear allowed_merchants.
    client.update_limits(&f.agent, &(2_000_000), &(8_000_000));
    let policy = client.get_policy(&f.agent);
    assert!(!policy.active);
    assert_eq!(policy.max_per_tx, 2_000_000);
    assert_eq!(policy.daily_limit, 8_000_000);
    assert_eq!(policy.allowed_merchants.len(), 1);

    assert_eq!(
        client.try_pay(
            &f.agent,
            &f.approved_merchant,
            &(1_000_000),
            &String::from_str(&f.env, "still-killed"),
        ),
        Err(Ok(OrbitGuardError::AgentRevoked))
    );

    // Reactivate agent -> new 2_000_000 per-tx cap applies immediately.
    client.reactivate_agent(&f.agent);
    assert_eq!(
        client.try_pay(
            &f.agent,
            &f.approved_merchant,
            &QUARTER_TOKEN,
            &String::from_str(&f.env, "over-new-cap"),
        ),
        Err(Ok(OrbitGuardError::MaxPerTxExceeded))
    );
}

#[test]
fn rejects_oversized_or_empty_resource_id_and_too_many_merchants() {
    let f = TestFixture::setup();
    f.fund_and_configure_default();
    let client = f.client();

    // Empty resource_id rejected.
    assert_eq!(
        client.try_pay(
            &f.agent,
            &f.approved_merchant,
            &QUARTER_TOKEN,
            &String::from_str(&f.env, ""),
        ),
        Err(Ok(OrbitGuardError::InvalidResource))
    );

    // 129-byte resource_id rejected.
    let huge = "a".repeat(129);
    assert_eq!(
        client.try_pay(
            &f.agent,
            &f.approved_merchant,
            &QUARTER_TOKEN,
            &String::from_str(&f.env, &huge),
        ),
        Err(Ok(OrbitGuardError::InvalidResource))
    );

    // 64 merchants allowed; 65th rejected with TooManyMerchants.
    let mut merchants = vec![&f.env];
    for _ in 0..64 {
        merchants.push_back(Address::generate(&f.env));
    }
    client.set_policy(&f.agent, &ONE_TOKEN, &(5 * ONE_TOKEN), &merchants, &true);
    let extra = Address::generate(&f.env);
    assert_eq!(
        client.try_add_merchant(&f.agent, &extra),
        Err(Ok(OrbitGuardError::TooManyMerchants))
    );
}

#[test]
fn isolates_multiple_agents_sharing_one_vault() {
    let f = TestFixture::setup();
    f.fund_and_configure_default();
    let client = f.client();

    let agent_b = Address::generate(&f.env);
    client.set_policy(
        &agent_b,
        &QUARTER_TOKEN,
        &QUARTER_TOKEN,
        &vec![&f.env, f.unapproved_merchant.clone()],
        &true,
    );

    // Agent A pays approved_merchant; Agent B pays unapproved_merchant independently.
    client.pay(
        &f.agent,
        &f.approved_merchant,
        &QUARTER_TOKEN,
        &String::from_str(&f.env, "agent-a"),
    );
    client.pay(
        &agent_b,
        &f.unapproved_merchant,
        &QUARTER_TOKEN,
        &String::from_str(&f.env, "agent-b"),
    );

    // Revoking Agent A does not affect Agent B's policy.
    client.revoke_agent(&f.agent);
    assert!(!client.get_policy(&f.agent).active);
    assert!(client.get_policy(&agent_b).active);
    assert_eq!(client.get_agent_status(&agent_b).spent_24h, QUARTER_TOKEN);
}

#[test]
#[should_panic(expected = "Error(Auth, InvalidAction)")]
fn non_owner_cannot_trigger_kill_switch_without_owner_auth() {
    let f = TestFixture::setup();
    f.fund_and_configure_default();
    f.env.set_auths(&[]);
    f.client().revoke_agent(&f.agent);
}

#[test]
#[should_panic(expected = "Error(Auth, InvalidAction)")]
fn payment_without_agent_auth_fails() {
    let f = TestFixture::setup();
    f.fund_and_configure_default();
    f.env.set_auths(&[]);
    f.client().pay(
        &f.agent,
        &f.approved_merchant,
        &QUARTER_TOKEN,
        &String::from_str(&f.env, "unauthorized"),
    );
}
