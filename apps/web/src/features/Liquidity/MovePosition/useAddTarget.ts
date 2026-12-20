import type { Hex } from '@universe/chains'
import { useReadContract } from 'wagmi'
import {
  type MoveSide,
  type MoveTarget,
  principalFromLiquidity,
} from '~/features/Liquidity/MovePosition/buildMoveTransaction'

const LIQUIDITY_REFRESH_MS = 10_000

const V3_POSITIONS_ABI = [
  {
    type: 'function',
    name: 'positions',
    stateMutability: 'view',
    inputs: [{ name: 'tokenId', type: 'uint256' }],
    outputs: [
      { name: 'nonce', type: 'uint96' },
      { name: 'operator', type: 'address' },
      { name: 'token0', type: 'address' },
      { name: 'token1', type: 'address' },
      { name: 'fee', type: 'uint24' },
      { name: 'tickLower', type: 'int24' },
      { name: 'tickUpper', type: 'int24' },
      { name: 'liquidity', type: 'uint128' },
      { name: 'feeGrowthInside0LastX128', type: 'uint256' },
      { name: 'feeGrowthInside1LastX128', type: 'uint256' },
      { name: 'tokensOwed0', type: 'uint128' },
      { name: 'tokensOwed1', type: 'uint128' },
    ],
  },
] as const

const V4_LIQUIDITY_ABI = [
  {
    type: 'function',
    name: 'getPositionLiquidity',
    stateMutability: 'view',
    inputs: [{ name: 'tokenId', type: 'uint256' }],
    outputs: [{ name: 'liquidity', type: 'uint128' }],
  },
] as const

// Below this share of the moved amount, what's missing is rounding (a full add puts in a few wei less), not a gap.
const DUST_BPS = 1n
const BPS = 10_000n

/** What the target still needs to hold the moved amount: none once it's (all but dust) there. */
export function remainingAmount({ amount, held }: { amount: bigint; held: bigint }): bigint {
  const missing = amount - held
  return missing * BPS <= amount * DUST_BPS ? 0n : missing
}

/** The add's target as the transaction builders take it: into `intoId`, or a new position. */
export const moveTarget = (intoId: string | undefined): MoveTarget =>
  intoId ? { kind: 'increase', tokenId: BigInt(intoId) } : { kind: 'mint' }

export interface AddTarget {
  /** The existing position the add goes into; undefined: a new position. */
  intoId: string | undefined
  /** What the add should put in: all of the moved amount for a new or empty position, else what's still missing. */
  amount: bigint | undefined
  /** The existing position's liquidity, read on-chain (the positions service lags); 0 when minting. */
  heldAmount: bigint | undefined
  /** The existing position already holds the moved amount: nothing left to add to it. */
  filled: boolean
  /** An existing position with liquidity: minting a new one instead is offered. */
  canMintNew: boolean
  refetch: () => Promise<unknown>
}

/**
 * Where the add goes and how much: into the existing position (only what it still lacks of the moved amount, checked
 * on-chain), or, without one or when `mintNew`, a new position with the whole amount.
 */
export function useAddTarget({
  chainId,
  version,
  positionManager,
  existingId,
  amount,
  side,
  range,
  mintNew,
}: {
  chainId: number
  version: 'v3' | 'v4'
  positionManager: Hex | undefined
  existingId: string | undefined
  amount: bigint | undefined
  /** The side of the target range the price is on, where only the moved token is held. */
  side: MoveSide
  range: { tickLower: number; tickUpper: number } | undefined
  mintNew: boolean
}): AddTarget {
  const query = { enabled: Boolean(positionManager && existingId), refetchInterval: LIQUIDITY_REFRESH_MS }
  const args = existingId ? ([BigInt(existingId)] as const) : undefined
  const v3 = useReadContract({
    address: positionManager,
    abi: V3_POSITIONS_ABI,
    functionName: 'positions',
    args,
    chainId,
    query: { ...query, enabled: query.enabled && version === 'v3' },
  })
  const v4 = useReadContract({
    address: positionManager,
    abi: V4_LIQUIDITY_ABI,
    functionName: 'getPositionLiquidity',
    args,
    chainId,
    query: { ...query, enabled: query.enabled && version === 'v4' },
  })
  const liquidity = version === 'v3' ? v3.data?.[7] : v4.data
  const refetch = (): Promise<unknown> => (version === 'v3' ? v3.refetch() : v4.refetch())

  if (!existingId || mintNew) {
    return {
      intoId: undefined,
      amount,
      heldAmount: 0n,
      filled: false,
      canMintNew: Boolean(existingId),
      refetch,
    }
  }
  const heldAmount =
    liquidity !== undefined && range ? principalFromLiquidity({ liquidity, side, ...range }) : undefined
  const remaining =
    amount !== undefined && heldAmount !== undefined ? remainingAmount({ amount, held: heldAmount }) : undefined
  return {
    intoId: existingId,
    amount: remaining,
    heldAmount,
    filled: remaining === 0n,
    canMintNew: liquidity !== undefined && liquidity > 0n,
    refetch,
  }
}
