//! Config suites: scheduled attester rotation (S3), two-step admin handover
//! (S12) and `migrate_config` from the original 98-byte layout.

mod common;

use anchor_lang::prelude::Pubkey;
use anchor_lang::Discriminator;
use common::*;
use midpoint::constants::{ATTESTER_ROTATION_DELAY_SECS, MAX_DEAL_DURATION_SECS, USDC_MINT};
use midpoint::errors::MidpointError;
use midpoint::instructions::CONFIG_LEN;
use midpoint::state::{Config, CONFIG_V1_LEN};
use solana_keypair::Keypair;
use solana_signer::Signer;

const AMOUNT: u64 = 1_000_000_000;

/// Opens a fresh deal and tries to take it with a price signed by `signer`.
fn take_signed_by(env: &mut Env, signer: &Keypair) -> TxResult {
    let d = env.seller_with(MintSpec::classic(6), AMOUNT);
    let p = DealParams::new(env.now(), AMOUNT, 900 * USDC);
    assert_ok(&env.create_deal(&d, &p));
    let deal = deal_pda(&d.seller.pubkey(), p.deal_id);
    let b = env.buyer_for(&d, 10_000 * USDC);
    let args = env.args(ONE_USD_E18);
    let verify = ed25519_ix(signer, &env.message_for(&deal, &args));
    let take = env.take_ix(&d, &deal, &b, 1_000 * USDC, &args);
    let buyer = b.buyer.insecure_clone();
    env.send(&[verify, take], &[&buyer])
}

/// Opens a fresh bid and tries to fill it with a price signed by `signer`.
fn fill_signed_by(env: &mut Env, signer: &Keypair) -> TxResult {
    let s = env.bidder_with(MintSpec::classic(6), 2_000 * USDC);
    let f = env.filler_for(&s, AMOUNT);
    env.seal(&s);
    let p = BidParams::new(env.now(), AMOUNT, 1_200 * USDC);
    assert_ok(&env.create_bid(&s, &p));
    let bid = bid_pda(&s.buyer.pubkey(), p.bid_id);
    let args = env.args(ONE_USD_E18);
    let verify = ed25519_ix(signer, &env.bid_message_for(&bid, &args));
    let fill = env.fill_bid_ix(&s, &bid, &f, 0, &args);
    let seller = f.seller.insecure_clone();
    env.send(&[verify, fill], &[&seller])
}

#[test]
fn attester_rotation_waits_for_the_delay() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let old = env.attester.insecure_clone();
    let new = Keypair::new();
    let scheduled_at = env.now();
    assert_ok(&env.set_config(&admin, Some(new.pubkey()), None, None));

    let c = env.config();
    assert_eq!(c.attester, old.pubkey(), "the current attester stays");
    assert_eq!(c.pending_attester, new.pubkey());
    assert_eq!(
        c.attester_activates_at,
        scheduled_at + ATTESTER_ROTATION_DELAY_SECS
    );

    // Before the delay: only the old key settles, deals and bids alike.
    assert_err(
        &take_signed_by(&mut env, &new),
        MidpointError::AttesterMismatch,
    );
    assert_err(
        &fill_signed_by(&mut env, &new),
        MidpointError::AttesterMismatch,
    );
    env.set_clock(scheduled_at + ATTESTER_ROTATION_DELAY_SECS - 1);
    assert_ok(&take_signed_by(&mut env, &old));
    assert_ok(&fill_signed_by(&mut env, &old));

    // From the activation time: only the new key, with no further transaction.
    env.set_clock(scheduled_at + ATTESTER_ROTATION_DELAY_SECS);
    assert_err(
        &take_signed_by(&mut env, &old),
        MidpointError::AttesterMismatch,
    );
    assert_err(
        &fill_signed_by(&mut env, &old),
        MidpointError::AttesterMismatch,
    );
    assert_ok(&take_signed_by(&mut env, &new));
    assert_ok(&fill_signed_by(&mut env, &new));
}

/// Audit S6: a scheduled attester can never sign for an order that was
/// already open when the rotation was scheduled. A deal and a bid with the
/// longest lifetime the program allows, created in the same second as the
/// rotation, have both expired by the time the new key is accepted; until
/// they expire only the old key settles them.
#[test]
fn a_rotation_never_applies_to_orders_open_when_it_was_scheduled() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let old = env.attester.insecure_clone();
    let new = Keypair::new();
    let now = env.now();

    let d = env.seller_with(MintSpec::classic(6), AMOUNT);
    let mut p = DealParams::new(now, AMOUNT, 900 * USDC);
    p.expires_at = now + MAX_DEAL_DURATION_SECS;
    assert_ok(&env.create_deal(&d, &p));
    let deal = deal_pda(&d.seller.pubkey(), p.deal_id);
    let b = env.buyer_for(&d, 10_000 * USDC);

    let s = env.bidder_with(MintSpec::classic(6), 2_000 * USDC);
    let f = env.filler_for(&s, AMOUNT);
    env.seal(&s);
    let mut bp = BidParams::new(now, AMOUNT, 1_200 * USDC);
    bp.expires_at = now + MAX_DEAL_DURATION_SECS;
    assert_ok(&env.create_bid(&s, &bp));
    let bid = bid_pda(&s.buyer.pubkey(), bp.bid_id);

    assert_ok(&env.set_config(&admin, Some(new.pubkey()), None, None));
    let activates_at = env.config().attester_activates_at;
    assert!(activates_at > p.expires_at && activates_at > bp.expires_at);

    let take = |env: &mut Env, signer: &Keypair| {
        let args = env.args(ONE_USD_E18);
        let verify = ed25519_ix(signer, &env.message_for(&deal, &args));
        let ix = env.take_ix(&d, &deal, &b, 1_000 * USDC, &args);
        env.send(&[verify, ix], &[&b.buyer])
    };
    let fill = |env: &mut Env, signer: &Keypair| {
        let args = env.args(ONE_USD_E18);
        let verify = ed25519_ix(signer, &env.bid_message_for(&bid, &args));
        let ix = env.fill_bid_ix(&s, &bid, &f, 0, &args);
        env.send(&[verify, ix], &[&f.seller])
    };

    // Once the new key is accepted, both orders have expired.
    for t in [activates_at, activates_at + 3_600] {
        env.set_clock(t);
        assert_err(&take(&mut env, &new), MidpointError::DealExpired);
        assert_err(&fill(&mut env, &new), MidpointError::BidExpired);
    }
    // In their last second, only the old key settles them.
    env.set_clock(p.expires_at - 1);
    assert_err(&take(&mut env, &new), MidpointError::AttesterMismatch);
    assert_err(&fill(&mut env, &new), MidpointError::AttesterMismatch);
    assert_ok(&take(&mut env, &old));
    assert_ok(&fill(&mut env, &old));
}

#[test]
fn naming_the_current_attester_cancels_a_rotation() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let old = env.attester.insecure_clone();
    let new = Keypair::new();
    assert_ok(&env.set_config(&admin, Some(new.pubkey()), None, None));
    assert_ok(&env.set_config(&admin, Some(old.pubkey()), None, None));
    let c = env.config();
    assert_eq!(c.pending_attester, Pubkey::default());
    assert_eq!(c.attester_activates_at, 0);

    env.advance(ATTESTER_ROTATION_DELAY_SECS * 2);
    assert_ok(&take_signed_by(&mut env, &old));
    assert_err(
        &take_signed_by(&mut env, &new),
        MidpointError::AttesterMismatch,
    );
}

#[test]
fn rescheduling_keeps_or_restarts_the_clock() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let (a, b) = (Pubkey::new_unique(), Pubkey::new_unique());
    let t0 = env.now();
    assert_ok(&env.set_config(&admin, Some(a), None, None));
    env.advance(600);
    // The same key again: the original schedule stands.
    assert_ok(&env.set_config(&admin, Some(a), None, None));
    assert_eq!(
        env.config().attester_activates_at,
        t0 + ATTESTER_ROTATION_DELAY_SECS
    );
    // A different key: a fresh full delay.
    assert_ok(&env.set_config(&admin, Some(b), None, None));
    let c = env.config();
    assert_eq!(c.pending_attester, b);
    assert_eq!(
        c.attester_activates_at,
        t0 + 600 + ATTESTER_ROTATION_DELAY_SECS
    );
}

#[test]
fn a_later_set_config_makes_a_matured_rotation_permanent() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let new = Keypair::new();
    assert_ok(&env.set_config(&admin, Some(new.pubkey()), None, None));
    env.advance(ATTESTER_ROTATION_DELAY_SECS);
    assert_ok(&env.set_config(&admin, None, Some(false), None));
    let c = env.config();
    assert_eq!(c.attester, new.pubkey());
    assert_eq!(c.pending_attester, Pubkey::default());
    assert_eq!(c.attester_activates_at, 0);
    assert_ok(&take_signed_by(&mut env, &new));
}

#[test]
fn pause_is_instant_while_a_rotation_is_pending() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let old = env.attester.insecure_clone();
    assert_ok(&env.set_config(&admin, Some(Pubkey::new_unique()), Some(true), None));
    assert!(env.config().paused);
    assert_err(
        &take_signed_by_paused(&mut env, &old),
        MidpointError::Paused,
    );
    env.pause(false);
    assert_ok(&take_signed_by(&mut env, &old));
}

/// Like `take_signed_by`, but the deal is created before the pause.
fn take_signed_by_paused(env: &mut Env, signer: &Keypair) -> TxResult {
    env.pause(false);
    let d = env.seller_with(MintSpec::classic(6), AMOUNT);
    let p = DealParams::new(env.now(), AMOUNT, 900 * USDC);
    assert_ok(&env.create_deal(&d, &p));
    env.pause(true);
    let deal = deal_pda(&d.seller.pubkey(), p.deal_id);
    let b = env.buyer_for(&d, 10_000 * USDC);
    let args = env.args(ONE_USD_E18);
    let verify = ed25519_ix(signer, &env.message_for(&deal, &args));
    let take = env.take_ix(&d, &deal, &b, 1_000 * USDC, &args);
    let buyer = b.buyer.insecure_clone();
    env.send(&[verify, take], &[&buyer])
}

#[test]
fn admin_handover_takes_two_steps() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let next = env.funded();
    let stranger = env.funded();
    assert_ok(&env.set_config(&admin, None, None, Some(next.pubkey())));
    let c = env.config();
    assert_eq!(c.admin, admin.pubkey(), "nothing changes until accepted");
    assert_eq!(c.pending_admin, next.pubkey());

    // The proposed key has no power yet; the old admin still does.
    assert_err(
        &env.set_config(&next, None, Some(true), None),
        MidpointError::Unauthorized,
    );
    assert_err(&env.accept_admin(&stranger), MidpointError::Unauthorized);
    assert_err(&env.accept_admin(&admin), MidpointError::Unauthorized);

    assert_ok(&env.accept_admin(&next));
    let c = env.config();
    assert_eq!(c.admin, next.pubkey());
    assert_eq!(c.pending_admin, Pubkey::default());
    assert_err(
        &env.set_config(&admin, None, Some(true), None),
        MidpointError::Unauthorized,
    );
    assert_ok(&env.set_config(&next, None, Some(true), None));
    // Accepting twice is refused: nothing is pending any more.
    assert_err(&env.accept_admin(&next), MidpointError::Unauthorized);
}

#[test]
fn proposing_the_current_admin_withdraws_a_proposal() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let next = env.funded();
    assert_ok(&env.set_config(&admin, None, None, Some(next.pubkey())));
    assert_ok(&env.set_config(&admin, None, None, Some(admin.pubkey())));
    assert_eq!(env.config().pending_admin, Pubkey::default());
    assert_err(&env.accept_admin(&next), MidpointError::Unauthorized);
}

#[test]
fn initialize_config_writes_the_full_layout() {
    let env = Env::new();
    let account = env.svm.get_account(&config_pda()).unwrap();
    assert_eq!(account.data.len(), CONFIG_LEN);
    let c = env.config();
    assert_eq!(c.pending_attester, Pubkey::default());
    assert_eq!(c.attester_activates_at, 0);
    assert_eq!(c.pending_admin, Pubkey::default());
}

/// Rewrites the config as the original program wrote it: 106 bytes.
fn downgrade_config(env: &mut Env) -> Vec<u8> {
    let mut account = env.svm.get_account(&config_pda()).unwrap();
    account.data.truncate(CONFIG_V1_LEN);
    account.lamports = env.svm.minimum_balance_for_rent_exemption(CONFIG_V1_LEN);
    let bytes = account.data.clone();
    env.svm.set_account(config_pda(), account).unwrap();
    bytes
}

#[test]
fn migrate_config_grows_an_old_config_in_place() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let old_bytes = downgrade_config(&mut env);
    assert_eq!(old_bytes.len(), 106);
    assert_eq!(&old_bytes[..8], Config::DISCRIMINATOR);

    // Until migrated, nothing can load the config.
    let attester = env.attester.insecure_clone();
    let d = env.seller_with(MintSpec::classic(6), AMOUNT);
    let p = DealParams::new(env.now(), AMOUNT, 900 * USDC);
    assert_anchor_err(
        &env.create_deal(&d, &p),
        AnchorErrorCode::AccountDidNotDeserialize,
    );
    assert_anchor_err(
        &env.set_config(&admin, None, Some(true), None),
        AnchorErrorCode::AccountDidNotDeserialize,
    );

    let stranger = env.funded();
    assert_err(&env.migrate_config(&stranger), MidpointError::Unauthorized);

    let admin_lamports = env.lamports(&admin.pubkey());
    assert_ok(&env.migrate_config(&admin));
    let account = env.svm.get_account(&config_pda()).unwrap();
    assert_eq!(account.data.len(), CONFIG_LEN);
    assert_eq!(
        &account.data[..CONFIG_V1_LEN],
        &old_bytes[..],
        "the prefix is untouched"
    );
    assert!(account.data[CONFIG_V1_LEN..].iter().all(|b| *b == 0));
    assert_eq!(
        account.lamports,
        env.svm.minimum_balance_for_rent_exemption(CONFIG_LEN)
    );
    // The admin paid the rent difference and the fee.
    let rent_diff = env.svm.minimum_balance_for_rent_exemption(CONFIG_LEN)
        - env.svm.minimum_balance_for_rent_exemption(CONFIG_V1_LEN);
    assert_eq!(
        env.lamports(&admin.pubkey()),
        admin_lamports - rent_diff - 5_000
    );

    let c = env.config();
    assert_eq!(c.admin, admin.pubkey());
    assert_eq!(c.attester, attester.pubkey());
    assert_eq!(c.usdc_mint, USDC_MINT);
    assert!(!c.paused);
    assert_eq!(c.pending_attester, Pubkey::default());
    assert_ok(&take_signed_by(&mut env, &attester));

    // Idempotent: a second run changes nothing.
    let before = env.svm.get_account(&config_pda()).unwrap();
    assert_ok(&env.migrate_config(&admin));
    assert_eq!(
        env.svm.get_account(&config_pda()).unwrap().data,
        before.data
    );
    // And the migrated config supports the new features.
    let next = Keypair::new();
    assert_ok(&env.set_config(&admin, Some(next.pubkey()), None, None));
    assert_eq!(env.config().pending_attester, next.pubkey());
}

#[test]
fn migrate_config_refuses_foreign_or_unknown_accounts() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let good = downgrade_config(&mut env);

    // Wrong discriminator.
    let mut bad = good.clone();
    bad[0] ^= 1;
    env.write_account(config_pda(), midpoint::ID, bad);
    assert_anchor_err(
        &env.migrate_config(&admin),
        AnchorErrorCode::AccountDiscriminatorMismatch,
    );
    // Unknown length.
    let mut odd = good.clone();
    odd.push(0);
    env.write_account(config_pda(), midpoint::ID, odd);
    assert_anchor_err(
        &env.migrate_config(&admin),
        AnchorErrorCode::AccountDidNotDeserialize,
    );
    // Not owned by the program.
    env.write_account(config_pda(), anchor_lang::system_program::ID, good.clone());
    assert_anchor_err(
        &env.migrate_config(&admin),
        AnchorErrorCode::AccountOwnedByWrongProgram,
    );
    // Restored, it migrates.
    env.write_account(config_pda(), midpoint::ID, good);
    assert_ok(&env.migrate_config(&admin));
}

#[test]
fn recover_attester_is_instant_and_upgrade_authority_only() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let old = env.attester.insecure_clone();
    let new = Keypair::new();
    let upgrader = env.funded();
    env.set_upgrade_authority(Some(upgrader.pubkey()));

    // A rotation is pending; the admin (no longer the upgrade authority) and
    // strangers cannot recover.
    let scheduled = Keypair::new();
    assert_ok(&env.set_config(&admin, Some(scheduled.pubkey()), None, None));
    assert_err(
        &env.recover_attester(&admin, new.pubkey()),
        MidpointError::Unauthorized,
    );
    let stranger = env.funded();
    assert_err(
        &env.recover_attester(&stranger, new.pubkey()),
        MidpointError::Unauthorized,
    );
    assert_err(
        &env.recover_attester(&upgrader, Pubkey::default()),
        MidpointError::ZeroAddress,
    );

    assert_ok(&env.recover_attester(&upgrader, new.pubkey()));
    let c = env.config();
    assert_eq!(c.attester, new.pubkey(), "takes effect at once");
    assert_eq!(
        c.pending_attester,
        Pubkey::default(),
        "the scheduled rotation is cancelled"
    );
    assert_eq!(c.admin, admin.pubkey(), "the admin is unchanged");

    // The new key signs at once; the old one is refused.
    assert_ok(&take_signed_by(&mut env, &new));
    assert_err(
        &take_signed_by(&mut env, &old),
        MidpointError::AttesterMismatch,
    );
}
