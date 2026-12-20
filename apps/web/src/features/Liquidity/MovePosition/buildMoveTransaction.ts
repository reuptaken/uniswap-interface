import type { Currency } from '@uniswap/sdk-core'
import { TickMath } from '@uniswap/v3-sdk'
import { type Pool as V4Pool, V4PositionManager, V4PositionPlanner } from '@uniswap/v4-sdk'
import { type Hex, viemEncodeFunctionData as encodeFunctionData } from '@universe/chains'

/**
 * Builds the single transaction that moves an out-of-range position's liquidity into another pool of the same pair
 * (another fee tier, same range): take everything out of the source, put the principal into the target (an existing
 * position, or a new one), and send the rest (fees, rounding dust) to the wallet.
 *
 * Out of range a position holds one token, so the amounts are exact for as long as the price stays out of range.
 * The minimums are set from them: if the price moves into range before the transaction lands, it reverts instead of
 * moving something else.
 */

const Q96 = 2n ** 96n
const MAX_UINT128 = 2n ** 128n - 1n
// How much less than expected a step may come out with before the transaction reverts: rounding only.
const TOLERANCE_BPS = 1n
const BPS = 10_000n

export type MoveSide = 'below' | 'above'

const sqrtRatioAtTick = (tick: number): bigint => BigInt(TickMath.getSqrtRatioAtTick(tick).toString())

const withTolerance = (amount: bigint): bigint => (amount * (BPS - TOLERANCE_BPS)) / BPS

/**
 * The most liquidity `amount` of the single token buys in [tickLower, tickUpper] when the price is on `side` of it
 * (below: all token0; above: all token1), and how much of the token that liquidity actually takes (≤ amount).
 */
export function singleSidedLiquidity({
  amount,
  side,
  tickLower,
  tickUpper,
}: {
  amount: bigint
  side: MoveSide
  tickLower: number
  tickUpper: number
}): { liquidity: bigint; amountUsed: bigint } {
  const sqrtA = sqrtRatioAtTick(tickLower)
  const sqrtB = sqrtRatioAtTick(tickUpper)
  const span = sqrtB - sqrtA
  if (side === 'below') {
    // As the periphery's LiquidityAmounts.getLiquidityForAmount0, rounding down.
    const liquidity = (amount * ((sqrtA * sqrtB) / Q96)) / span
    // What the pool charges for it, rounded up as the pool does.
    const numerator = liquidity * Q96 * span
    const amountUsed = (numerator + sqrtB * sqrtA - 1n) / (sqrtB * sqrtA)
    return { liquidity, amountUsed }
  }
  const liquidity = (amount * Q96) / span
  const amountUsed = (liquidity * span + Q96 - 1n) / Q96
  return { liquidity, amountUsed }
}

/**
 * What removing all of `liquidity` from a [tickLower, tickUpper] position returns while the price is on `side` of it:
 * one token, exactly, as the pool rounds a removal down (SqrtPriceMath.getAmount0Delta / getAmount1Delta).
 * Fees aren't included.
 */
export function principalFromLiquidity({
  liquidity,
  side,
  tickLower,
  tickUpper,
}: {
  liquidity: bigint
  side: MoveSide
  tickLower: number
  tickUpper: number
}): bigint {
  const sqrtA = sqrtRatioAtTick(tickLower)
  const sqrtB = sqrtRatioAtTick(tickUpper)
  const span = sqrtB - sqrtA
  if (side === 'below') {
    return (liquidity * Q96 * span) / sqrtB / sqrtA
  }
  return (liquidity * span) / Q96
}

/** Where the liquidity goes: one of the user's positions with this exact range, or a new one. */
export type MoveTarget = { kind: 'increase'; tokenId: bigint } | { kind: 'mint' }

interface MoveParams {
  sourceTokenId: bigint
  /** All of the source's liquidity: it's emptied, and left open. */
  sourceLiquidity: bigint
  side: MoveSide
  /** The single token the source holds, as removing its liquidity returns it (from a simulation). */
  principal: bigint
  target: MoveTarget
  /** The target range, in the target pool's tick spacing (see fitRangeToSpacing). */
  tickLower: number
  tickUpper: number
  /** The wallet: owner of the source, the target and anything left over. */
  recipient: Hex
  /** Unix seconds. */
  deadline: bigint
}

/** Per token: [token0, token1], with the moved amount on the side's token and zero on the other. */
const onSide = (side: MoveSide, amount: bigint): [bigint, bigint] => (side === 'below' ? [amount, 0n] : [0n, amount])

const V3_POSITION_MANAGER_ABI = [
  {
    type: 'function',
    name: 'multicall',
    stateMutability: 'payable',
    inputs: [{ name: 'data', type: 'bytes[]' }],
    outputs: [{ name: 'results', type: 'bytes[]' }],
  },
  {
    type: 'function',
    name: 'decreaseLiquidity',
    stateMutability: 'payable',
    inputs: [
      {
        name: 'params',
        type: 'tuple',
        components: [
          { name: 'tokenId', type: 'uint256' },
          { name: 'liquidity', type: 'uint128' },
          { name: 'amount0Min', type: 'uint256' },
          { name: 'amount1Min', type: 'uint256' },
          { name: 'deadline', type: 'uint256' },
        ],
      },
    ],
    outputs: [
      { name: 'amount0', type: 'uint256' },
      { name: 'amount1', type: 'uint256' },
    ],
  },
  {
    type: 'function',
    name: 'collect',
    stateMutability: 'payable',
    inputs: [
      {
        name: 'params',
        type: 'tuple',
        components: [
          { name: 'tokenId', type: 'uint256' },
          { name: 'recipient', type: 'address' },
          { name: 'amount0Max', type: 'uint128' },
          { name: 'amount1Max', type: 'uint128' },
        ],
      },
    ],
    outputs: [
      { name: 'amount0', type: 'uint256' },
      { name: 'amount1', type: 'uint256' },
    ],
  },
  {
    type: 'function',
    name: 'increaseLiquidity',
    stateMutability: 'payable',
    inputs: [
      {
        name: 'params',
        type: 'tuple',
        components: [
          { name: 'tokenId', type: 'uint256' },
          { name: 'amount0Desired', type: 'uint256' },
          { name: 'amount1Desired', type: 'uint256' },
          { name: 'amount0Min', type: 'uint256' },
          { name: 'amount1Min', type: 'uint256' },
          { name: 'deadline', type: 'uint256' },
        ],
      },
    ],
    outputs: [
      { name: 'liquidity', type: 'uint128' },
      { name: 'amount0', type: 'uint256' },
      { name: 'amount1', type: 'uint256' },
    ],
  },
  {
    type: 'function',
    name: 'mint',
    stateMutability: 'payable',
    inputs: [
      {
        name: 'params',
        type: 'tuple',
        components: [
          { name: 'token0', type: 'address' },
          { name: 'token1', type: 'address' },
          { name: 'fee', type: 'uint24' },
          { name: 'tickLower', type: 'int24' },
          { name: 'tickUpper', type: 'int24' },
          { name: 'amount0Desired', type: 'uint256' },
          { name: 'amount1Desired', type: 'uint256' },
          { name: 'amount0Min', type: 'uint256' },
          { name: 'amount1Min', type: 'uint256' },
          { name: 'recipient', type: 'address' },
          { name: 'deadline', type: 'uint256' },
        ],
      },
    ],
    outputs: [
      { name: 'tokenId', type: 'uint256' },
      { name: 'liquidity', type: 'uint128' },
      { name: 'amount0', type: 'uint256' },
      { name: 'amount1', type: 'uint256' },
    ],
  },
] as const

export { V3_POSITION_MANAGER_ABI }

/**
 * V3: one multicall to the position manager. Collect sends the principal and fees to the wallet, and the mint or
 * increase pulls the principal back, so the position manager needs an allowance for the moved token (a separate,
 * one-time approval). The fees stay in the wallet.
 */
export function buildV3MoveCalldata(
  params: MoveParams & { targetPool: { token0: Hex; token1: Hex; fee: number } },
): Hex {
  const { sourceTokenId, sourceLiquidity, side, principal, target, tickLower, tickUpper, recipient, deadline } = params
  const [min0, min1] = onSide(side, withTolerance(principal))
  const { amountUsed } = singleSidedLiquidity({ amount: principal, side, tickLower, tickUpper })
  const [desired0, desired1] = onSide(side, principal)
  const [addMin0, addMin1] = onSide(side, withTolerance(amountUsed))

  const calls: Hex[] = [
    encodeFunctionData({
      abi: V3_POSITION_MANAGER_ABI,
      functionName: 'decreaseLiquidity',
      args: [{ tokenId: sourceTokenId, liquidity: sourceLiquidity, amount0Min: min0, amount1Min: min1, deadline }],
    }),
    encodeFunctionData({
      abi: V3_POSITION_MANAGER_ABI,
      functionName: 'collect',
      args: [{ tokenId: sourceTokenId, recipient, amount0Max: MAX_UINT128, amount1Max: MAX_UINT128 }],
    }),
    target.kind === 'increase'
      ? encodeFunctionData({
          abi: V3_POSITION_MANAGER_ABI,
          functionName: 'increaseLiquidity',
          args: [
            {
              tokenId: target.tokenId,
              amount0Desired: desired0,
              amount1Desired: desired1,
              amount0Min: addMin0,
              amount1Min: addMin1,
              deadline,
            },
          ],
        })
      : encodeFunctionData({
          abi: V3_POSITION_MANAGER_ABI,
          functionName: 'mint',
          args: [
            {
              token0: params.targetPool.token0,
              token1: params.targetPool.token1,
              fee: params.targetPool.fee,
              tickLower,
              tickUpper,
              amount0Desired: desired0,
              amount1Desired: desired1,
              amount0Min: addMin0,
              amount1Min: addMin1,
              recipient,
              deadline,
            },
          ],
        }),
  ]
  return encodeFunctionData({ abi: V3_POSITION_MANAGER_ABI, functionName: 'multicall', args: [calls] })
}

/**
 * V4: one modifyLiquidities call. The removal's credit pays for the deposit inside the same unlock, so nothing is
 * drawn from the wallet (no approvals); the deposit is capped at the principal, and what's left (the source's fees,
 * the target's fees when adding to it, rounding dust) is taken to the wallet.
 */
export function buildV4MoveCalldata(
  params: MoveParams & { targetPool: V4Pool; currency0: Currency; currency1: Currency },
): Hex {
  const { sourceTokenId, sourceLiquidity, side, principal, target, tickLower, tickUpper, recipient, deadline } = params
  const [min0, min1] = onSide(side, withTolerance(principal))
  const { liquidity } = singleSidedLiquidity({ amount: principal, side, tickLower, tickUpper })
  const [max0, max1] = onSide(side, principal)

  const planner = new V4PositionPlanner()
  planner.addDecrease(sourceTokenId.toString(), sourceLiquidity.toString(), min0.toString(), min1.toString())
  if (target.kind === 'increase') {
    planner.addIncrease(target.tokenId.toString(), liquidity.toString(), max0.toString(), max1.toString())
  } else {
    planner.addMint(
      params.targetPool,
      tickLower,
      tickUpper,
      liquidity.toString(),
      max0.toString(),
      max1.toString(),
      recipient,
    )
  }
  planner.addTakePair(params.currency0, params.currency1, recipient)
  return V4PositionManager.encodeModifyLiquidities(planner.finalize(), deadline.toString()) as Hex
}
