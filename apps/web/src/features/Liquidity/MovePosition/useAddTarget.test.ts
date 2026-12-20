import { describe, expect, it } from 'vitest'
import { moveTarget, remainingAmount } from '~/features/Liquidity/MovePosition/useAddTarget'

const ONE_ETH = 10n ** 18n

describe('remainingAmount', () => {
  it('is the whole amount for an empty target', () => {
    expect(remainingAmount({ amount: ONE_ETH, held: 0n })).toBe(ONE_ETH)
  })

  it('is only what a partly filled target still lacks', () => {
    expect(remainingAmount({ amount: ONE_ETH, held: ONE_ETH / 4n })).toBe((ONE_ETH * 3n) / 4n)
  })

  it('is nothing once the target holds the amount, rounding dust included', () => {
    expect(remainingAmount({ amount: ONE_ETH, held: ONE_ETH - 182n })).toBe(0n)
    expect(remainingAmount({ amount: ONE_ETH, held: 2n * ONE_ETH })).toBe(0n)
  })
})

describe('moveTarget', () => {
  it('increases the existing position, or mints without one', () => {
    expect(moveTarget('42')).toEqual({ kind: 'increase', tokenId: 42n })
    expect(moveTarget(undefined)).toEqual({ kind: 'mint' })
  })
})
