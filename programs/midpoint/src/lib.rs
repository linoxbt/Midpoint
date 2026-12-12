//! Midpoint: settle a large OTC trade in a thin Solana token at a signed,
//! manipulation-checked reference price, in one atomic transaction.
//!
//! The seller escrows tokens and sets a minimum USDC proceeds. The buyer
//! takes the deal with a maximum USDC payment. A price signer (the attester)
//! signs a reference price built from CoinGecko pool data; `take` verifies
//! that Ed25519 signature and swaps atomically only if both limits hold.
//!
//! Build features: exactly one of `mainnet`, `devnet`, `localnet` (default),
//! plus optional `token2022`.

#![allow(unexpected_cfgs)]

pub mod attestation;
pub mod constants;
pub mod errors;
pub mod events;
pub mod math;
pub mod state;

use anchor_lang::prelude::*;

pub use attestation::AttestationArgs;
pub use constants::*;
pub use errors::*;
pub use events::*;
pub use state::*;

#[cfg(not(any(feature = "mainnet", feature = "devnet", feature = "localnet")))]
compile_error!(
    "enable exactly one cluster feature: mainnet, devnet or localnet \
     (deploy builds: --no-default-features --features devnet|mainnet)"
);

#[cfg(any(
    all(feature = "mainnet", feature = "devnet"),
    all(feature = "mainnet", feature = "localnet"),
    all(feature = "devnet", feature = "localnet"),
))]
compile_error!(
    "cluster features mainnet, devnet and localnet are mutually exclusive \
     (did you forget --no-default-features?)"
);

declare_id!("8SnHiNCeSzXKTjVXZMxzogoqnq9ZLuDE4Hay3ATeAiXC");

#[program]
pub mod midpoint {
    #[allow(unused_imports)]
    use super::*;

    // Instructions arrive in phase 2: initialize_config, set_config,
    // create_deal, take, cancel.
}
