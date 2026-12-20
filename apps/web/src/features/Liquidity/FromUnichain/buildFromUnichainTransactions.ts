import { type Hex, viemEncodeFunctionData as encodeFunctionData } from '@universe/chains'
import { type AddToken, MAINNET_TARGET, mainnetSide } from '~/features/Liquidity/FromUnichain/fromUnichain'
import {
  type MoveTarget,
  singleSidedLiquidity,
  V3_POSITION_MANAGER_ABI,
} from '~/features/Liquidity/MovePosition/buildMoveTransaction'

/**
 * The mainnet transactions of a move from Unichain that this app builds itself (the remove reuses the v4 builder, and
 * the bridge comes from the trading API): approving USDC for the position manager, and the add into the v3 pool.
 */

const BPS = 10_000n
const TOLERANCE_BPS = 1n
const withTolerance = (amount: bigint): bigint => (amount * (BPS - TOLERANCE_BPS)) / BPS

const REFUND_ETH_ABI = [
  { type: 'function', name: 'refundETH', stateMutability: 'payable', inputs: [], outputs: [] },
] as const

const ERC20_APPROVE_ABI = [
  {
    type: 'function',
    name: 'approve',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'spender', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
] as const

/** An ERC-20 approval of exactly `amount` for `spender`. */
export function buildApproveCalldata({ spender, amount }: { spender: Hex; amount: bigint }): Hex {
  return encodeFunctionData({ abi: ERC20_APPROVE_ABI, functionName: 'approve', args: [spender, amount] })
}

/**
 * Mainnet v3 USDC/WETH 0.3%: mint a new position or add to an existing one, with the price on the side of the range
 * where only `token` goes in. ETH is sent as the call's value (the position manager wraps it, and refunds what's left);
 * WETH and USDC are pulled, so the position manager needs an allowance for them.
 */
export function buildMainnetV3AddCalldata({
  target,
  tickLower,
  tickUpper,
  token,
  amount,
  recipient,
  deadline,
}: {
  target: MoveTarget
  tickLower: number
  tickUpper: number
  token: AddToken
  amount: bigint
  recipient: Hex
  /** Unix seconds. */
  deadline: bigint
}): Hex {
  const side = mainnetSide(token)
  const { amountUsed } = singleSidedLiquidity({ amount, side, tickLower, tickUpper })
  // USDC is token0, WETH token1.
  const [desired0, desired1] = token === 'USDC' ? [amount, 0n] : [0n, amount]
  const [min0, min1] = token === 'USDC' ? [withTolerance(amountUsed), 0n] : [0n, withTolerance(amountUsed)]
  const add =
    target.kind === 'increase'
      ? encodeFunctionData({
          abi: V3_POSITION_MANAGER_ABI,
          functionName: 'increaseLiquidity',
          args: [
            {
              tokenId: target.tokenId,
              amount0Desired: desired0,
              amount1Desired: desired1,
              amount0Min: min0,
              amount1Min: min1,
              deadline,
            },
          ],
        })
      : encodeFunctionData({
          abi: V3_POSITION_MANAGER_ABI,
          functionName: 'mint',
          args: [
            {
              token0: MAINNET_TARGET.usdc,
              token1: MAINNET_TARGET.weth,
              fee: MAINNET_TARGET.fee,
              tickLower,
              tickUpper,
              amount0Desired: desired0,
              amount1Desired: desired1,
              amount0Min: min0,
              amount1Min: min1,
              recipient,
              deadline,
            },
          ],
        })
  const calls = token === 'ETH' ? [add, encodeFunctionData({ abi: REFUND_ETH_ABI, functionName: 'refundETH' })] : [add]
  return encodeFunctionData({ abi: V3_POSITION_MANAGER_ABI, functionName: 'multicall', args: [calls] })
}
