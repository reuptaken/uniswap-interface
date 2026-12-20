import { describe, expect, it } from 'vitest'
import { boundMoveRange } from '~/features/Liquidity/MovePosition/MoveRangeInput'

describe('boundMoveRange', () => {
  // #1416402 into the 0.3% pool: spacing 60, all WETH, so the 0.3% price must stay above the range.
  const bounds = { tickSpacing: 60, side: 'above' } as const

  it('leaves a range the price is already above', () => {
    const range = { tickLower: 203940, tickUpper: 204240 }
    expect(boundMoveRange(range, { ...bounds, targetTick: 204253 })).toEqual(range)
  })

  it('pulls the upper edge down to the price, never past it', () => {
    expect(boundMoveRange({ tickLower: 203940, tickUpper: 204300 }, { ...bounds, targetTick: 204253 })).toEqual({
      tickLower: 203940,
      tickUpper: 204240,
    })
  })

  it('keeps the edges in order when the lower one is pushed past the upper', () => {
    expect(boundMoveRange({ tickLower: 204300, tickUpper: 204240 }, { ...bounds, targetTick: 204253 })).toEqual({
      tickLower: 204180,
      tickUpper: 204240,
    })
  })

  it('below the range: the lower edge stays over the price', () => {
    expect(
      boundMoveRange({ tickLower: 120, tickUpper: 600 }, { tickSpacing: 60, side: 'below', targetTick: 130 }),
    ).toEqual({ tickLower: 180, tickUpper: 600 })
  })
})
