import { isAboutTheSame, rangesOverlap, removedSinceLastDeposit } from '~/features/Liquidity/MovePosition/emptiedAmount'

describe('removedSinceLastDeposit', () => {
  const mint = (a0: bigint, a1: bigint) => ({ deposited: [a0, a1] as const })
  const remove = (a0: bigint, a1: bigint) => ({ withdrawn: [a0, a1] as const })
  const collect = {}

  it('adds up the removals after the last deposit, when they all returned one token', () => {
    expect(removedSinceLastDeposit([mint(5n, 0n), remove(2n, 0n), collect, remove(3n, 0n)])).toEqual({
      index: 0,
      amount: 5n,
    })
    expect(removedSinceLastDeposit([mint(0n, 9n), remove(0n, 9n)])).toEqual({ index: 1, amount: 9n })
  })

  it('ignores removals before the last deposit', () => {
    expect(removedSinceLastDeposit([mint(5n, 0n), remove(5n, 0n), mint(0n, 7n), remove(0n, 7n)])).toEqual({
      index: 1,
      amount: 7n,
    })
  })

  it('has no single-token amount when removals returned both tokens, or nothing was removed', () => {
    expect(removedSinceLastDeposit([mint(5n, 5n), remove(5n, 5n)])).toBeUndefined()
    expect(removedSinceLastDeposit([mint(5n, 0n)])).toBeUndefined()
    expect(removedSinceLastDeposit([])).toBeUndefined()
  })
})

describe('isAboutTheSame', () => {
  it('matches within the tolerance either way, and not beyond it', () => {
    expect(isAboutTheSame({ held: 9_850n, amount: 10_000n })).toBe(true)
    expect(isAboutTheSame({ held: 10_200n, amount: 10_000n })).toBe(true)
    expect(isAboutTheSame({ held: 9_700n, amount: 10_000n })).toBe(false)
    expect(isAboutTheSame({ held: 9_700n, amount: 10_000n, tolerance: 0.05 })).toBe(true)
  })

  it('never matches an empty position or amount', () => {
    expect(isAboutTheSame({ held: 0n, amount: 10_000n })).toBe(false)
    expect(isAboutTheSame({ held: 5n, amount: 0n })).toBe(false)
  })
})

describe('rangesOverlap', () => {
  const target = { tickLower: 200040, tickUpper: 200340 }

  it('matches a range sharing prices with the target', () => {
    expect(rangesOverlap({ tickLower: 200100, tickUpper: 200400 }, target)).toBe(true)
  })

  it('rejects a range elsewhere, even next to the target', () => {
    expect(rangesOverlap({ tickLower: 204540, tickUpper: 204840 }, target)).toBe(false)
    expect(rangesOverlap({ tickLower: 200340, tickUpper: 200640 }, target)).toBe(false)
  })
})
