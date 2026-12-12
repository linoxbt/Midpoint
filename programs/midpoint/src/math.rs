//! Settlement math: the USDC payment for a deal at a signed reference price.
//!
//! ```text
//! payment = floor( A * P * 10^d_u * (10000 - D) / (10^(d_t + 18) * 10000) )
//! ```
//!
//! | Symbol | Meaning                                  | Range enforced |
//! |--------|------------------------------------------|----------------|
//! | A      | token amount, base units                 | u64            |
//! | d_t    | token decimals                           | 0..=12         |
//! | P      | USD per whole token x 10^18              | 1..=10^30      |
//! | d_u    | USDC decimals                            | must equal 6   |
//! | D      | discount, basis points                   | 0..=5000       |
//!
//! One floor division, so the buyer never pays a fraction of a base unit more
//! than the formula; the seller's `min_proceeds_usdc` absorbs the rounding.
//! The largest numerator is below 2^199 (2^64 * 2^100 * 2^20 * 2^14), so U256
//! cannot overflow; every step is still checked. No floating point.
//!
//! The TypeScript mirror (`packages/core/src/math.ts`) and the reference
//! generator (`scripts/gen_test_vectors.py`) implement the same formula and
//! check order; all three are tested against `test-vectors/math.json`.

use anchor_lang::prelude::*;

use crate::constants::{
    BPS_DENOMINATOR, MAX_DISCOUNT_BPS, MAX_PRICE_E18, MAX_TOKEN_DECIMALS, USDC_DECIMALS,
};
use crate::errors::MidpointError;

pub use wide::U256;

/// Kept apart from the Anchor prelude: the macro expands to code that names a
/// bare `Result`, which the prelude's `Result<T>` alias would shadow.
mod wide {
    // The expansion trips lints that are not ours to change.
    #![allow(clippy::all)]
    uint::construct_uint! {
        /// 256-bit unsigned integer for intermediates.
        pub struct U256(4);
    }
}

/// USDC base units the buyer pays for `token_amount` base units.
///
/// Checks run in this order and the first failure is returned:
/// decimals, USDC decimals, discount, price, then overflow and zero.
pub fn payment_usdc(
    token_amount: u64,
    token_decimals: u8,
    price_usd_e18: u128,
    usdc_decimals: u8,
    discount_bps: u16,
) -> Result<u64> {
    require!(
        token_decimals <= MAX_TOKEN_DECIMALS,
        MidpointError::UnsupportedDecimals
    );
    require!(
        usdc_decimals == USDC_DECIMALS,
        MidpointError::InvalidUsdcMint
    );
    require!(
        discount_bps <= MAX_DISCOUNT_BPS,
        MidpointError::DiscountTooHigh
    );
    require!(
        price_usd_e18 > 0 && price_usd_e18 <= MAX_PRICE_E18,
        MidpointError::InvalidAmount
    );

    let keep_bps = BPS_DENOMINATOR - u32::from(discount_bps);
    let numerator = U256::from(token_amount)
        .checked_mul(U256::from(price_usd_e18))
        .and_then(|n| n.checked_mul(U256::exp10(usize::from(usdc_decimals))))
        .and_then(|n| n.checked_mul(U256::from(keep_bps)))
        .ok_or(MidpointError::PaymentOverflow)?;
    let denominator = U256::exp10(usize::from(token_decimals) + 18)
        .checked_mul(U256::from(BPS_DENOMINATOR))
        .ok_or(MidpointError::PaymentOverflow)?;

    let quotient = numerator / denominator; // floor
    require!(
        quotient <= U256::from(u64::MAX),
        MidpointError::PaymentOverflow
    );
    let payment = quotient.low_u64();
    require!(payment > 0, MidpointError::ZeroPayment);
    Ok(payment)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worst_case_numerator_fits_in_u256() {
        // u64::MAX * 10^30 * 10^6 * 10^4 is the largest numerator the checks allow.
        let worst = U256::from(u64::MAX) * U256::exp10(30) * U256::exp10(6) * U256::from(10_000u32);
        assert!(worst.bits() < 200, "numerator needs {} bits", worst.bits());
    }

    #[test]
    fn discount_never_increases_the_payment() {
        let mut last = u64::MAX;
        for discount in (0..=MAX_DISCOUNT_BPS).step_by(250) {
            let p =
                payment_usdc(123_456_789_012, 9, 1_234_567_890_123_456_789, 6, discount).unwrap();
            assert!(p <= last);
            last = p;
        }
    }

    #[test]
    fn floor_never_overcharges() {
        // 1 base unit of a 6-decimal token at $0.9999995 is 0.9999995 USDC base units: floor to 0.
        let err = payment_usdc(1, 6, 999_999_500_000_000_000, 6, 0).unwrap_err();
        assert_eq!(err, MidpointError::ZeroPayment.into());
    }
}
