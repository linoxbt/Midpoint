//! Program errors. The order is part of the public interface: each variant's
//! code (6000 + index) is decoded by the web app. Append new variants only.

use anchor_lang::prelude::*;

#[error_code]
pub enum MidpointError {
    #[msg("The program is paused")]
    Paused,
    #[msg("Amount must be greater than zero and within range")]
    InvalidAmount,
    #[msg("Discount exceeds the maximum")]
    DiscountTooHigh,
    #[msg("Expiry must be in the future and within the maximum deal duration")]
    InvalidExpiry,
    #[msg("The deal has expired")]
    DealExpired,
    #[msg("The deal is not open")]
    DealNotOpen,
    #[msg("This deal is reserved for a different buyer")]
    BuyerNotAllowed,
    #[msg("Signer is not authorized")]
    Unauthorized,
    #[msg("Token mint is not owned by a supported token program")]
    UnsupportedTokenProgram,
    #[msg("Token mint carries an unsupported Token-2022 extension")]
    UnsupportedTokenExtension,
    #[msg("Token mint authority must be revoked")]
    MintAuthorityActive,
    #[msg("Token freeze authority must be revoked")]
    FreezeAuthorityActive,
    #[msg("Token decimals exceed the maximum")]
    UnsupportedDecimals,
    #[msg("USDC mint does not match this cluster")]
    InvalidUsdcMint,
    #[msg("The token being sold cannot be USDC")]
    MintIsUsdc,
    #[msg("Vault balance does not match the escrowed amount")]
    VaultAmountMismatch,
    #[msg("take must be a top-level instruction")]
    NotTopLevel,
    #[msg("The Ed25519 verify instruction must immediately precede take")]
    MissingEd25519Instruction,
    #[msg("The Ed25519 verify instruction is malformed")]
    InvalidEd25519Instruction,
    #[msg("Attestation was not signed by the configured attester")]
    AttesterMismatch,
    #[msg("Signed message does not match the rebuilt attestation")]
    MessageMismatch,
    #[msg("Attestation has expired")]
    AttestationExpired,
    #[msg("Attestation is issued too far in the future")]
    AttestationFromFuture,
    #[msg("Attestation lifetime exceeds the maximum")]
    AttestationTtlTooLong,
    #[msg("Unsupported attestation method, window or pool count")]
    UnsupportedMethod,
    #[msg("Payment does not fit in u64")]
    PaymentOverflow,
    #[msg("Payment rounds to zero")]
    ZeroPayment,
    #[msg("Payment is below the seller's minimum proceeds")]
    MinProceedsNotMet,
    #[msg("Payment exceeds the buyer's maximum")]
    MaxPaymentExceeded,
    // Appended after the spec's list; codes above never move.
    #[msg("Address must not be the default (all-zero) public key")]
    ZeroAddress,
    #[msg("Signer is not the seller this bid allows")]
    SellerNotAllowed,
    #[msg("Attestation was issued too long ago")]
    AttestationTooOld,
    #[msg("Attestation expires before it is issued")]
    AttestationWindowInvalid,
    #[msg("Attestation flags do not match its pool count")]
    InvalidAttestationFlags,
    #[msg("Attested liquidity is below the minimum")]
    LiquidityTooLow,
    #[msg("The vault address holds data or belongs to another program")]
    VaultAccountInvalid,
    #[msg("The bid vault holds less than the payment")]
    VaultUnderfunded,
    #[msg("The buy request is not open")]
    BidNotOpen,
    #[msg("The buy request has expired")]
    BidExpired,
    #[msg("Wrapped SOL (a native mint) cannot be traded")]
    NativeMintUnsupported,
    #[msg("Payout account must be the owner's associated token account")]
    NotAssociatedTokenAccount,
}
