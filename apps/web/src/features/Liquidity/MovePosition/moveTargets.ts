/** A pool the liquidity could move to: same pair, same chain and protocol version, another fee tier. */
export interface MoveTargetPool {
  poolId: string
  /** In millionths (500 = 0.05%). */
  fee: number
  tickSpacing: number
  /** Active liquidity: how the candidates are ranked. */
  liquidity: bigint
}

// Pool ids (a v3 pool's address, a v4 pool's 32-byte id) compared regardless of hex letter case.
const samePoolId = (a: string, b: string): boolean => a.localeCompare(b, 'en', { sensitivity: 'accent' }) === 0

/** How many pools are offered; the most liquid is preselected. */
export const MAX_TARGET_POOLS = 2

/**
 * The pools offered as targets: every pool but the source, most liquid first, at most two. The first is the default.
 * Pools with no liquidity are left out: there's nothing to earn there, and no reliable price.
 */
export function pickTargetPools<T extends MoveTargetPool>({
  pools,
  sourcePoolId,
}: {
  pools: readonly T[]
  sourcePoolId: string
}): T[] {
  return pools
    .filter((pool) => !samePoolId(pool.poolId, sourcePoolId) && pool.liquidity > 0n)
    .sort((a, b) => (a.liquidity === b.liquidity ? 0 : a.liquidity > b.liquidity ? -1 : 1))
    .slice(0, MAX_TARGET_POOLS)
}

/** One of the user's positions, enough to tell whether it can take the moved liquidity. */
export interface MoveTargetPositionCandidate {
  tokenId: string
  poolId: string
  tickLower: number
  tickUpper: number
}

/**
 * The user's positions in the target pool with exactly this range, newest (highest id) first. The first is the
 * default target; empty means a new position is minted.
 */
export function pickTargetPositions<T extends MoveTargetPositionCandidate>({
  positions,
  poolId,
  tickLower,
  tickUpper,
}: {
  positions: readonly T[]
  poolId: string
  tickLower: number
  tickUpper: number
}): T[] {
  return positions
    .filter(
      (position) =>
        samePoolId(position.poolId, poolId) && position.tickLower === tickLower && position.tickUpper === tickUpper,
    )
    .sort((a, b) => {
      const [idA, idB] = [BigInt(a.tokenId), BigInt(b.tokenId)]
      return idA === idB ? 0 : idA > idB ? -1 : 1
    })
}
