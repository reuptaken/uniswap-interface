import { describe, expect, it } from 'vitest'
import type { PositionEvent } from '~/features/Liquidity/hooks/usePositionMintData'
import { historicalFlowsUsd } from '~/features/Liquidity/utils/historicalFlowsUsd'

// ETH (18 decimals) / USDC (6): token1 per token0 = (sqrtPriceX96 / 2^96)^2 × 10^(18 - 6) = 1.0001^tick × 10^12.
const sqrtPriceFor = (usdPerEth: number): bigint => BigInt(Math.round(Math.sqrt(usdPerEth * 1e-12) * 2 ** 96))
const tickFor = (usdPerEth: number): number => Math.round(Math.log(usdPerEth * 1e-12) / Math.log(1.0001))
const ETH = 10n ** 18n
const USDC = 10n ** 6n

// A 1,600–1,700 range.
const RANGE = { tickLower: tickFor(1600), tickUpper: tickFor(1700) }
const LOWER = 1.0001 ** RANGE.tickLower * 1e12
const UPPER = 1.0001 ** RANGE.tickUpper * 1e12
const BASE = { decimals0: 18, decimals1: 6, stableIndex: 1 as const, ...RANGE }

function event(overrides: Partial<PositionEvent>): PositionEvent {
  return { type: 'mint', timestamp: 0, txHash: '0x', amount0: 0n, amount1: 0n, ...overrides }
}

describe('historicalFlowsUsd', () => {
  it('values principal at the lower bound below the range and at the upper bound above it', () => {
    const result = historicalFlowsUsd({
      ...BASE,
      events: [
        event({ deposited: [2n * ETH, 0n], sqrtPriceX96: sqrtPriceFor(1500) }),
        event({ type: 'decrease', withdrawn: [0n, 3000n * USDC], sqrtPriceX96: sqrtPriceFor(1900) }),
      ],
    })
    expect(result?.depositedUsd).toBeCloseTo(2 * LOWER, 2)
    // All USDC above the range: its value doesn't depend on the bound.
    expect(result?.collectedUsd).toBeCloseTo(3000, 2)
    expect(UPPER).toBeGreaterThan(LOWER)
  })

  it('values principal at the market price in range', () => {
    const result = historicalFlowsUsd({
      ...BASE,
      events: [event({ deposited: [1n * ETH, 1000n * USDC], sqrtPriceX96: sqrtPriceFor(1650) })],
    })
    expect(result?.depositedUsd).toBeCloseTo(1650 + 1000, 1)
  })

  it('values fees at the market price, even out of range', () => {
    const result = historicalFlowsUsd({
      ...BASE,
      events: [
        event({ deposited: [1n * ETH, 0n], sqrtPriceX96: sqrtPriceFor(1650) }),
        event({ type: 'collect', fees: [ETH / 10n, 50n * USDC], sqrtPriceX96: sqrtPriceFor(1500) }),
      ],
    })
    expect(result?.feesUsd).toBeCloseTo(0.1 * 1500 + 50, 2)
    expect(result?.collectedUsd).toBeCloseTo(0.1 * 1500 + 50, 2)
  })

  it('makes moving a position below the range neutral, whatever the price did in between', () => {
    const moved = (withdrawAt: number, addAt: number) => {
      const out = historicalFlowsUsd({
        ...BASE,
        events: [event({ type: 'decrease', withdrawn: [5n * ETH, 0n], sqrtPriceX96: sqrtPriceFor(withdrawAt) })],
      })
      const into = historicalFlowsUsd({
        ...BASE,
        events: [event({ deposited: [5n * ETH, 0n], sqrtPriceX96: sqrtPriceFor(addAt) })],
      })
      return (out?.collectedUsd ?? 0) - (into?.depositedUsd ?? 0)
    }
    expect(moved(1500, 1500)).toBeCloseTo(0, 6)
    expect(moved(1500, 1580)).toBeCloseTo(0, 6)
  })

  it('handles the stablecoin as token0', () => {
    // USDC (6) / ETH (18): token1 per token0 is ETH per USDC, so the range's ticks run the other way.
    const sqrt = BigInt(Math.round(Math.sqrt((1 / 2000) * 1e12) * 2 ** 96))
    const result = historicalFlowsUsd({
      events: [event({ deposited: [1000n * USDC, 1n * ETH], sqrtPriceX96: sqrt })],
      decimals0: 6,
      decimals1: 18,
      stableIndex: 0,
      // Wide around 2,000 USDC per ETH, i.e. in range.
      tickLower: Math.round(Math.log((1 / 3000) * 1e12) / Math.log(1.0001)),
      tickUpper: Math.round(Math.log((1 / 1000) * 1e12) / Math.log(1.0001)),
    })
    expect(result?.depositedUsd).toBeCloseTo(3000, 1)
  })

  it('is undefined without a stablecoin, a range or an event price', () => {
    const priced = event({ deposited: [ETH, 0n], sqrtPriceX96: sqrtPriceFor(1650) })
    expect(historicalFlowsUsd({ ...BASE, stableIndex: undefined, events: [priced] })).toBeUndefined()
    expect(historicalFlowsUsd({ ...BASE, tickLower: undefined, events: [priced] })).toBeUndefined()
    expect(
      historicalFlowsUsd({ ...BASE, events: [priced, event({ type: 'collect', fees: [ETH, 0n] })] }),
    ).toBeUndefined()
  })
})
