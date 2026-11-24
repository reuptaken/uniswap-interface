import { describe, expect, it } from 'vitest'
import { amountsForLiquidity, feesBetween, sqrtRatioAtTick } from '~/features/Liquidity/hooks/v4PositionHistory'

const Q96 = 2n ** 96n
const Q128 = 2n ** 128n

describe('amountsForLiquidity', () => {
  const sqrtLower = sqrtRatioAtTick(-60)
  const sqrtUpper = sqrtRatioAtTick(60)
  const liquidity = 10n ** 18n

  it('is all token0 below the range', () => {
    const { amount0, amount1 } = amountsForLiquidity({
      liquidity,
      sqrtPrice: sqrtRatioAtTick(-120),
      sqrtLower,
      sqrtUpper,
    })
    expect(amount0).toBeGreaterThan(0n)
    expect(amount1).toBe(0n)
  })

  it('is all token1 above the range', () => {
    const { amount0, amount1 } = amountsForLiquidity({
      liquidity,
      sqrtPrice: sqrtRatioAtTick(120),
      sqrtLower,
      sqrtUpper,
    })
    expect(amount0).toBe(0n)
    expect(amount1).toBeGreaterThan(0n)
  })

  it('splits evenly in value at the middle of a symmetric range around price 1', () => {
    const { amount0, amount1 } = amountsForLiquidity({ liquidity, sqrtPrice: Q96, sqrtLower, sqrtUpper })
    // At price 1 the two amounts are worth the same; rounding leaves them within a unit of each other.
    expect(amount0 - amount1 <= 1n && amount1 - amount0 <= 1n).toBe(true)
  })

  it('matches the full-range-at-bound amounts: all of one token equals the range spanned', () => {
    const below = amountsForLiquidity({ liquidity, sqrtPrice: sqrtLower, sqrtLower, sqrtUpper })
    expect(below.amount0).toBe((liquidity * Q96 * (sqrtUpper - sqrtLower)) / sqrtUpper / sqrtLower)
  })
})

describe('feesBetween', () => {
  it('is liquidity times the checkpoint move, in Q128', () => {
    expect(feesBetween({ liquidity: 1000n, from: 5n * Q128, to: 7n * Q128 })).toBe(2000n)
  })

  it('handles the fee-growth counter wrapping past 2^256', () => {
    const from = 2n ** 256n - Q128
    expect(feesBetween({ liquidity: 3n, from, to: 2n * Q128 })).toBe(9n)
  })

  it('is zero when the checkpoint did not move', () => {
    expect(feesBetween({ liquidity: 10n ** 18n, from: 42n, to: 42n })).toBe(0n)
  })
})
