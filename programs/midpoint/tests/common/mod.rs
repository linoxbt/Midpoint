//! Shared LiteSVM harness for the program suites.
//!
//! Every suite runs the real SBPF binary from `anchor build`, never the host
//! build of the crate, so what passes here is what deploys. The binary path
//! is `MIDPOINT_SO` if set, else `target/deploy/midpoint.so` (or
//! `midpoint-token2022.so` when the tests are built with `token2022`).
//!
//! Tokens are created through the real SPL Token and Token-2022 programs
//! bundled with LiteSVM, so mint rules are exercised against genuine state.
//! The one exception is the USDC mint, which must sit at the fixed localnet
//! address `USDC_MINT` and so is written directly.

#![allow(dead_code)]

use std::path::PathBuf;

use anchor_lang::prelude::{Clock, Pubkey};
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program_pack::Pack;
use anchor_lang::solana_program::system_instruction;
use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
use anchor_spl::token::spl_token;
use anchor_spl::token_2022::spl_token_2022;
use anchor_spl::token_2022::spl_token_2022::extension::ExtensionType;
use anchor_spl::token_2022::spl_token_2022::instruction::AuthorityType;
use litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use litesvm::LiteSVM;
use midpoint::attestation::{build_bid_message, build_message, encode_message, AttestationArgs};
use midpoint::constants::{
    BID_SEED, BID_VAULT_SEED, CONFIG_SEED, DEAL_SEED, MAX_ATTESTATION_TTL_SECS, METHOD_CANDLE_VWAP,
    USDC_DECIMALS, USDC_MINT, VAULT_SEED, WINDOW_SECS,
};
use midpoint::errors::MidpointError;
use midpoint::state::{Bid, Config, Deal};
use solana_account::Account;
pub use solana_instruction_error::InstructionError;
use solana_keypair::Keypair;
use solana_message::{Message, VersionedMessage};
use solana_signer::Signer;
use solana_transaction::versioned::VersionedTransaction;
pub use solana_transaction_error::TransactionError;

pub use anchor_lang::error::ErrorCode as AnchorErrorCode;

pub type TxResult = Result<TransactionMetadata, Box<FailedTransactionMetadata>>;

/// Start of every test clock: 2026-12-12T00:00:00Z.
pub const T0: i64 = 1_796_947_200;
pub const SOL: u64 = 1_000_000_000;
/// 1 USDC in base units.
pub const USDC: u64 = 1_000_000;
/// $1 in price_usd_e18 units.
pub const ONE_USD_E18: u128 = 1_000_000_000_000_000_000;

pub const ASSOCIATED_TOKEN_PROGRAM_ID: Pubkey = midpoint::constants::ASSOCIATED_TOKEN_PROGRAM_ID;
pub const ED25519_PROGRAM: Pubkey = solana_sdk_ids::ed25519_program::ID;
pub const INSTRUCTIONS_SYSVAR: Pubkey = solana_sdk_ids::sysvar::instructions::ID;

// ---------------------------------------------------------------------------
// Binary paths
// ---------------------------------------------------------------------------

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

pub fn midpoint_so_path() -> PathBuf {
    if let Ok(p) = std::env::var("MIDPOINT_SO") {
        return PathBuf::from(p);
    }
    let name = if cfg!(feature = "token2022") {
        "midpoint-token2022.so"
    } else {
        "midpoint.so"
    };
    repo_root().join("target/deploy").join(name)
}

pub fn cpi_proxy_so_path() -> PathBuf {
    repo_root().join("test-programs/cpi-proxy/target/deploy/cpi_proxy.so")
}

fn read_so(path: &PathBuf, how: &str) -> Vec<u8> {
    std::fs::read(path).unwrap_or_else(|e| {
        panic!(
            "cannot read {} ({e}); build it first: {how}",
            path.display()
        )
    })
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/// The custom error code of the failing instruction, if any.
pub fn custom_code(res: &TxResult) -> Option<u32> {
    match res {
        Err(e) => match &e.err {
            TransactionError::InstructionError(_, InstructionError::Custom(c)) => Some(*c),
            _ => None,
        },
        Ok(_) => None,
    }
}

/// Index of the failing instruction and its error, if an instruction failed.
pub fn instruction_error(res: &TxResult) -> Option<(u8, InstructionError)> {
    match res {
        Err(e) => match &e.err {
            TransactionError::InstructionError(i, err) => Some((*i, err.clone())),
            _ => None,
        },
        Ok(_) => None,
    }
}

pub fn code(e: MidpointError) -> u32 {
    anchor_lang::error::ERROR_CODE_OFFSET + e as u32
}

pub fn anchor_code(e: AnchorErrorCode) -> u32 {
    e as u32
}

fn logs(res: &TxResult) -> String {
    match res {
        Ok(m) => m.logs.join("\n"),
        Err(e) => format!("{:?}\n{}", e.err, e.meta.logs.join("\n")),
    }
}

#[track_caller]
pub fn assert_ok(res: &TxResult) {
    assert!(res.is_ok(), "expected success, got:\n{}", logs(res));
}

#[track_caller]
pub fn assert_err(res: &TxResult, e: MidpointError) {
    assert_code(res, code(e), &format!("{e:?}"));
}

#[track_caller]
pub fn assert_anchor_err(res: &TxResult, e: AnchorErrorCode) {
    assert_code(res, anchor_code(e), &format!("{e:?}"));
}

/// SPL Token's `TokenError::InsufficientFunds`, returned by its transfer.
pub const SPL_INSUFFICIENT_FUNDS: u32 = 1;
/// The System Program's `SystemError::AccountAlreadyInUse`.
pub const SYSTEM_ACCOUNT_IN_USE: u32 = 0;

#[track_caller]
pub fn assert_code(res: &TxResult, expected: u32, name: &str) {
    assert_eq!(
        custom_code(res),
        Some(expected),
        "expected {name} ({expected}), got:\n{}",
        logs(res)
    );
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

pub struct Env {
    pub svm: LiteSVM,
    /// The program's upgrade authority, and so the config admin.
    pub admin: Keypair,
    pub attester: Keypair,
    /// Mint authority of the localnet USDC mint.
    pub usdc_authority: Keypair,
}

impl Env {
    /// A chain with the program loaded and the config initialized.
    pub fn new() -> Self {
        let mut env = Self::uninitialized();
        let attester = env.attester.pubkey();
        assert_ok(&env.initialize_config(attester, USDC_MINT));
        env
    }

    /// A chain with the program loaded, the upgrade authority set to
    /// `admin`, and the USDC mint in place, but no config yet.
    pub fn uninitialized() -> Self {
        let mut svm = LiteSVM::new();
        let so = read_so(&midpoint_so_path(), "anchor build -- --features localnet");
        svm.add_program(midpoint::ID, &so).expect("midpoint loads");

        let admin = Keypair::new();
        let attester = Keypair::new();
        let usdc_authority = Keypair::new();
        svm.airdrop(&admin.pubkey(), 100 * SOL).unwrap();
        svm.airdrop(&usdc_authority.pubkey(), 10 * SOL).unwrap();

        let mut env = Self {
            svm,
            admin,
            attester,
            usdc_authority,
        };
        env.set_upgrade_authority(Some(env.admin.pubkey()));
        env.write_usdc_mint();
        env.set_clock(T0);
        env
    }

    /// Rewrites the ProgramData header LiteSVM created (authority None).
    /// Layout (bincode): u32 tag = 3, u64 slot, Option<Pubkey>.
    pub fn set_upgrade_authority(&mut self, authority: Option<Pubkey>) {
        let pd = program_data_address();
        let mut acct: Account = self.svm.get_account(&pd).expect("programdata exists");
        assert_eq!(&acct.data[..4], &3u32.to_le_bytes(), "ProgramData tag");
        match authority {
            Some(a) => {
                acct.data[12] = 1;
                acct.data[13..45].copy_from_slice(a.as_ref());
            }
            None => {
                acct.data[12] = 0;
                acct.data[13..45].fill(0);
            }
        }
        self.svm.set_account(pd, acct).unwrap();
    }

    fn write_usdc_mint(&mut self) {
        let mint = spl_token::state::Mint {
            mint_authority: Some(self.usdc_authority.pubkey()).into(),
            supply: 0,
            decimals: USDC_DECIMALS,
            is_initialized: true,
            freeze_authority: None.into(),
        };
        self.write_mint_at(USDC_MINT, &mint);
    }

    /// Writes a classic SPL mint at an arbitrary address.
    pub fn write_mint_at(&mut self, address: Pubkey, mint: &spl_token::state::Mint) {
        let mut data = vec![0u8; spl_token::state::Mint::LEN];
        spl_token::state::Mint::pack(*mint, &mut data).unwrap();
        let lamports = self.svm.minimum_balance_for_rent_exemption(data.len());
        self.svm
            .set_account(
                address,
                Account {
                    lamports,
                    data,
                    owner: spl_token::ID,
                    executable: false,
                    rent_epoch: 0,
                },
            )
            .unwrap();
    }

    /// Writes a token program's native (wrapped-SOL) mint as the real one
    /// is: 9 decimals, no mint or freeze authority.
    pub fn native_mint(&mut self, program: Pubkey) -> TestMint {
        let key = if program == spl_token::ID {
            spl_token::native_mint::ID
        } else {
            spl_token_2022::native_mint::ID
        };
        let mint = spl_token::state::Mint {
            mint_authority: None.into(),
            supply: 0,
            decimals: 9,
            is_initialized: true,
            freeze_authority: None.into(),
        };
        self.write_mint_at(key, &mint);
        let mut account = self.svm.get_account(&key).unwrap();
        account.owner = program;
        self.svm.set_account(key, account).unwrap();
        TestMint {
            key,
            program,
            decimals: 9,
            authority: Keypair::new(),
        }
    }

    pub fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    pub fn set_clock(&mut self, unix_timestamp: i64) {
        let mut clock = self.svm.get_sysvar::<Clock>();
        clock.unix_timestamp = unix_timestamp;
        self.svm.set_sysvar(&clock);
    }

    pub fn advance(&mut self, secs: i64) {
        let t = self.now() + secs;
        self.set_clock(t);
    }

    pub fn funded(&mut self) -> Keypair {
        let k = Keypair::new();
        self.svm.airdrop(&k.pubkey(), 10 * SOL).unwrap();
        k
    }

    /// Sends one transaction. The first signer pays. The blockhash is expired
    /// afterwards so an identical retry is a new transaction, not a duplicate.
    pub fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> TxResult {
        let payer = signers.first().expect("at least one signer").pubkey();
        let blockhash = self.svm.latest_blockhash();
        let msg = Message::new_with_blockhash(ixs, Some(&payer), &blockhash);
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), signers)
            .expect("signers match the message");
        let res = self.svm.send_transaction(tx).map_err(Box::new);
        self.svm.expire_blockhash();
        res
    }

    pub fn lamports(&self, key: &Pubkey) -> u64 {
        self.svm.get_account(key).map(|a| a.lamports).unwrap_or(0)
    }

    pub fn exists(&self, key: &Pubkey) -> bool {
        self.svm
            .get_account(key)
            .is_some_and(|a| a.lamports > 0 || !a.data.is_empty())
    }

    // -----------------------------------------------------------------------
    // Program accounts
    // -----------------------------------------------------------------------

    pub fn config(&self) -> Config {
        let a = self.svm.get_account(&config_pda()).expect("config exists");
        Config::try_deserialize(&mut &a.data[..]).unwrap()
    }

    pub fn deal(&self, key: &Pubkey) -> Deal {
        let a = self.svm.get_account(key).expect("deal exists");
        Deal::try_deserialize(&mut &a.data[..]).unwrap()
    }

    pub fn initialize_config(&mut self, attester: Pubkey, usdc_mint: Pubkey) -> TxResult {
        let admin = self.admin.insecure_clone();
        self.initialize_config_as(&admin, attester, usdc_mint)
    }

    pub fn initialize_config_as(
        &mut self,
        authority: &Keypair,
        attester: Pubkey,
        usdc_mint: Pubkey,
    ) -> TxResult {
        let ix = Instruction {
            program_id: midpoint::ID,
            accounts: midpoint::accounts::InitializeConfig {
                authority: authority.pubkey(),
                config: config_pda(),
                program: midpoint::ID,
                program_data: program_data_address(),
                system_program: anchor_lang::system_program::ID,
            }
            .to_account_metas(None),
            data: midpoint::instruction::InitializeConfig {
                attester,
                usdc_mint,
            }
            .data(),
        };
        self.send(&[ix], &[authority])
    }

    pub fn set_config(
        &mut self,
        signer: &Keypair,
        attester: Option<Pubkey>,
        paused: Option<bool>,
        admin: Option<Pubkey>,
    ) -> TxResult {
        let ix = Instruction {
            program_id: midpoint::ID,
            accounts: midpoint::accounts::SetConfig {
                admin: signer.pubkey(),
                config: config_pda(),
            }
            .to_account_metas(None),
            data: midpoint::instruction::SetConfig {
                attester,
                paused,
                admin,
            }
            .data(),
        };
        self.send(&[ix], &[signer])
    }

    pub fn accept_admin(&mut self, signer: &Keypair) -> TxResult {
        let ix = Instruction {
            program_id: midpoint::ID,
            accounts: midpoint::accounts::AcceptAdmin {
                new_admin: signer.pubkey(),
                config: config_pda(),
            }
            .to_account_metas(None),
            data: midpoint::instruction::AcceptAdmin {}.data(),
        };
        self.send(&[ix], &[signer])
    }

    pub fn recover_attester(&mut self, signer: &Keypair, attester: Pubkey) -> TxResult {
        let ix = Instruction {
            program_id: midpoint::ID,
            accounts: midpoint::accounts::RecoverAttester {
                authority: signer.pubkey(),
                config: config_pda(),
                program: midpoint::ID,
                program_data: program_data_address(),
            }
            .to_account_metas(None),
            data: midpoint::instruction::RecoverAttester { attester }.data(),
        };
        self.send(&[ix], &[signer])
    }

    pub fn migrate_config(&mut self, signer: &Keypair) -> TxResult {
        let ix = Instruction {
            program_id: midpoint::ID,
            accounts: midpoint::accounts::MigrateConfig {
                admin: signer.pubkey(),
                config: config_pda(),
                system_program: anchor_lang::system_program::ID,
            }
            .to_account_metas(None),
            data: midpoint::instruction::MigrateConfig {}.data(),
        };
        self.send(&[ix], &[signer])
    }

    /// Writes a raw account (any owner, any data), rent-exempt.
    pub fn write_account(&mut self, address: Pubkey, owner: Pubkey, data: Vec<u8>) {
        let lamports = self.svm.minimum_balance_for_rent_exemption(data.len());
        self.svm
            .set_account(
                address,
                Account {
                    lamports,
                    data,
                    owner,
                    executable: false,
                    rent_epoch: 0,
                },
            )
            .unwrap();
    }

    /// Copies an account's data and owner to a fresh address: same bytes,
    /// wrong address (fails seeds and address constraints only).
    pub fn clone_to_new_address(&mut self, src: &Pubkey) -> Pubkey {
        let a = self.svm.get_account(src).expect("source exists");
        let key = Pubkey::new_unique();
        self.svm.set_account(key, a).unwrap();
        key
    }

    /// A token account written directly: any owning program, any mint and
    /// authority, so a test can break exactly one token constraint.
    pub fn fake_token_account(
        &mut self,
        program: Pubkey,
        mint: Pubkey,
        authority: Pubkey,
        amount: u64,
    ) -> Pubkey {
        let state = spl_token::state::Account {
            mint,
            owner: authority,
            amount,
            delegate: None.into(),
            state: spl_token::state::AccountState::Initialized,
            is_native: None.into(),
            delegated_amount: 0,
            close_authority: None.into(),
        };
        let mut data = vec![0u8; spl_token::state::Account::LEN];
        spl_token::state::Account::pack(state, &mut data).unwrap();
        let key = Pubkey::new_unique();
        self.write_account(key, program, data);
        key
    }

    pub fn pause(&mut self, paused: bool) {
        let admin = self.admin.insecure_clone();
        assert_ok(&self.set_config(&admin, None, Some(paused), None));
    }

    // -----------------------------------------------------------------------
    // Tokens
    // -----------------------------------------------------------------------

    /// Creates a mint through the token program. The mint authority stays
    /// with the returned `TestMint` until `revoke_mint_authority`.
    pub fn create_mint(&mut self, spec: MintSpec) -> TestMint {
        let authority = self.funded();
        let mint = Keypair::new();
        let program = spec.program();
        let extensions: Vec<ExtensionType> = spec.extensions();
        let space = if program == spl_token::ID {
            spl_token::state::Mint::LEN
        } else {
            ExtensionType::try_calculate_account_len::<spl_token_2022::state::Mint>(&extensions)
                .unwrap()
        };
        // Generous lamports: TokenMetadata reallocs the mint later.
        let lamports = self.svm.minimum_balance_for_rent_exemption(space + 1_024);

        let mut ixs = vec![system_instruction::create_account(
            &authority.pubkey(),
            &mint.pubkey(),
            lamports,
            space as u64,
            &program,
        )];
        if spec.metadata {
            ixs.push(
                spl_token_2022::extension::metadata_pointer::instruction::initialize(
                    &program,
                    &mint.pubkey(),
                    Some(authority.pubkey()),
                    Some(mint.pubkey()),
                )
                .unwrap(),
            );
        }
        if let Some(bps) = spec.transfer_fee_bps {
            ixs.push(
                spl_token_2022::extension::transfer_fee::instruction::initialize_transfer_fee_config(
                    &program,
                    &mint.pubkey(),
                    None,
                    None,
                    bps,
                    u64::MAX,
                )
                .unwrap(),
            );
        }
        if let Some(extra) = spec.extra {
            ixs.push(extra.init_ix(&program, &mint.pubkey(), &authority.pubkey()));
        }
        let freeze = spec.freeze_authority.then(|| authority.pubkey());
        ixs.push(
            spl_token_2022::instruction::initialize_mint2(
                &program,
                &mint.pubkey(),
                &authority.pubkey(),
                freeze.as_ref(),
                spec.decimals,
            )
            .unwrap(),
        );
        if spec.metadata {
            ixs.push(spl_token_metadata_interface::instruction::initialize(
                &program,
                &mint.pubkey(),
                &authority.pubkey(),
                &mint.pubkey(),
                &authority.pubkey(),
                "Long Tail Test".into(),
                "LTT".into(),
                "https://example.invalid/ltt.json".into(),
            ));
        }
        assert_ok(&self.send(&ixs, &[&authority, &mint]));
        TestMint {
            key: mint.pubkey(),
            program,
            decimals: spec.decimals,
            authority,
        }
    }

    /// A plain token account (not an ATA) for `owner`.
    pub fn create_token_account(&mut self, mint: &TestMint, owner: &Pubkey) -> Pubkey {
        let account = Keypair::new();
        let payer = mint.authority.insecure_clone();
        let space = if mint.program == spl_token::ID {
            spl_token::state::Account::LEN
        } else {
            let mint_acct = self.svm.get_account(&mint.key).unwrap();
            let state = spl_token_2022::extension::StateWithExtensions::<
                spl_token_2022::state::Mint,
            >::unpack(&mint_acct.data)
            .unwrap();
            use spl_token_2022::extension::BaseStateWithExtensions;
            let required = ExtensionType::get_required_init_account_extensions(
                &state.get_extension_types().unwrap(),
            );
            ExtensionType::try_calculate_account_len::<spl_token_2022::state::Account>(&required)
                .unwrap()
        };
        let lamports = self.svm.minimum_balance_for_rent_exemption(space);
        let ixs = [
            system_instruction::create_account(
                &payer.pubkey(),
                &account.pubkey(),
                lamports,
                space as u64,
                &mint.program,
            ),
            spl_token_2022::instruction::initialize_account3(
                &mint.program,
                &account.pubkey(),
                &mint.key,
                owner,
            )
            .unwrap(),
        ];
        assert_ok(&self.send(&ixs, &[&payer, &account]));
        account.pubkey()
    }

    /// `owner`'s associated token account for `mint`, created through the
    /// Associated Token Account program (idempotent).
    pub fn create_ata(&mut self, mint: &TestMint, owner: &Pubkey) -> Pubkey {
        let ata = ata_address(owner, &mint.key, &mint.program);
        let payer = self.funded();
        let ix = Instruction {
            program_id: ASSOCIATED_TOKEN_PROGRAM_ID,
            accounts: vec![
                AccountMeta::new(payer.pubkey(), true),
                AccountMeta::new(ata, false),
                AccountMeta::new_readonly(*owner, false),
                AccountMeta::new_readonly(mint.key, false),
                AccountMeta::new_readonly(anchor_lang::system_program::ID, false),
                AccountMeta::new_readonly(mint.program, false),
            ],
            data: vec![1],
        };
        assert_ok(&self.send(&[ix], &[&payer]));
        ata
    }

    /// A funded associated token account: create, then mint `amount` into it.
    pub fn ata_with(&mut self, mint: &TestMint, owner: &Pubkey, amount: u64) -> Pubkey {
        let acct = self.create_ata(mint, owner);
        if amount > 0 {
            self.mint_to(mint, &acct, amount);
        }
        acct
    }

    pub fn usdc_ata_with(&mut self, owner: &Pubkey, amount: u64) -> Pubkey {
        let usdc = self.usdc();
        self.ata_with(&usdc, owner, amount)
    }

    pub fn mint_to(&mut self, mint: &TestMint, dest: &Pubkey, amount: u64) {
        let ix = spl_token_2022::instruction::mint_to_checked(
            &mint.program,
            &mint.key,
            dest,
            &mint.authority.pubkey(),
            &[],
            amount,
            mint.decimals,
        )
        .unwrap();
        let auth = mint.authority.insecure_clone();
        assert_ok(&self.send(&[ix], &[&auth]));
    }

    /// A funded token account: create, then mint `amount` into it.
    pub fn token_account_with(&mut self, mint: &TestMint, owner: &Pubkey, amount: u64) -> Pubkey {
        let acct = self.create_token_account(mint, owner);
        if amount > 0 {
            self.mint_to(mint, &acct, amount);
        }
        acct
    }

    pub fn revoke_mint_authority(&mut self, mint: &TestMint) {
        let ix = spl_token_2022::instruction::set_authority(
            &mint.program,
            &mint.key,
            None,
            AuthorityType::MintTokens,
            &mint.authority.pubkey(),
            &[],
        )
        .unwrap();
        let auth = mint.authority.insecure_clone();
        assert_ok(&self.send(&[ix], &[&auth]));
    }

    pub fn usdc(&self) -> TestMint {
        TestMint {
            key: USDC_MINT,
            program: spl_token::ID,
            decimals: USDC_DECIMALS,
            authority: self.usdc_authority.insecure_clone(),
        }
    }

    pub fn usdc_account_with(&mut self, owner: &Pubkey, amount: u64) -> Pubkey {
        let usdc = self.usdc();
        self.token_account_with(&usdc, owner, amount)
    }

    pub fn token_balance(&self, account: &Pubkey) -> u64 {
        let a = self.svm.get_account(account).expect("token account exists");
        spl_token::state::Account::unpack_from_slice(&a.data[..spl_token::state::Account::LEN])
            .unwrap()
            .amount
    }

    // -----------------------------------------------------------------------
    // Deals
    // -----------------------------------------------------------------------

    pub fn create_deal_ix(&self, d: &DealSetup, p: &DealParams) -> Instruction {
        self.create_deal_ix_with(d, p, |_| {})
    }

    /// `create_deal` with the account list edited by `edit`.
    pub fn create_deal_ix_with(
        &self,
        d: &DealSetup,
        p: &DealParams,
        edit: impl FnOnce(&mut midpoint::accounts::CreateDeal),
    ) -> Instruction {
        let deal = deal_pda(&d.seller.pubkey(), p.deal_id);
        let mut accounts = midpoint::accounts::CreateDeal {
            seller: d.seller.pubkey(),
            config: config_pda(),
            deal,
            token_mint: d.mint.key,
            vault: vault_pda(&deal),
            seller_token_account: d.seller_tokens,
            token_program: d.mint.program,
            system_program: anchor_lang::system_program::ID,
        };
        edit(&mut accounts);
        Instruction {
            program_id: midpoint::ID,
            accounts: accounts.to_account_metas(None),
            data: midpoint::instruction::CreateDeal {
                deal_id: p.deal_id,
                token_amount: p.token_amount,
                min_proceeds_usdc: p.min_proceeds_usdc,
                discount_bps: p.discount_bps,
                expires_at: p.expires_at,
                allowed_buyer: p.allowed_buyer,
            }
            .data(),
        }
    }

    pub fn create_deal(&mut self, d: &DealSetup, p: &DealParams) -> TxResult {
        let ix = self.create_deal_ix(d, p);
        let seller = d.seller.insecure_clone();
        self.send(&[ix], &[&seller])
    }

    pub fn cancel_ix(&self, d: &DealSetup, deal: &Pubkey, signer: &Pubkey) -> Instruction {
        let signer = *signer;
        self.cancel_ix_with(d, deal, |a| a.seller = signer)
    }

    /// `cancel` by the seller, with the account list edited by `edit`.
    pub fn cancel_ix_with(
        &self,
        d: &DealSetup,
        deal: &Pubkey,
        edit: impl FnOnce(&mut midpoint::accounts::Cancel),
    ) -> Instruction {
        let mut accounts = midpoint::accounts::Cancel {
            seller: d.seller.pubkey(),
            deal: *deal,
            token_mint: d.mint.key,
            vault: vault_pda(deal),
            seller_token_account: d.seller_tokens,
            token_program: d.mint.program,
        };
        edit(&mut accounts);
        Instruction {
            program_id: midpoint::ID,
            accounts: accounts.to_account_metas(None),
            data: midpoint::instruction::Cancel {}.data(),
        }
    }

    pub fn cancel(&mut self, d: &DealSetup, deal: &Pubkey) -> TxResult {
        let ix = self.cancel_ix(d, deal, &d.seller.pubkey());
        let seller = d.seller.insecure_clone();
        self.send(&[ix], &[&seller])
    }

    pub fn take_ix(
        &self,
        d: &DealSetup,
        deal: &Pubkey,
        b: &BuyerSetup,
        max_payment_usdc: u64,
        args: &AttestationArgs,
    ) -> Instruction {
        self.take_ix_with(d, deal, b, max_payment_usdc, args, |_| {})
    }

    /// `take` with the account list edited by `edit`.
    pub fn take_ix_with(
        &self,
        d: &DealSetup,
        deal: &Pubkey,
        b: &BuyerSetup,
        max_payment_usdc: u64,
        args: &AttestationArgs,
        edit: impl FnOnce(&mut midpoint::accounts::Take),
    ) -> Instruction {
        let mut accounts = midpoint::accounts::Take {
            buyer: b.buyer.pubkey(),
            config: config_pda(),
            deal: *deal,
            seller: d.seller.pubkey(),
            token_mint: d.mint.key,
            vault: vault_pda(deal),
            buyer_token_account: b.tokens,
            usdc_mint: USDC_MINT,
            buyer_usdc: b.usdc,
            seller_usdc: d.seller_usdc,
            token_program: d.mint.program,
            usdc_token_program: spl_token::ID,
            instructions: INSTRUCTIONS_SYSVAR,
        };
        edit(&mut accounts);
        Instruction {
            program_id: midpoint::ID,
            accounts: accounts.to_account_metas(None),
            data: midpoint::instruction::Take {
                max_payment_usdc,
                args: args.clone(),
            }
            .data(),
        }
    }

    /// The message `take` will rebuild for `deal`, from on-chain state.
    pub fn message_for(&self, deal: &Pubkey, args: &AttestationArgs) -> [u8; 232] {
        build_message(deal, &self.deal(deal), args)
    }

    /// Attester-signed verify instruction, then `take`.
    pub fn take(
        &mut self,
        d: &DealSetup,
        deal: &Pubkey,
        b: &BuyerSetup,
        max_payment_usdc: u64,
        args: &AttestationArgs,
    ) -> TxResult {
        let msg = self.message_for(deal, args);
        let verify = ed25519_ix(&self.attester, &msg);
        let take = self.take_ix(d, deal, b, max_payment_usdc, args);
        let buyer = b.buyer.insecure_clone();
        self.send(&[verify, take], &[&buyer])
    }

    /// A seller with `amount` tokens of a fresh mint (authority revoked), and
    /// an empty USDC account.
    pub fn seller_with(&mut self, spec: MintSpec, amount: u64) -> DealSetup {
        let mint = self.create_mint(spec);
        let seller = self.funded();
        let seller_tokens = self.token_account_with(&mint, &seller.pubkey(), amount);
        if spec.revoke_mint_authority {
            self.revoke_mint_authority(&mint);
        }
        // `take` pays the seller into their associated USDC account.
        let seller_usdc = self.usdc_ata_with(&seller.pubkey(), 0);
        DealSetup {
            seller,
            mint,
            seller_tokens,
            seller_usdc,
        }
    }

    pub fn buyer_for(&mut self, d: &DealSetup, usdc: u64) -> BuyerSetup {
        let buyer = self.funded();
        let tokens = self.create_token_account(&d.mint, &buyer.pubkey());
        let usdc = self.usdc_account_with(&buyer.pubkey(), usdc);
        BuyerSetup {
            buyer,
            tokens,
            usdc,
        }
    }

    // -----------------------------------------------------------------------
    // Bids
    // -----------------------------------------------------------------------

    pub fn bid(&self, key: &Pubkey) -> Bid {
        let a = self.svm.get_account(key).expect("bid exists");
        Bid::try_deserialize(&mut &a.data[..]).unwrap()
    }

    pub fn create_bid_ix(&self, s: &BidSetup, p: &BidParams) -> Instruction {
        self.create_bid_ix_with(s, p, |_| {})
    }

    /// `create_bid` with the account list edited by `edit`.
    pub fn create_bid_ix_with(
        &self,
        s: &BidSetup,
        p: &BidParams,
        edit: impl FnOnce(&mut midpoint::accounts::CreateBid),
    ) -> Instruction {
        let bid = bid_pda(&s.buyer.pubkey(), p.bid_id);
        let mut accounts = midpoint::accounts::CreateBid {
            buyer: s.buyer.pubkey(),
            config: config_pda(),
            bid,
            token_mint: s.mint.key,
            usdc_mint: USDC_MINT,
            vault: bid_vault_pda(&bid),
            buyer_usdc: s.buyer_usdc,
            usdc_token_program: spl_token::ID,
            system_program: anchor_lang::system_program::ID,
        };
        edit(&mut accounts);
        Instruction {
            program_id: midpoint::ID,
            accounts: accounts.to_account_metas(None),
            data: midpoint::instruction::CreateBid {
                bid_id: p.bid_id,
                token_amount: p.token_amount,
                max_payment_usdc: p.max_payment_usdc,
                discount_bps: p.discount_bps,
                expires_at: p.expires_at,
                allowed_seller: p.allowed_seller,
            }
            .data(),
        }
    }

    pub fn create_bid(&mut self, s: &BidSetup, p: &BidParams) -> TxResult {
        let ix = self.create_bid_ix(s, p);
        let buyer = s.buyer.insecure_clone();
        self.send(&[ix], &[&buyer])
    }

    pub fn cancel_bid_ix(&self, s: &BidSetup, bid: &Pubkey, signer: &Pubkey) -> Instruction {
        let signer = *signer;
        self.cancel_bid_ix_with(s, bid, |a| a.buyer = signer)
    }

    /// `cancel_bid` by the buyer, with the account list edited by `edit`.
    pub fn cancel_bid_ix_with(
        &self,
        s: &BidSetup,
        bid: &Pubkey,
        edit: impl FnOnce(&mut midpoint::accounts::CancelBid),
    ) -> Instruction {
        let mut accounts = midpoint::accounts::CancelBid {
            buyer: s.buyer.pubkey(),
            bid: *bid,
            vault: bid_vault_pda(bid),
            usdc_mint: USDC_MINT,
            buyer_usdc: s.buyer_usdc,
            usdc_token_program: spl_token::ID,
        };
        edit(&mut accounts);
        Instruction {
            program_id: midpoint::ID,
            accounts: accounts.to_account_metas(None),
            data: midpoint::instruction::CancelBid {}.data(),
        }
    }

    pub fn cancel_bid(&mut self, s: &BidSetup, bid: &Pubkey) -> TxResult {
        let ix = self.cancel_bid_ix(s, bid, &s.buyer.pubkey());
        let buyer = s.buyer.insecure_clone();
        self.send(&[ix], &[&buyer])
    }

    pub fn fill_bid_ix(
        &self,
        s: &BidSetup,
        bid: &Pubkey,
        f: &FillerSetup,
        min_proceeds_usdc: u64,
        args: &AttestationArgs,
    ) -> Instruction {
        self.fill_bid_ix_with(s, bid, f, min_proceeds_usdc, args, |_| {})
    }

    /// `fill_bid` with the account list edited by `edit`.
    pub fn fill_bid_ix_with(
        &self,
        s: &BidSetup,
        bid: &Pubkey,
        f: &FillerSetup,
        min_proceeds_usdc: u64,
        args: &AttestationArgs,
        edit: impl FnOnce(&mut midpoint::accounts::FillBid),
    ) -> Instruction {
        let mut accounts = midpoint::accounts::FillBid {
            seller: f.seller.pubkey(),
            config: config_pda(),
            bid: *bid,
            buyer: s.buyer.pubkey(),
            token_mint: s.mint.key,
            vault: bid_vault_pda(bid),
            seller_token_account: f.tokens,
            buyer_token_account: s.buyer_tokens,
            usdc_mint: USDC_MINT,
            seller_usdc: f.usdc,
            buyer_usdc: s.buyer_usdc,
            token_program: s.mint.program,
            usdc_token_program: spl_token::ID,
            instructions: INSTRUCTIONS_SYSVAR,
        };
        edit(&mut accounts);
        Instruction {
            program_id: midpoint::ID,
            accounts: accounts.to_account_metas(None),
            data: midpoint::instruction::FillBid {
                min_proceeds_usdc,
                args: args.clone(),
            }
            .data(),
        }
    }

    /// The message `fill_bid` will rebuild for `bid`, from on-chain state.
    pub fn bid_message_for(&self, bid: &Pubkey, args: &AttestationArgs) -> [u8; 232] {
        build_bid_message(bid, &self.bid(bid), args)
    }

    /// Attester-signed verify instruction, then `fill_bid`.
    pub fn fill_bid(
        &mut self,
        s: &BidSetup,
        bid: &Pubkey,
        f: &FillerSetup,
        min_proceeds_usdc: u64,
        args: &AttestationArgs,
    ) -> TxResult {
        let msg = self.bid_message_for(bid, args);
        let verify = ed25519_ix(&self.attester, &msg);
        let fill = self.fill_bid_ix(s, bid, f, min_proceeds_usdc, args);
        let seller = f.seller.insecure_clone();
        self.send(&[verify, fill], &[&seller])
    }

    /// A buyer with `usdc` USDC and an empty token account for a fresh mint.
    /// The mint authority stays live so `filler_for` can mint sellers their
    /// tokens; `seal` revokes it, as the spec asks, before the bid is created.
    pub fn bidder_with(&mut self, spec: MintSpec, usdc: u64) -> BidSetup {
        let mut no_revoke = spec;
        no_revoke.revoke_mint_authority = false;
        let mint = self.create_mint(no_revoke);
        let buyer = self.funded();
        // `fill_bid` delivers and refunds into the buyer's associated accounts.
        let buyer_tokens = self.create_ata(&mint, &buyer.pubkey());
        let buyer_usdc = self.usdc_ata_with(&buyer.pubkey(), usdc);
        BidSetup {
            buyer,
            mint,
            buyer_tokens,
            buyer_usdc,
            revoke: spec.revoke_mint_authority,
        }
    }

    /// A seller holding `tokens` of the bid's mint and an empty USDC account.
    /// Call before `seal` (which revokes the mint authority).
    pub fn filler_for(&mut self, s: &BidSetup, tokens: u64) -> FillerSetup {
        let seller = self.funded();
        let tokens = self.token_account_with(&s.mint, &seller.pubkey(), tokens);
        let usdc = self.usdc_account_with(&seller.pubkey(), 0);
        FillerSetup {
            seller,
            tokens,
            usdc,
        }
    }

    /// Revokes the bid mint's authority, if the spec asked for it, once every
    /// seller has been minted their tokens.
    pub fn seal(&mut self, s: &BidSetup) {
        if s.revoke {
            self.revoke_mint_authority(&s.mint);
        }
    }

    /// An attestation valid right now for any deal.
    pub fn args(&self, price_usd_e18: u128) -> AttestationArgs {
        let now = self.now();
        AttestationArgs {
            price_usd_e18,
            liquidity_usd_cents: 12_345_600,
            pool_count: 2,
            pools_hash: [7u8; 32],
            method: METHOD_CANDLE_VWAP,
            flags: 0,
            window_secs: WINDOW_SECS,
            issued_at: now,
            expires_at: now + MAX_ATTESTATION_TTL_SECS,
        }
    }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
pub struct MintSpec {
    pub decimals: u8,
    pub token2022: bool,
    /// MetadataPointer + TokenMetadata (Token-2022 only).
    pub metadata: bool,
    pub transfer_fee_bps: Option<u16>,
    pub freeze_authority: bool,
    pub revoke_mint_authority: bool,
    /// One more Token-2022 mint extension (Token-2022 only).
    pub extra: Option<ExtraExtension>,
}

/// Token-2022 mint extensions the program refuses, for the rejection tests.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExtraExtension {
    TransferHook,
    PermanentDelegate,
    /// Default account state `Initialized` (`Frozen` would also need a
    /// freeze authority, which is refused on its own).
    DefaultAccountState,
    MintCloseAuthority,
    NonTransferable,
    Pausable,
    InterestBearing,
}

impl ExtraExtension {
    pub const ALL: [ExtraExtension; 7] = [
        ExtraExtension::TransferHook,
        ExtraExtension::PermanentDelegate,
        ExtraExtension::DefaultAccountState,
        ExtraExtension::MintCloseAuthority,
        ExtraExtension::NonTransferable,
        ExtraExtension::Pausable,
        ExtraExtension::InterestBearing,
    ];

    fn extension_type(self) -> ExtensionType {
        match self {
            ExtraExtension::TransferHook => ExtensionType::TransferHook,
            ExtraExtension::PermanentDelegate => ExtensionType::PermanentDelegate,
            ExtraExtension::DefaultAccountState => ExtensionType::DefaultAccountState,
            ExtraExtension::MintCloseAuthority => ExtensionType::MintCloseAuthority,
            ExtraExtension::NonTransferable => ExtensionType::NonTransferable,
            ExtraExtension::Pausable => ExtensionType::Pausable,
            ExtraExtension::InterestBearing => ExtensionType::InterestBearingConfig,
        }
    }

    fn init_ix(self, program: &Pubkey, mint: &Pubkey, authority: &Pubkey) -> Instruction {
        use spl_token_2022::extension as ext;
        match self {
            ExtraExtension::TransferHook => ext::transfer_hook::instruction::initialize(
                program,
                mint,
                Some(*authority),
                Some(Pubkey::new_unique()),
            ),
            ExtraExtension::PermanentDelegate => {
                spl_token_2022::instruction::initialize_permanent_delegate(program, mint, authority)
            }
            ExtraExtension::DefaultAccountState => {
                ext::default_account_state::instruction::initialize_default_account_state(
                    program,
                    mint,
                    &spl_token_2022::state::AccountState::Initialized,
                )
            }
            ExtraExtension::MintCloseAuthority => {
                spl_token_2022::instruction::initialize_mint_close_authority(
                    program,
                    mint,
                    Some(authority),
                )
            }
            ExtraExtension::NonTransferable => {
                spl_token_2022::instruction::initialize_non_transferable_mint(program, mint)
            }
            ExtraExtension::Pausable => {
                ext::pausable::instruction::initialize(program, mint, authority)
            }
            ExtraExtension::InterestBearing => ext::interest_bearing_mint::instruction::initialize(
                program,
                mint,
                Some(*authority),
                100,
            ),
        }
        .unwrap()
    }
}

impl MintSpec {
    pub fn classic(decimals: u8) -> Self {
        Self {
            decimals,
            token2022: false,
            metadata: false,
            transfer_fee_bps: None,
            freeze_authority: false,
            revoke_mint_authority: true,
            extra: None,
        }
    }

    pub fn token2022(decimals: u8) -> Self {
        Self {
            token2022: true,
            ..Self::classic(decimals)
        }
    }

    fn program(&self) -> Pubkey {
        if self.token2022 {
            spl_token_2022::ID
        } else {
            spl_token::ID
        }
    }

    fn extensions(&self) -> Vec<ExtensionType> {
        let mut v = Vec::new();
        if self.metadata {
            v.push(ExtensionType::MetadataPointer);
        }
        if self.transfer_fee_bps.is_some() {
            v.push(ExtensionType::TransferFeeConfig);
        }
        if let Some(extra) = self.extra {
            v.push(extra.extension_type());
        }
        v
    }
}

pub struct TestMint {
    pub key: Pubkey,
    pub program: Pubkey,
    pub decimals: u8,
    pub authority: Keypair,
}

pub struct DealSetup {
    pub seller: Keypair,
    pub mint: TestMint,
    pub seller_tokens: Pubkey,
    pub seller_usdc: Pubkey,
}

pub struct BuyerSetup {
    pub buyer: Keypair,
    pub tokens: Pubkey,
    pub usdc: Pubkey,
}

#[derive(Debug, Clone)]
pub struct DealParams {
    pub deal_id: u64,
    pub token_amount: u64,
    pub min_proceeds_usdc: u64,
    pub discount_bps: u16,
    pub expires_at: i64,
    pub allowed_buyer: Option<Pubkey>,
}

impl DealParams {
    /// One day from `now`, no discount, open to anyone.
    pub fn new(now: i64, token_amount: u64, min_proceeds_usdc: u64) -> Self {
        Self {
            deal_id: 1,
            token_amount,
            min_proceeds_usdc,
            discount_bps: 0,
            expires_at: now + 86_400,
            allowed_buyer: None,
        }
    }
}

pub struct BidSetup {
    pub buyer: Keypair,
    pub mint: TestMint,
    pub buyer_tokens: Pubkey,
    pub buyer_usdc: Pubkey,
    pub revoke: bool,
}

pub struct FillerSetup {
    pub seller: Keypair,
    pub tokens: Pubkey,
    pub usdc: Pubkey,
}

#[derive(Debug, Clone)]
pub struct BidParams {
    pub bid_id: u64,
    pub token_amount: u64,
    pub max_payment_usdc: u64,
    pub discount_bps: u16,
    pub expires_at: i64,
    pub allowed_seller: Option<Pubkey>,
}

impl BidParams {
    /// One day from `now`, no discount, open to any seller.
    pub fn new(now: i64, token_amount: u64, max_payment_usdc: u64) -> Self {
        Self {
            bid_id: 1,
            token_amount,
            max_payment_usdc,
            discount_bps: 0,
            expires_at: now + 86_400,
            allowed_seller: None,
        }
    }
}

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

pub fn config_pda() -> Pubkey {
    Pubkey::find_program_address(&[CONFIG_SEED], &midpoint::ID).0
}

pub fn deal_pda(seller: &Pubkey, deal_id: u64) -> Pubkey {
    Pubkey::find_program_address(
        &[DEAL_SEED, seller.as_ref(), &deal_id.to_le_bytes()],
        &midpoint::ID,
    )
    .0
}

pub fn vault_pda(deal: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[VAULT_SEED, deal.as_ref()], &midpoint::ID).0
}

pub fn bid_pda(buyer: &Pubkey, bid_id: u64) -> Pubkey {
    Pubkey::find_program_address(
        &[BID_SEED, buyer.as_ref(), &bid_id.to_le_bytes()],
        &midpoint::ID,
    )
    .0
}

pub fn bid_vault_pda(bid: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[BID_VAULT_SEED, bid.as_ref()], &midpoint::ID).0
}

pub fn ata_address(owner: &Pubkey, mint: &Pubkey, token_program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[owner.as_ref(), token_program.as_ref(), mint.as_ref()],
        &ASSOCIATED_TOKEN_PROGRAM_ID,
    )
    .0
}

pub fn program_data_address() -> Pubkey {
    Pubkey::find_program_address(
        &[midpoint::ID.as_ref()],
        &anchor_lang::solana_program::bpf_loader_upgradeable::ID,
    )
    .0
}

// ---------------------------------------------------------------------------
// Ed25519 verify instructions
// ---------------------------------------------------------------------------

/// Offsets of a one-signature verify instruction in the web3.js layout:
/// header (16), public key (32), signature (64), message.
pub const PK_OFFSET: u16 = 16;
pub const SIG_OFFSET: u16 = 48;
pub const MSG_OFFSET: u16 = 112;

/// Raw parts, so suites can tamper with any field.
#[derive(Debug, Clone)]
pub struct VerifyParts {
    pub num_signatures: u8,
    pub sig_offset: u16,
    pub sig_ix: u16,
    pub pk_offset: u16,
    pub pk_ix: u16,
    pub msg_offset: u16,
    pub msg_len: u16,
    pub msg_ix: u16,
    pub pubkey: [u8; 32],
    pub signature: [u8; 64],
    pub message: Vec<u8>,
}

impl VerifyParts {
    pub fn signed(signer: &Keypair, message: &[u8]) -> Self {
        let sig = signer.sign_message(message);
        Self {
            num_signatures: 1,
            sig_offset: SIG_OFFSET,
            sig_ix: u16::MAX,
            pk_offset: PK_OFFSET,
            pk_ix: u16::MAX,
            msg_offset: MSG_OFFSET,
            msg_len: message.len() as u16,
            msg_ix: u16::MAX,
            pubkey: signer.pubkey().to_bytes(),
            signature: sig.into(),
            message: message.to_vec(),
        }
    }

    pub fn data(&self) -> Vec<u8> {
        let mut d = vec![self.num_signatures, 0];
        for v in [
            self.sig_offset,
            self.sig_ix,
            self.pk_offset,
            self.pk_ix,
            self.msg_offset,
            self.msg_len,
            self.msg_ix,
        ] {
            d.extend_from_slice(&v.to_le_bytes());
        }
        d.extend_from_slice(&self.pubkey);
        d.extend_from_slice(&self.signature);
        d.extend_from_slice(&self.message);
        d
    }

    pub fn ix(&self) -> Instruction {
        ed25519_raw_ix(self.data())
    }
}

pub fn ed25519_raw_ix(data: Vec<u8>) -> Instruction {
    Instruction {
        program_id: ED25519_PROGRAM,
        accounts: vec![],
        data,
    }
}

pub fn ed25519_ix(signer: &Keypair, message: &[u8]) -> Instruction {
    VerifyParts::signed(signer, message).ix()
}

/// Re-exported for suites that build messages for the wrong context.
pub fn encode(
    genesis: &[u8; 32],
    program: &Pubkey,
    deal: &Pubkey,
    mint: &Pubkey,
    created_at: i64,
    args: &AttestationArgs,
) -> [u8; 232] {
    encode_message(genesis, program, deal, mint, created_at, args)
}

pub fn readonly(key: Pubkey) -> AccountMeta {
    AccountMeta::new_readonly(key, false)
}
