import { PositionStatus, ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { CurrencyAmount } from '@uniswap/sdk-core'
import { UniverseChainId } from '@universe/chains'
import { DAI, nativeOnChain, USDC_MAINNET, WRAPPED_NATIVE_CURRENCY } from 'uniswap/src/constants/tokens'
import type { PositionInfo } from 'uniswap/src/features/positions/types'
import { describe, expect, it } from 'vitest'
import {
  canMoveEmptiedToUnichain,
  canMoveToUnichain,
  ethTokenIndex,
  movedTokenIndex,
  movedTokenToUnichain,
  sourceSide,
  superbridgeUrl,
  toUnichainPath,
  unichainRange,
  unichainSide,
} from '~/features/Liquidity/ToUnichain/toUnichain'

const WETH = WRAPPED_NATIVE_CURRENCY[UniverseChainId.Mainnet]!
const ETH = nativeOnChain(UniverseChainId.Mainnet)

// Mainnet v3 USDC/WETH: USDC is token0, WETH token1. Below the range (in ETH price) it holds only WETH.
function v3Position(overrides: Partial<PositionInfo> & { usdc?: string; weth?: string } = {}): PositionInfo {
  const { usdc = '0', weth = '1000000000000000000', ...rest } = overrides
  return {
    chainId: UniverseChainId.Mainnet,
    version: ProtocolVersion.V3,
    status: PositionStatus.OUT_OF_RANGE,
    tokenId: '1416402',
    liquidity: '1000',
    tickLower: 203940,
    tickUpper: 204240,
    currency0Amount: CurrencyAmount.fromRawAmount(USDC_MAINNET, usdc),
    currency1Amount: CurrencyAmount.fromRawAmount(WETH, weth),
    ...rest,
  } as unknown as PositionInfo
}

describe('canMoveToUnichain', () => {
  it('takes a mainnet ETH/USDC position out of range holding only ETH, or only USDC', () => {
    expect(canMoveToUnichain(v3Position())).toBe(true)
    expect(canMoveToUnichain(v3Position({ usdc: '5000000', weth: '0' }))).toBe(true)
  })

  it.each([
    ['in range', v3Position({ status: PositionStatus.IN_RANGE, usdc: '5000000' })],
    ['empty', v3Position({ liquidity: '0' })],
    ['on another chain', v3Position({ chainId: UniverseChainId.Base })],
    ['another pair', v3Position({ currency0Amount: CurrencyAmount.fromRawAmount(DAI, '0') } as Partial<PositionInfo>)],
  ])('refuses one %s', (_, position) => {
    expect(canMoveToUnichain(position)).toBe(false)
  })

  it('takes v4 only with native ETH: a WETH pool would pay out WETH, not what the native bridge takes', () => {
    const native = {
      version: ProtocolVersion.V4,
      currency0Amount: CurrencyAmount.fromRawAmount(ETH, '1000000000000000000'),
      currency1Amount: CurrencyAmount.fromRawAmount(USDC_MAINNET, '0'),
    } as Partial<PositionInfo>
    expect(canMoveToUnichain(v3Position(native))).toBe(true)
    expect(canMoveToUnichain(v3Position({ version: ProtocolVersion.V4 }))).toBe(false)
    // USDC comes out as USDC whatever the pool's ETH side is.
    expect(canMoveToUnichain(v3Position({ version: ProtocolVersion.V4, usdc: '5000000', weth: '0' }))).toBe(true)
  })
})

describe('movedTokenToUnichain', () => {
  it('names the one token held, and which side of the source it is on', () => {
    const usdcOnly = v3Position({ usdc: '5000000', weth: '0' })
    expect(movedTokenToUnichain(v3Position())).toBe('ETH')
    expect(movedTokenToUnichain(usdcOnly)).toBe('USDC')
    expect(movedTokenToUnichain(v3Position({ usdc: '1', weth: '1' }))).toBeUndefined()
    // v3 USDC/WETH: WETH is token1, USDC token0.
    expect(movedTokenIndex({ token: 'ETH', ethIndex: 1 })).toBe(1)
    expect(movedTokenIndex({ token: 'USDC', ethIndex: 1 })).toBe(0)
    expect(sourceSide(0)).toBe('below')
    expect(sourceSide(1)).toBe('above')
  })

  it("puts the price below Unichain's range for ETH (token0), above it for USDC (token1)", () => {
    expect(unichainSide('ETH')).toBe('below')
    expect(unichainSide('USDC')).toBe('above')
  })
})

describe('ethTokenIndex', () => {
  it('finds ETH on either side', () => {
    expect(ethTokenIndex(v3Position())).toBe(1)
    const ethFirst = v3Position({
      currency0Amount: CurrencyAmount.fromRawAmount(ETH, '1'),
      currency1Amount: CurrencyAmount.fromRawAmount(USDC_MAINNET, '0'),
    } as Partial<PositionInfo>)
    expect(ethTokenIndex(ethFirst)).toBe(0)
  })
})

describe('unichainRange', () => {
  it("flips v3 USDC/WETH ticks to Unichain's ETH/USDC: the same prices", () => {
    // Unichain #2491472 (-202140..-201840) is the same range as mainnet USDC/WETH 201840..202140.
    expect(unichainRange({ tickLower: 201840, tickUpper: 202140, ethIndex: 1 })).toEqual({
      tickLower: -202140,
      tickUpper: -201840,
    })
  })

  it('keeps them when ETH is token0 on both chains', () => {
    expect(unichainRange({ tickLower: -202140, tickUpper: -201840, ethIndex: 0 })).toEqual({
      tickLower: -202140,
      tickUpper: -201840,
    })
  })
})

describe('links', () => {
  it("opens the move's page next to the position's", () => {
    expect(toUnichainPath({ version: ProtocolVersion.V3, tokenId: '1416402' })).toBe(
      '/positions/v3/ethereum/1416402/unichain',
    )
  })

  it('points Superbridge at Ethereum → Unichain ETH, with the amount in ETH', () => {
    const url = new URL(superbridgeUrl('1.234567890123456789'))
    expect(url.origin).toBe('https://superbridge.app')
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      fromChainId: '1',
      toChainId: '130',
      amount: '1.234567890123456789',
    })
  })
})

describe('canMoveEmptiedToUnichain', () => {
  it('takes an emptied mainnet ETH/USDC position, whatever its status: its bridge and add may still be to do', () => {
    expect(canMoveEmptiedToUnichain(v3Position({ liquidity: '0', status: PositionStatus.CLOSED, weth: '0' }))).toBe(
      true,
    )
  })

  it.each([
    ['holding liquidity', v3Position()],
    ['on another chain', v3Position({ liquidity: '0', chainId: UniverseChainId.Base })],
    [
      'of another pair',
      v3Position({ liquidity: '0', currency0Amount: CurrencyAmount.fromRawAmount(DAI, '0') } as Partial<PositionInfo>),
    ],
  ])('refuses one %s', (_, position) => {
    expect(canMoveEmptiedToUnichain(position)).toBe(false)
  })
})
