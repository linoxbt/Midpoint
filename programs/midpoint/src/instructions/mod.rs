//! Instruction account structs and handlers. Each module exports its
//! `#[derive(Accounts)]` struct and a `handle_*` function; `lib.rs` wires them
//! into the `#[program]` module.

pub mod admin;
pub mod cancel;
pub mod create_deal;
pub mod take;
mod vault;

pub use admin::*;
pub use cancel::*;
pub use create_deal::*;
pub use take::*;
