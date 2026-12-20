import { describe, expect, it } from 'vitest'
import { windowFeesApr } from '~/features/Liquidity/PoolSwaps/SwapsFeesLine'

describe('windowFeesApr', () => {
  it('annualizes 15 minutes of fees against the position value', () => {
    // $1 every 15 minutes is $35,040 a year: 35.04% on $100,000.
    expect(windowFeesApr({ positionFeesUsd: 1, positionValueUsd: 100_000 })).toBeCloseTo(0.3504, 6)
  })

  it('is zero when the window earned nothing (out of range)', () => {
    expect(windowFeesApr({ positionFeesUsd: 0, positionValueUsd: 50_000 })).toBe(0)
  })

  it('is unknown without fees or a value', () => {
    expect(windowFeesApr({ positionFeesUsd: undefined, positionValueUsd: 100 })).toBeUndefined()
    expect(windowFeesApr({ positionFeesUsd: 1, positionValueUsd: 0 })).toBeUndefined()
  })
})
