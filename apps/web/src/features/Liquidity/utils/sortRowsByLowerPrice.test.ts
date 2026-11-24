import { ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { CurrencyAmount, Token } from '@uniswap/sdk-core'
import type { PositionInfo } from 'uniswap/src/features/positions/types'
import { describe, expect, it } from 'vitest'
import { displayedLowerPrice, sortRowsByLowerPrice } from '~/features/Liquidity/utils/sortRowsByLowerPrice'

// Base: WETH is token0, USDC token1, shown as USDC per WETH (token1 per token0, not reversed).
const BASE_WETH = new Token(8453, '0x4200000000000000000000000000000000000006', 18, 'WETH')
const BASE_USDC = new Token(8453, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 6, 'USDC')
// Mainnet: USDC sorts before WETH, so token0 is USDC; still shown as USDC per WETH, i.e. reversed.
const MAINNET_USDC = new Token(1, '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 6, 'USDC')
const MAINNET_WETH = new Token(1, '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', 18, 'WETH')

function row({
  label,
  tickLower,
  tickUpper,
  token0 = BASE_WETH,
  token1 = BASE_USDC,
  version = ProtocolVersion.V3,
}: {
  label: string
  tickLower?: number
  tickUpper?: number
  token0?: Token
  token1?: Token
  version?: ProtocolVersion
}): { position?: PositionInfo; label: string } {
  return {
    label,
    position: {
      version,
      tickLower,
      tickUpper,
      currency0Amount: CurrencyAmount.fromRawAmount(token0, 0),
      currency1Amount: CurrencyAmount.fromRawAmount(token1, 0),
    } as unknown as PositionInfo,
  }
}

describe('displayedLowerPrice', () => {
  it('is the lower bound in USDC per WETH, whichever token is token0', () => {
    // tick -201450 is about 1,768.75 USDC per WETH on Base (WETH token0).
    const base = displayedLowerPrice(row({ label: 'base', tickLower: -201450, tickUpper: -200900 }).position)
    expect(base).toBeGreaterThan(1700)
    expect(base).toBeLessThan(1800)
    // Mainnet's mirror range (USDC token0): the lower USDC-per-WETH bound comes from the upper tick.
    const mainnet = displayedLowerPrice(
      row({ label: 'mainnet', tickLower: 200900, tickUpper: 201450, token0: MAINNET_USDC, token1: MAINNET_WETH })
        .position,
    )
    expect(mainnet).toBeCloseTo(base as number, 6)
  })
})

describe('sortRowsByLowerPrice', () => {
  const low = row({ label: 'low', tickLower: -202000, tickUpper: -201500 })
  const mid = row({ label: 'mid', tickLower: -201450, tickUpper: -200900 })
  const high = row({ label: 'high', tickLower: -200000, tickUpper: -199500 })

  it('sorts ascending and descending by the lower price', () => {
    expect(sortRowsByLowerPrice([mid, high, low], 'asc').map((r) => r.label)).toEqual(['low', 'mid', 'high'])
    expect(sortRowsByLowerPrice([mid, high, low], 'desc').map((r) => r.label)).toEqual(['high', 'mid', 'low'])
  })

  it('keeps rows without a range, like V2 pairs and the totals row, last in their original order', () => {
    const v2 = row({ label: 'v2', version: ProtocolVersion.V2 })
    const totals: { position?: PositionInfo; label: string } = { label: 'totals' }
    expect(sortRowsByLowerPrice([v2, high, totals, low], 'desc').map((r) => r.label)).toEqual([
      'high',
      'low',
      'v2',
      'totals',
    ])
  })
})
