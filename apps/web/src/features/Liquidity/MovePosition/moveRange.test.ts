import { describe, expect, it } from 'vitest'
import {
  checkMoveRange,
  fitRangeToSpacing,
  isReadableInverted,
  type PriceView,
  rangeSide,
  tickToViewPrice,
  viewPriceToTick,
} from '~/features/Liquidity/MovePosition/moveRange'

describe('rangeSide', () => {
  it('is below under the lower tick, above from the upper tick on, in range between', () => {
    expect(rangeSide({ currentTick: 99, tickLower: 100, tickUpper: 200 })).toBe('below')
    expect(rangeSide({ currentTick: 100, tickLower: 100, tickUpper: 200 })).toBe('inRange')
    expect(rangeSide({ currentTick: 199, tickLower: 100, tickUpper: 200 })).toBe('inRange')
    expect(rangeSide({ currentTick: 200, tickLower: 100, tickUpper: 200 })).toBe('above')
  })
})

describe('fitRangeToSpacing', () => {
  it('keeps a range that already fits the spacing and is still out of range', () => {
    expect(
      fitRangeToSpacing({ tickLower: -600, tickUpper: 600, tickSpacing: 60, currentTick: -1000, side: 'below' }),
    ).toEqual({ tickLower: -600, tickUpper: 600, changed: false })
  })

  it('moves each edge to the nearest multiple of the spacing (0.05% → 0.3%)', () => {
    // 10-spaced edges, 60-spaced target: -190 → -180, 410 → 420.
    expect(
      fitRangeToSpacing({ tickLower: -190, tickUpper: 410, tickSpacing: 60, currentTick: -5000, side: 'below' }),
    ).toEqual({ tickLower: -180, tickUpper: 420, changed: true, reason: 'spacing' })
  })

  it('stays out of range below, even when the nearest range would be in range', () => {
    const fitted = fitRangeToSpacing({
      tickLower: -190,
      tickUpper: 410,
      tickSpacing: 60,
      currentTick: -175,
      side: 'below',
    })
    // -180 would put -175 in range; the nearest lower edge above the price is -120.
    expect(fitted).toEqual({ tickLower: -120, tickUpper: 420, changed: true, reason: 'spacing' })
  })

  it('stays out of range above, moving the upper edge down past the price', () => {
    const fitted = fitRangeToSpacing({
      tickLower: -190,
      tickUpper: 410,
      tickSpacing: 60,
      currentTick: 415,
      side: 'above',
    })
    // 420 would put 415 in range: the upper edge goes down to 360, at or under the price.
    expect(fitted).toEqual({ tickLower: -180, tickUpper: 360, changed: true, reason: 'spacing' })
  })

  it("narrows a fitting range the target pool's price is inside, saying so", () => {
    const fitted = fitRangeToSpacing({ tickLower: 0, tickUpper: 600, tickSpacing: 60, currentTick: 30, side: 'below' })
    expect(fitted).toEqual({ tickLower: 60, tickUpper: 600, changed: true, reason: 'targetPrice' })
  })

  it('keeps #1416402 (0.05% → 0.3%, USDC/WETH) once the 0.3% price is above it again', () => {
    const range = { tickLower: 203940, tickUpper: 204240, tickSpacing: 60, side: 'above' } as const
    expect(fitRangeToSpacing({ ...range, currentTick: 204253 })).toEqual({
      tickLower: 203940,
      tickUpper: 204240,
      changed: false,
    })
    // While the 0.3% price still lags inside it, the upper edge comes down one spacing.
    expect(fitRangeToSpacing({ ...range, currentTick: 204200 })).toEqual({
      tickLower: 203940,
      tickUpper: 204180,
      changed: true,
      reason: 'targetPrice',
    })
  })
})

describe('checkMoveRange', () => {
  // #1416402's range in the 0.3% pool (spacing 60), the price above it: all WETH.
  const range = { tickLower: 203940, tickUpper: 204240, tickSpacing: 60, side: 'above' } as const

  it('accepts a range the target price stays above', () => {
    expect(checkMoveRange({ ...range, currentTick: 204253 })).toBeUndefined()
  })

  it('rejects one the target price is inside', () => {
    expect(checkMoveRange({ ...range, currentTick: 204200 })).toBe('inRange')
  })

  it('rejects edges off the spacing, and edges out of order', () => {
    expect(checkMoveRange({ ...range, tickUpper: 204250, currentTick: 204300 })).toBe('spacing')
    expect(checkMoveRange({ ...range, tickLower: 204240, currentTick: 204300 })).toBe('order')
  })
})

describe('price view', () => {
  // USDC (6) / WETH (18): token1 per token0 is ~0.0007 WETH per USDC, so it reads inverted, ~1,390 USDC per WETH.
  const view: PriceView = { inverted: true, decimals0: 6, decimals1: 18 }

  it('inverts where token1 per token0 is under 1', () => {
    expect(isReadableInverted({ tick: 204240, decimals0: 6, decimals1: 18 })).toBe(true)
    expect(tickToViewPrice(204240, view)).toBeCloseTo(1350.25, 1)
    expect(tickToViewPrice(203940, view)).toBeCloseTo(1391.37, 1)
  })

  it('maps a typed price back to the nearest usable tick', () => {
    expect(viewPriceToTick(1350.25, { ...view, tickSpacing: 60 })).toBe(204240)
    expect(viewPriceToTick(1351, { ...view, tickSpacing: 60 })).toBe(204240)
    expect(viewPriceToTick(0, { ...view, tickSpacing: 60 })).toBeUndefined()
  })
})
