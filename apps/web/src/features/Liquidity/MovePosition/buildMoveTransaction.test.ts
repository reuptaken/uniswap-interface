import { FeeAmount, TICK_SPACINGS, TickMath } from '@uniswap/v3-sdk'
import { Pool as V4Pool } from '@uniswap/v4-sdk'
import { UniverseChainId } from '@universe/chains'
import { ZERO_ADDRESS } from 'uniswap/src/constants/misc'
import { nativeOnChain, USDT } from 'uniswap/src/constants/tokens'
import { decodeAbiParameters, decodeFunctionData, type Hex } from 'viem'
import { describe, expect, it } from 'vitest'
import {
  buildV3MoveCalldata,
  buildV4MoveCalldata,
  principalFromLiquidity,
  singleSidedLiquidity,
  V3_POSITION_MANAGER_ABI,
} from '~/features/Liquidity/MovePosition/buildMoveTransaction'

const WALLET: Hex = '0x00000000000000000000000000000000000000AA'
const TOKEN0: Hex = '0x0000000000000000000000000000000000000001'
const TOKEN1: Hex = '0x0000000000000000000000000000000000000002'
const RANGE = { tickLower: -180, tickUpper: 420 }
const PRINCIPAL = 5n * 10n ** 18n
const COMMON = {
  sourceTokenId: 6586867n,
  sourceLiquidity: 123_456_789n,
  side: 'below' as const,
  principal: PRINCIPAL,
  recipient: WALLET,
  deadline: 1_800_000_000n,
  ...RANGE,
}

describe('singleSidedLiquidity', () => {
  it.each(['below', 'above'] as const)('never uses more than it is given (%s the range)', (side) => {
    const { liquidity, amountUsed } = singleSidedLiquidity({ amount: PRINCIPAL, side, ...RANGE })
    expect(liquidity).toBeGreaterThan(0n)
    expect(amountUsed).toBeLessThanOrEqual(PRINCIPAL)
    // Only rounding is lost.
    expect(PRINCIPAL - amountUsed).toBeLessThan(PRINCIPAL / 1_000_000n)
  })
})

describe('principalFromLiquidity', () => {
  it.each(['below', 'above'] as const)('round-trips with singleSidedLiquidity (%s the range)', (side) => {
    const { liquidity } = singleSidedLiquidity({ amount: PRINCIPAL, side, ...RANGE })
    const principal = principalFromLiquidity({ liquidity, side, ...RANGE })
    // Removing what the principal bought returns the principal, less rounding.
    expect(principal).toBeLessThanOrEqual(PRINCIPAL)
    expect(PRINCIPAL - principal).toBeLessThan(PRINCIPAL / 1_000_000n)
  })

  it('is zero without liquidity', () => {
    expect(principalFromLiquidity({ liquidity: 0n, side: 'above', ...RANGE })).toBe(0n)
  })
})

function decodeV3(data: Hex) {
  const outer = decodeFunctionData({ abi: V3_POSITION_MANAGER_ABI, data })
  expect(outer.functionName).toBe('multicall')
  return (outer.args[0] as readonly Hex[]).map((call) =>
    decodeFunctionData({ abi: V3_POSITION_MANAGER_ABI, data: call }),
  )
}

describe('buildV3MoveCalldata', () => {
  const targetPool = { token0: TOKEN0, token1: TOKEN1, fee: 3000 }

  it('removes everything, collects it to the wallet, then adds the principal to the target position', () => {
    const calls = decodeV3(
      buildV3MoveCalldata({ ...COMMON, target: { kind: 'increase', tokenId: 7000000n }, targetPool }),
    )
    expect(calls.map((call) => call.functionName)).toEqual(['decreaseLiquidity', 'collect', 'increaseLiquidity'])

    const [decrease, collect, increase] = calls.map((call) => (call.args as readonly Record<string, unknown>[])[0])
    expect(decrease).toMatchObject({ tokenId: 6586867n, liquidity: 123_456_789n, amount1Min: 0n })
    // Below the range: all token0, required within rounding, so a price that moved into range reverts.
    expect(decrease.amount0Min).toBeGreaterThan((PRINCIPAL * 9998n) / 10000n)
    expect(collect).toMatchObject({ tokenId: 6586867n, recipient: WALLET })
    expect(increase).toMatchObject({ tokenId: 7000000n, amount0Desired: PRINCIPAL, amount1Desired: 0n, amount1Min: 0n })
  })

  it('mints a new position in the target pool when there is none to add to', () => {
    const calls = decodeV3(buildV3MoveCalldata({ ...COMMON, target: { kind: 'mint' }, targetPool }))
    expect(calls.map((call) => call.functionName)).toEqual(['decreaseLiquidity', 'collect', 'mint'])
    expect((calls[2].args as readonly Record<string, unknown>[])[0]).toMatchObject({
      token0: TOKEN0,
      token1: TOKEN1,
      fee: 3000,
      ...RANGE,
      amount0Desired: PRINCIPAL,
      amount1Desired: 0n,
      recipient: WALLET,
    })
  })
})

const MODIFY_LIQUIDITIES_ABI = [
  {
    type: 'function',
    name: 'modifyLiquidities',
    stateMutability: 'payable',
    inputs: [
      { name: 'unlockData', type: 'bytes' },
      { name: 'deadline', type: 'uint256' },
    ],
    outputs: [],
  },
] as const

function v4Actions(data: Hex): string {
  const { args } = decodeFunctionData({ abi: MODIFY_LIQUIDITIES_ABI, data })
  const [actions] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], args[0])
  return actions
}

describe('buildV4MoveCalldata', () => {
  const ETH = nativeOnChain(UniverseChainId.Mainnet)
  const tickSpacing = TICK_SPACINGS[FeeAmount.MEDIUM]
  const targetPool = new V4Pool(
    ETH,
    USDT,
    FeeAmount.MEDIUM,
    tickSpacing,
    ZERO_ADDRESS,
    TickMath.getSqrtRatioAtTick(-1000),
    1_000_000,
    -1000,
  )
  const v4 = { targetPool, currency0: targetPool.currency0, currency1: targetPool.currency1 }

  it('removes, adds to the target position and takes the rest to the wallet, in one unlock', () => {
    const data = buildV4MoveCalldata({ ...COMMON, ...v4, target: { kind: 'increase', tokenId: 2491472n } })
    // DECREASE_LIQUIDITY (0x01), INCREASE_LIQUIDITY (0x00), TAKE_PAIR (0x11).
    expect(v4Actions(data)).toBe('0x010011')
  })

  it('mints instead when there is no position to add to', () => {
    const data = buildV4MoveCalldata({ ...COMMON, ...v4, target: { kind: 'mint' } })
    // DECREASE_LIQUIDITY (0x01), MINT_POSITION (0x02), TAKE_PAIR (0x11).
    expect(v4Actions(data)).toBe('0x010211')
  })
})
