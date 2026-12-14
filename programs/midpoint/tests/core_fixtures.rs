//! Writes packages/core/test/fixtures/accounts.json: real mint, deal, bid
//! and config accounts created on LiteSVM, each with the field values Rust reads
//! from it. The TypeScript decoders (packages/core/src/solana.ts) must read
//! the same values from the same bytes.
//!
//! Regenerate with:
//!   MIDPOINT_WRITE_FIXTURES=1 cargo test -p midpoint --features localnet,token2022 \
//!     --test core_fixtures
//! (needs target/deploy/midpoint-token2022.so). Without the variable this
//! test only checks that the accounts can be built.

#![cfg(feature = "token2022")]

mod common;

use anchor_lang::prelude::Pubkey;
use anchor_spl::token_2022::spl_token_2022;
use anchor_spl::token_2022::spl_token_2022::extension::{
    BaseStateWithExtensions, StateWithExtensions,
};
use common::*;
use midpoint::state::DealStatus;
use serde_json::{json, Value};
use solana_signer::Signer;

fn b64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(T[((n >> (18 - 6 * i)) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

fn opt(k: Option<Pubkey>) -> Value {
    k.map_or(Value::Null, |k| json!(k.to_string()))
}

fn mint_entry(env: &Env, name: &str, key: &Pubkey) -> Value {
    let acct = env.svm.get_account(key).unwrap();
    let state = StateWithExtensions::<spl_token_2022::state::Mint>::unpack(&acct.data).unwrap();
    let extensions: Vec<u16> = state
        .get_extension_types()
        .unwrap()
        .into_iter()
        .map(u16::from)
        .collect();
    json!({
        "name": name,
        "address": key.to_string(),
        "owner": acct.owner.to_string(),
        "dataBase64": b64(&acct.data),
        "expected": {
            "mintAuthority": opt(state.base.mint_authority.into()),
            "freezeAuthority": opt(state.base.freeze_authority.into()),
            "decimals": state.base.decimals,
            "supply": state.base.supply.to_string(),
            "isInitialized": state.base.is_initialized,
            "extensions": extensions,
        }
    })
}

fn deal_entry(env: &Env, name: &str, key: &Pubkey) -> Value {
    let acct = env.svm.get_account(key).unwrap();
    let d = env.deal(key);
    let status = match d.status {
        DealStatus::Open => "Open",
        DealStatus::Settled => "Settled",
        DealStatus::Cancelled => "Cancelled",
    };
    json!({
        "name": name,
        "address": key.to_string(),
        "owner": acct.owner.to_string(),
        "dataBase64": b64(&acct.data),
        "expected": {
            "version": d.version,
            "seller": d.seller.to_string(),
            "dealId": d.deal_id.to_string(),
            "allowedBuyer": opt(d.allowed_buyer),
            "tokenMint": d.token_mint.to_string(),
            "tokenProgram": d.token_program.to_string(),
            "tokenDecimals": d.token_decimals,
            "tokenAmount": d.token_amount.to_string(),
            "minProceedsUsdc": d.min_proceeds_usdc.to_string(),
            "discountBps": d.discount_bps,
            "createdAt": d.created_at.to_string(),
            "expiresAt": d.expires_at.to_string(),
            "status": status,
            "buyer": d.buyer.to_string(),
            "paymentUsdc": d.payment_usdc.to_string(),
            "priceUsdE18": d.price_usd_e18.to_string(),
            "attestationDigestHex": d.attestation_digest.iter().map(|b| format!("{b:02x}")).collect::<String>(),
            "settledAt": d.settled_at.to_string(),
            "bump": d.bump,
            "vaultBump": d.vault_bump,
        }
    })
}

fn bid_entry(env: &Env, name: &str, key: &Pubkey) -> Value {
    let acct = env.svm.get_account(key).unwrap();
    let b = env.bid(key);
    let status = match b.status {
        DealStatus::Open => "Open",
        DealStatus::Settled => "Settled",
        DealStatus::Cancelled => "Cancelled",
    };
    json!({
        "name": name,
        "address": key.to_string(),
        "owner": acct.owner.to_string(),
        "dataBase64": b64(&acct.data),
        "expected": {
            "version": b.version,
            "buyer": b.buyer.to_string(),
            "bidId": b.bid_id.to_string(),
            "allowedSeller": opt(b.allowed_seller),
            "tokenMint": b.token_mint.to_string(),
            "tokenProgram": b.token_program.to_string(),
            "tokenDecimals": b.token_decimals,
            "tokenAmount": b.token_amount.to_string(),
            "maxPaymentUsdc": b.max_payment_usdc.to_string(),
            "discountBps": b.discount_bps,
            "createdAt": b.created_at.to_string(),
            "expiresAt": b.expires_at.to_string(),
            "status": status,
            "seller": b.seller.to_string(),
            "paymentUsdc": b.payment_usdc.to_string(),
            "priceUsdE18": b.price_usd_e18.to_string(),
            "attestationDigestHex": b.attestation_digest.iter().map(|x| format!("{x:02x}")).collect::<String>(),
            "settledAt": b.settled_at.to_string(),
            "bump": b.bump,
            "vaultBump": b.vault_bump,
        }
    })
}

#[test]
fn write_core_fixtures() {
    let mut env = Env::new();
    let mut mints = Vec::new();

    let classic = env.seller_with(MintSpec::classic(6), 1_000_000_000);
    mints.push(mint_entry(&env, "classic-revoked", &classic.mint.key));

    let active = env.create_mint(MintSpec::classic(6));
    mints.push(mint_entry(&env, "classic-mint-authority", &active.key));

    let frozen = env.create_mint(MintSpec {
        freeze_authority: true,
        ..MintSpec::classic(9)
    });
    env.revoke_mint_authority(&frozen);
    mints.push(mint_entry(&env, "classic-freeze-authority", &frozen.key));

    let thirteen = env.create_mint(MintSpec::classic(13));
    env.revoke_mint_authority(&thirteen);
    mints.push(mint_entry(&env, "classic-13-decimals", &thirteen.key));

    let meta = env.create_mint(MintSpec {
        metadata: true,
        ..MintSpec::token2022(9)
    });
    env.revoke_mint_authority(&meta);
    mints.push(mint_entry(&env, "token2022-metadata", &meta.key));

    let fee = env.create_mint(MintSpec {
        transfer_fee_bps: Some(100),
        ..MintSpec::token2022(6)
    });
    env.revoke_mint_authority(&fee);
    mints.push(mint_entry(&env, "token2022-transfer-fee", &fee.key));

    // An open deal with a named buyer, and a settled one.
    let named = Pubkey::new_unique();
    let mut p = DealParams::new(env.now(), 1_000_000_000, 900 * USDC);
    p.deal_id = 7;
    p.discount_bps = 250;
    p.allowed_buyer = Some(named);
    assert_ok(&env.create_deal(&classic, &p));
    let open_deal = deal_pda(&classic.seller.pubkey(), 7);

    let d2 = env.seller_with(MintSpec::classic(6), 1_000_000_000);
    let p2 = DealParams::new(env.now(), 1_000_000_000, 900 * USDC);
    assert_ok(&env.create_deal(&d2, &p2));
    let settled_deal = deal_pda(&d2.seller.pubkey(), 1);
    let b = env.buyer_for(&d2, 10_000 * USDC);
    let args = env.args(ONE_USD_E18);
    assert_ok(&env.take(&d2, &settled_deal, &b, 1_000 * USDC, &args));

    // An open bid with a named seller, and a filled one.
    let s1 = env.bidder_with(MintSpec::token2022(9), 5_000 * USDC);
    env.seal(&s1);
    let mut bp = BidParams::new(env.now(), 2_000_000_000_000, 1_500 * USDC);
    bp.bid_id = 3;
    bp.discount_bps = 400;
    bp.allowed_seller = Some(Pubkey::new_unique());
    assert_ok(&env.create_bid(&s1, &bp));
    let open_bid = bid_pda(&s1.buyer.pubkey(), 3);

    let s2 = env.bidder_with(MintSpec::classic(6), 5_000 * USDC);
    let f2 = env.filler_for(&s2, 1_000_000_000);
    env.seal(&s2);
    let bp2 = BidParams::new(env.now(), 1_000_000_000, 1_100 * USDC);
    assert_ok(&env.create_bid(&s2, &bp2));
    let filled_bid = bid_pda(&s2.buyer.pubkey(), 1);
    let args = env.args(ONE_USD_E18);
    assert_ok(&env.fill_bid(&s2, &filled_bid, &f2, 1_000 * USDC, &args));

    // A rotation and an admin handover in flight, so the decoder sees every field set.
    let admin = env.admin.insecure_clone();
    let next_attester = Pubkey::new_from_array([7; 32]);
    let next_admin = Pubkey::new_from_array([9; 32]);
    assert_ok(&env.set_config(&admin, Some(next_attester), None, Some(next_admin)));

    let config = env.svm.get_account(&config_pda()).unwrap();
    let c = env.config();
    let doc = json!({
        "comment": "Generated by programs/midpoint/tests/core_fixtures.rs; do not edit.",
        "programId": midpoint::ID.to_string(),
        "usdcMint": midpoint::constants::USDC_MINT.to_string(),
        "mints": mints,
        "deals": [
            deal_entry(&env, "open-named-buyer", &open_deal),
            deal_entry(&env, "settled", &settled_deal),
        ],
        "bids": [
            bid_entry(&env, "open-named-seller", &open_bid),
            bid_entry(&env, "filled", &filled_bid),
        ],
        "config": {
            "address": config_pda().to_string(),
            "owner": config.owner.to_string(),
            "dataBase64": b64(&config.data),
            "expected": {
                "admin": c.admin.to_string(),
                "attester": c.attester.to_string(),
                "usdcMint": c.usdc_mint.to_string(),
                "paused": c.paused,
                "bump": c.bump,
                "pendingAttester": c.pending_attester.to_string(),
                "attesterActivatesAt": c.attester_activates_at.to_string(),
                "pendingAdmin": c.pending_admin.to_string(),
            }
        }
    });

    if std::env::var_os("MIDPOINT_WRITE_FIXTURES").is_some() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/core/test/fixtures/accounts.json");
        let text = serde_json::to_string_pretty(&doc).unwrap() + "\n";
        std::fs::write(&path, text).unwrap();
        println!("wrote {}", path.display());
    }
}
