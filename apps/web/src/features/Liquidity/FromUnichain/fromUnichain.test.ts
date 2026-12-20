import { PositionStatus, ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { CurrencyAmount } from '@uniswap/sdk-core'
import { UniverseChainId } from '@universe/chains'
import { nativeOnChain, USDC_UNICHAIN } from 'uniswap/src/constants/tokens'
import type { PositionInfo } from 'uniswap/src/features/positions/types'
import { decodeFunctionData } from 'viem'
import { describe, expect, it } from 'vitest'
import {
  buildApproveCalldata,
  buildMainnetV3AddCalldata,
} from '~/features/Liquidity/FromUnichain/buildFromUnichainTransactions'
import {
  canMoveEmptiedFromUnichain,
  canMoveFromUnichain,
  fromUnichainPath,
  MAINNET_TARGET,
  mainnetRange,
  mainnetSide,
  movedToken,
  unichainSide,
} from '~/features/Liquidity/FromUnichain/fromUnichain'
import { MAINNET_GAS_RESERVE_WEI, mainnetAddFunding } from '~/features/Liquidity/FromUnichain/useFromUnichainRequests'
import { V3_POSITION_MANAGER_ABI } from '~/features/Liquidity/MovePosition/buildMoveTransaction'
import { UNICHAIN_TARGET } from '~/features/Liquidity/ToUnichain/toUnichain'

const ETH = nativeOnChain(UniverseChainId.Unichain)
const ONE_ETH = 10n ** 18n
const WALLET = '0x0000000000000000000000000000000000000001'

// Unichain v4 ETH/USDC 0.05%: ETH is token0. Below its range it holds only ETH, above it only USDC.
function unichainPosition(overrides: Partial<PositionInfo> & { eth?: string; usdc?: string } = {}): PositionInfo {
  const { eth = ONE_ETH.toString(), usdc = '0', ...rest } = overrides
  return {
    chainId: UniverseChainId.Unichain,
    version: ProtocolVersion.V4,
    status: PositionStatus.OUT_OF_RANGE,
    poolId: UNICHAIN_TARGET.poolId.toUpperCase().replace('0X', '0x'),
    tokenId: '2491472',
    liquidity: '1000',
    tickLower: -202140,
    tickUpper: -201840,
    currency0Amount: CurrencyAmount.fromRawAmount(ETH, eth),
    currency1Amount: CurrencyAmount.fromRawAmount(USDC_UNICHAIN, usdc),
    ...rest,
  } as unknown as PositionInfo
}

describe('movedToken and canMoveFromUnichain', () => {
  it('takes an ETH/USDC 0.05% position out of range on either side, moving the one token it holds', () => {
    expect(movedToken(unichainPosition())).toBe('ETH')
    expect(canMoveFromUnichain(unichainPosition())).toBe(true)
    const usdcOnly = unichainPosition({ eth: '0', usdc: '3000000000' })
    expect(movedToken(usdcOnly)).toBe('USDC')
    expect(canMoveFromUnichain(usdcOnly)).toBe(true)
  })

  it.each([
    ['in range (both tokens)', unichainPosition({ status: PositionStatus.IN_RANGE, usdc: '5000000' })],
    ['empty', unichainPosition({ liquidity: '0' })],
    ['on mainnet', unichainPosition({ chainId: UniverseChainId.Mainnet })],
    ['in another pool', unichainPosition({ poolId: '0x1234' })],
    ['v3', unichainPosition({ version: ProtocolVersion.V3 })],
    ['permissioned', unichainPosition({ isPermissioned: true })],
  ])('refuses one %s', (_, position) => {
    expect(canMoveFromUnichain(position)).toBe(false)
  })
})

describe('sides and ranges', () => {
  it('ETH is token0 on Unichain and token1 on mainnet, so its side flips', () => {
    expect([unichainSide('ETH'), mainnetSide('ETH')]).toEqual(['below', 'above'])
    expect([unichainSide('USDC'), mainnetSide('USDC')]).toEqual(['above', 'below'])
  })

  it('flips the ticks: the same prices in the other token order', () => {
    expect(mainnetRange({ tickLower: -202140, tickUpper: -201840 })).toEqual({ tickLower: 201840, tickUpper: 202140 })
  })

  it('links the page under the Unichain position', () => {
    expect(fromUnichainPath('2491472')).toBe('/positions/v4/unichain/2491472/ethereum')
  })
})

describe('mainnetAddFunding', () => {
  const USDC_AMOUNT = 3_000_000_000n

  it('adds the full amount when the wallet on mainnet has it (ETH: with gas to spare)', () => {
    expect(mainnetAddFunding({ token: 'ETH', amount: ONE_ETH, balance: ONE_ETH + MAINNET_GAS_RESERVE_WEI })).toEqual({
      token: 'ETH',
      amount: ONE_ETH,
    })
    expect(mainnetAddFunding({ token: 'USDC', amount: USDC_AMOUNT, balance: USDC_AMOUNT })).toEqual({
      token: 'USDC',
      amount: USDC_AMOUNT,
    })
  })

  it('adds what the wallet has when that is less (ETH: keeping gas)', () => {
    expect(mainnetAddFunding({ token: 'ETH', amount: ONE_ETH, balance: ONE_ETH })).toEqual({
      token: 'ETH',
      amount: ONE_ETH - MAINNET_GAS_RESERVE_WEI,
    })
    expect(mainnetAddFunding({ token: 'USDC', amount: USDC_AMOUNT, balance: 2_996_000_000n })).toEqual({
      token: 'USDC',
      amount: 2_996_000_000n,
    })
  })

  it('prefers WETH for an ETH move when it covers at least as much as ETH', () => {
    const plenty = 5n * ONE_ETH
    expect(mainnetAddFunding({ token: 'ETH', amount: ONE_ETH, balance: plenty, weth: ONE_ETH })).toEqual({
      token: 'WETH',
      amount: ONE_ETH,
    })
    expect(mainnetAddFunding({ token: 'ETH', amount: ONE_ETH, balance: 0n, weth: ONE_ETH / 2n })).toEqual({
      token: 'WETH',
      amount: ONE_ETH / 2n,
    })
    // ETH covers the full amount, WETH only part of it.
    expect(mainnetAddFunding({ token: 'ETH', amount: ONE_ETH, balance: plenty, weth: ONE_ETH / 2n })).toEqual({
      token: 'ETH',
      amount: ONE_ETH,
    })
    expect(mainnetAddFunding({ token: 'ETH', amount: ONE_ETH, balance: plenty, weth: 0n })).toEqual({
      token: 'ETH',
      amount: ONE_ETH,
    })
  })

  it('adds nothing without funds', () => {
    expect(
      mainnetAddFunding({ token: 'ETH', amount: ONE_ETH, balance: MAINNET_GAS_RESERVE_WEI, weth: 0n }),
    ).toBeUndefined()
    expect(mainnetAddFunding({ token: 'USDC', amount: 1n, balance: 0n })).toBeUndefined()
    expect(mainnetAddFunding({ token: 'USDC', amount: 1n, balance: undefined })).toBeUndefined()
  })
})

describe('buildMainnetV3AddCalldata', () => {
  const range = { tickLower: 201840, tickUpper: 202140 }
  const decodeCalls = (data: `0x${string}`): `0x${string}`[] => {
    const { functionName, args } = decodeFunctionData({ abi: V3_POSITION_MANAGER_ABI, data })
    expect(functionName).toBe('multicall')
    return args[0] as `0x${string}`[]
  }

  it('ETH: mints in the 0.3% pool with WETH (token1) from the call value, then refunds what is left', () => {
    const calls = decodeCalls(
      buildMainnetV3AddCalldata({
        target: { kind: 'mint' },
        ...range,
        token: 'ETH',
        amount: ONE_ETH,
        recipient: WALLET,
        deadline: 1n,
      }),
    )
    expect(calls).toHaveLength(2)
    const mint = decodeFunctionData({ abi: V3_POSITION_MANAGER_ABI, data: calls[0] })
    expect(mint.functionName).toBe('mint')
    expect(mint.args[0]).toMatchObject({
      token0: MAINNET_TARGET.usdc,
      token1: MAINNET_TARGET.weth,
      fee: 3000,
      ...range,
      amount0Desired: 0n,
      amount1Desired: ONE_ETH,
      recipient: WALLET,
    })
    expect(calls[1]).toBe('0x12210e8a') // refundETH()
  })

  it('WETH: mints with WETH (token1) pulled from the wallet, nothing to refund', () => {
    const calls = decodeCalls(
      buildMainnetV3AddCalldata({
        target: { kind: 'mint' },
        ...range,
        token: 'WETH',
        amount: ONE_ETH,
        recipient: WALLET,
        deadline: 1n,
      }),
    )
    expect(calls).toHaveLength(1)
    const mint = decodeFunctionData({ abi: V3_POSITION_MANAGER_ABI, data: calls[0] })
    expect(mint.functionName).toBe('mint')
    expect(mint.args[0]).toMatchObject({ amount0Desired: 0n, amount1Desired: ONE_ETH, ...range })
  })

  it('USDC: increases an existing position with USDC (token0), nothing to refund', () => {
    const calls = decodeCalls(
      buildMainnetV3AddCalldata({
        target: { kind: 'increase', tokenId: 7n },
        tickLower: 205080,
        tickUpper: 206280,
        token: 'USDC',
        amount: 3_000_000_000n,
        recipient: WALLET,
        deadline: 1n,
      }),
    )
    expect(calls).toHaveLength(1)
    const increase = decodeFunctionData({ abi: V3_POSITION_MANAGER_ABI, data: calls[0] })
    expect(increase.functionName).toBe('increaseLiquidity')
    expect(increase.args[0]).toMatchObject({ tokenId: 7n, amount0Desired: 3_000_000_000n, amount1Desired: 0n })
  })

  it('approves exactly the amount', () => {
    expect(buildApproveCalldata({ spender: WALLET, amount: 5n })).toBe(
      '0x095ea7b3' + WALLET.slice(2).padStart(64, '0') + '5'.padStart(64, '0'),
    )
  })
})

describe('canMoveEmptiedFromUnichain', () => {
  it('takes an emptied Unichain ETH/USDC 0.05% position: its bridge and add may still be to do', () => {
    expect(
      canMoveEmptiedFromUnichain(unichainPosition({ liquidity: '0', eth: '0', status: PositionStatus.CLOSED })),
    ).toBe(true)
  })

  it('refuses one holding liquidity, or in another pool', () => {
    expect(canMoveEmptiedFromUnichain(unichainPosition())).toBe(false)
    expect(canMoveEmptiedFromUnichain(unichainPosition({ liquidity: '0', poolId: '0x1234' }))).toBe(false)
  })
})
