import type { Currency } from '@uniswap/sdk-core'
import { type Pool as V4Pool, V4PositionManager, V4PositionPlanner } from '@uniswap/v4-sdk'
import { type Hex, viemEncodeFunctionData as encodeFunctionData } from '@universe/chains'
import { singleSidedLiquidity, V3_POSITION_MANAGER_ABI } from '~/features/Liquidity/MovePosition/buildMoveTransaction'
import { type MovedToken, unichainSide } from '~/features/Liquidity/ToUnichain/toUnichain'

/**
 * The transactions of a move to Unichain that this app builds itself (an ETH bridge deposit is the native bridge's, a
 * USDC one comes from the trading API): take the source's liquidity out on mainnet as its one token, and put exactly
 * that into Unichain's ETH/USDC pool (USDC through Permit2, which the v4 position manager pulls tokens with).
 */

const MAX_UINT128 = 2n ** 128n - 1n
const BPS = 10_000n
// How much less than expected may come out before the transaction reverts: rounding only.
const TOLERANCE_BPS = 1n
const withTolerance = (amount: bigint): bigint => (amount * (BPS - TOLERANCE_BPS)) / BPS
// The position manager reads a zero recipient as itself: the WETH stays there to be unwrapped.
const POSITION_MANAGER_ITSELF = '0x0000000000000000000000000000000000000000'

const UNWRAP_WETH9_ABI = [
  {
    type: 'function',
    name: 'unwrapWETH9',
    stateMutability: 'payable',
    inputs: [
      { name: 'amountMinimum', type: 'uint256' },
      { name: 'recipient', type: 'address' },
    ],
    outputs: [],
  },
] as const

const L1_STANDARD_BRIDGE_ABI = [
  {
    type: 'function',
    name: 'depositETH',
    stateMutability: 'payable',
    inputs: [
      { name: '_minGasLimit', type: 'uint32' },
      { name: '_extraData', type: 'bytes' },
    ],
    outputs: [],
  },
] as const

// The gas the deposit's L2 side may use: the OP Stack's usual figure for an ETH deposit, plenty for crediting a wallet.
const BRIDGE_MIN_GAS_LIMIT = 200_000

/** The native bridge's ETH deposit: the call's value arrives at the same address on Unichain, minutes later. */
export function buildBridgeDepositCalldata(): Hex {
  return encodeFunctionData({
    abi: L1_STANDARD_BRIDGE_ABI,
    functionName: 'depositETH',
    args: [BRIDGE_MIN_GAS_LIMIT, '0x'],
  })
}

interface RemoveParams {
  tokenId: bigint
  /** All of it: the source is emptied and left open. */
  liquidity: bigint
  /** Which token comes out: the moved one (for the ETH remove, WETH's index on v3). */
  movedIndex: 0 | 1
  /** What the removal returns of it, without fees (principalFromLiquidity). */
  principal: bigint
  recipient: Hex
  /** Unix seconds. */
  deadline: bigint
}

/** Per token, with `amount` on the moved token's side and zero on the other. */
const onMoved = (movedIndex: 0 | 1, amount: bigint): [bigint, bigint] =>
  movedIndex === 0 ? [amount, 0n] : [0n, amount]

/**
 * V3, one multicall: the fees first, to the wallet as they are (WETH stays WETH), then the liquidity out into the
 * position manager and its WETH unwrapped to the wallet as ETH: exactly the principal, ready for the native bridge.
 */
export function buildV3RemoveToEthCalldata({
  tokenId,
  liquidity,
  movedIndex,
  principal,
  recipient,
  deadline,
}: RemoveParams): Hex {
  const [min0, min1] = onMoved(movedIndex, withTolerance(principal))
  const calls: Hex[] = [
    encodeFunctionData({
      abi: V3_POSITION_MANAGER_ABI,
      functionName: 'collect',
      args: [{ tokenId, recipient, amount0Max: MAX_UINT128, amount1Max: MAX_UINT128 }],
    }),
    encodeFunctionData({
      abi: V3_POSITION_MANAGER_ABI,
      functionName: 'decreaseLiquidity',
      args: [{ tokenId, liquidity, amount0Min: min0, amount1Min: min1, deadline }],
    }),
    encodeFunctionData({
      abi: V3_POSITION_MANAGER_ABI,
      functionName: 'collect',
      args: [{ tokenId, recipient: POSITION_MANAGER_ITSELF, amount0Max: MAX_UINT128, amount1Max: MAX_UINT128 }],
    }),
    encodeFunctionData({
      abi: UNWRAP_WETH9_ABI,
      functionName: 'unwrapWETH9',
      args: [withTolerance(principal), recipient],
    }),
  ]
  return encodeFunctionData({ abi: V3_POSITION_MANAGER_ABI, functionName: 'multicall', args: [calls] })
}

/**
 * V3, one multicall, for a token taken as it is (USDC): the liquidity out, then everything owed, fees included, to the
 * wallet.
 */
export function buildV3RemoveCalldata({
  tokenId,
  liquidity,
  movedIndex,
  principal,
  recipient,
  deadline,
}: RemoveParams): Hex {
  const [min0, min1] = onMoved(movedIndex, withTolerance(principal))
  const calls: Hex[] = [
    encodeFunctionData({
      abi: V3_POSITION_MANAGER_ABI,
      functionName: 'decreaseLiquidity',
      args: [{ tokenId, liquidity, amount0Min: min0, amount1Min: min1, deadline }],
    }),
    encodeFunctionData({
      abi: V3_POSITION_MANAGER_ABI,
      functionName: 'collect',
      args: [{ tokenId, recipient, amount0Max: MAX_UINT128, amount1Max: MAX_UINT128 }],
    }),
  ]
  return encodeFunctionData({ abi: V3_POSITION_MANAGER_ABI, functionName: 'multicall', args: [calls] })
}

/** V4: decrease everything and take both tokens; v4 pays the fees out with it, ETH as ETH. */
export function buildV4RemoveCalldata({
  tokenId,
  liquidity,
  movedIndex,
  principal,
  recipient,
  deadline,
  currency0,
  currency1,
}: RemoveParams & { currency0: Currency; currency1: Currency }): Hex {
  const [min0, min1] = onMoved(movedIndex, withTolerance(principal))
  const planner = new V4PositionPlanner()
  planner.addDecrease(tokenId.toString(), liquidity.toString(), min0.toString(), min1.toString())
  planner.addTakePair(currency0, currency1, recipient)
  return V4PositionManager.encodeModifyLiquidities(planner.finalize(), deadline.toString()) as Hex
}

/**
 * Unichain v4: mint a new position or add to an existing one, with the price on the side of the range where only the
 * moved token goes in: ETH (token0), sent with the call, or USDC (token1), pulled through Permit2. Each currency is
 * closed either way round (adding to a position with fees credits them); ETH not used (rounding) is swept back.
 */
export function buildUnichainAddCalldata({
  target,
  pool,
  tickLower,
  tickUpper,
  token = 'ETH',
  amount,
  recipient,
  deadline,
}: {
  target: { kind: 'increase'; tokenId: bigint } | { kind: 'mint' }
  pool: V4Pool
  tickLower: number
  tickUpper: number
  token?: MovedToken
  /** In the token's smallest unit; for ETH also the call's value. */
  amount: bigint
  recipient: Hex
  deadline: bigint
}): Hex {
  const { liquidity } = singleSidedLiquidity({ amount, side: unichainSide(token), tickLower, tickUpper })
  const [max0, max1] = token === 'ETH' ? [amount.toString(), '0'] : ['0', amount.toString()]
  const planner = new V4PositionPlanner()
  if (target.kind === 'increase') {
    planner.addIncrease(target.tokenId.toString(), liquidity.toString(), max0, max1)
  } else {
    planner.addMint(pool, tickLower, tickUpper, liquidity.toString(), max0, max1, recipient)
  }
  planner.addCloseCurrency(pool.currency0)
  planner.addCloseCurrency(pool.currency1)
  if (token === 'ETH') {
    planner.addSweep(pool.currency0, recipient)
  }
  return V4PositionManager.encodeModifyLiquidities(planner.finalize(), deadline.toString()) as Hex
}

const PERMIT2_APPROVE_ABI = [
  {
    type: 'function',
    name: 'approve',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'token', type: 'address' },
      { name: 'spender', type: 'address' },
      { name: 'amount', type: 'uint160' },
      { name: 'expiration', type: 'uint48' },
    ],
    outputs: [],
  },
] as const

/** Permit2's own allowance: `spender` (the v4 position manager) may pull up to `amount` of `token` until `expiration`. */
export function buildPermit2ApproveCalldata({
  token,
  spender,
  amount,
  expiration,
}: {
  token: Hex
  spender: Hex
  amount: bigint
  /** Unix seconds. */
  expiration: number
}): Hex {
  return encodeFunctionData({
    abi: PERMIT2_APPROVE_ABI,
    functionName: 'approve',
    args: [token, spender, amount, expiration],
  })
}
