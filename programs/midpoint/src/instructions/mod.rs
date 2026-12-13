//! Instruction account structs and handlers. Each module exports its
//! `#[derive(Accounts)]` struct and a `handle_*` function; `lib.rs` wires them
//! into the `#[program]` module.

pub mod admin;
pub mod cancel;
pub mod cancel_bid;
pub mod create_bid;
pub mod create_deal;
pub mod fill_bid;
pub mod take;
mod vault;

pub use admin::*;
pub use cancel::*;
pub use cancel_bid::*;
pub use create_bid::*;
pub use create_deal::*;
pub use fill_bid::*;
pub use take::*;
