import { v3ClaimableFees, applyLiveFees } from '~/pages/Positions/useLivePositionInfo'
import { buildPositionInfo } from '~/test-utils/pools/liquidityServicePositionFixtures'

// The fixture is a mainnet ETH (18 decimals) / USDT (6 decimals) position.
const backendPosition = {
  ...buildPositionInfo({ liquidity: '1000000000000' }),
  token0PriceUsd: 2000,
  token1PriceUsd: 1,
}

describe('applyLiveFees', () => {
  it('shows the chain’s claimable fees, priced with the backend’s token prices', () => {
    const live = applyLiveFees(backendPosition, [5n * 10n ** 17n, 25_000_000n])

    expect(live.fee0Amount?.toExact()).toBe('0.5')
    expect(live.fee1Amount?.toExact()).toBe('25')
    expect(live.token0UncollectedFeesUsd).toBe(1000)
    expect(live.token1UncollectedFeesUsd).toBe(25)
    expect(live.uncollectedFeesUsd).toBe(1025)
  })

  it('leaves fees unpriced when the backend has no token price', () => {
    const live = applyLiveFees({ ...backendPosition, token0PriceUsd: undefined }, [10n ** 18n, 1_000_000n])

    expect(live.fee0Amount?.toExact()).toBe('1')
    expect(live.token0UncollectedFeesUsd).toBeUndefined()
    expect(live.uncollectedFeesUsd).toBe(backendPosition.uncollectedFeesUsd)
  })
})

describe('v3ClaimableFees', () => {
  const Q128 = 2n ** 128n
  const base = {
    tickLower: -100,
    tickUpper: 100,
    feeGrowthGlobal: [10n * Q128, 20n * Q128] as const,
    lowerOutside: [2n * Q128, 4n * Q128] as const,
    upperOutside: [3n * Q128, 6n * Q128] as const,
    liquidity: 1000n,
    insideLast: [1n * Q128, 2n * Q128] as const,
    tokensOwed: [7n, 9n] as const,
  }

  it('in range: global less both outsides, times liquidity since the checkpoint, plus tokens owed', () => {
    // inside = 10 - 2 - 3 = 5 and 20 - 4 - 6 = 10; growth since checkpoint 4 and 8; × 1000; + owed.
    expect(v3ClaimableFees({ ...base, tickCurrent: 0 })).toEqual([4007n, 8009n])
  })

  it('below the range: the lower edge counts as outside from the other side', () => {
    // below = global - lowerOutside = 8, 16; above = upperOutside = 3, 6; inside = 10-8-3 = -1 ≡ wraps.
    // Inside growth in the wrapped space, minus the checkpoint, is still what the core computes.
    const [fee0, fee1] = v3ClaimableFees({
      ...base,
      tickCurrent: -200,
      insideLast: [2n ** 256n - 1n * Q128, 2n ** 256n - 2n * Q128],
    })
    expect(fee0).toBe(7n)
    expect(fee1).toBe(9n)
  })

  it('above the range: the upper edge counts as outside from the other side', () => {
    // above = global - upperOutside = 7, 14; inside = 10-2-7 = 1, 20-4-14 = 2: no growth since the checkpoint.
    expect(v3ClaimableFees({ ...base, tickCurrent: 200 })).toEqual([7n, 9n])
  })
})
