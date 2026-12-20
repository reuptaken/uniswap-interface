import { useQuery } from '@tanstack/react-query'
import { PositionStatus, ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import type { Hex } from '@universe/chains'
import { useMemo } from 'react'
import { useWalletPositions } from 'uniswap/src/features/positions/hooks/useWalletPositions'
import type { PositionInfo } from 'uniswap/src/features/positions/types'
import { usePublicClient } from 'wagmi'
import { isAboutTheSame, rangesOverlap } from '~/features/Liquidity/MovePosition/emptiedAmount'
import { pickTargetPositions } from '~/features/Liquidity/MovePosition/moveTargets'

/** One of the user's NFTs the liquidity can go into. */
export interface MoveTargetPositionOption {
  tokenId: string
  /** Holds no liquidity: closed, e.g. emptied by an earlier move, but still the user's NFT. */
  empty: boolean
  /** The position itself, e.g. to open Add liquidity on it. */
  position: PositionInfo
}

/** Whose positions to look through, where; `tokenId` (the source being moved) is left out of the results. */
export interface MoveTargetPositionsOwner {
  owner: string
  chainId: number
  version: ProtocolVersion
  tokenId?: string
}

// Closed ones too: a position emptied by an earlier move is closed, and moving back should reuse it, not mint.
const ALL_STATUSES = [PositionStatus.IN_RANGE, PositionStatus.OUT_OF_RANGE, PositionStatus.CLOSED]

// The service's maximum: a pool rarely holds more of one wallet's positions, so one request usually covers it.
const POOL_PAGE_SIZE = 200

const OWNER_OF_ABI = [
  {
    type: 'function',
    name: 'ownerOf',
    stateMutability: 'view',
    inputs: [{ name: 'tokenId', type: 'uint256' }],
    outputs: [{ name: '', type: 'address' }],
  },
] as const

/**
 * The user's positions in the target pool with exactly the target range, open or closed (hidden ones included), newest
 * first, kept only if the NFT still exists and is still theirs (a closed one may have been burned or sent away).
 */
export function useMoveTargetPositions({
  position,
  poolId,
  range,
  account,
  positionManager,
}: {
  position: MoveTargetPositionsOwner
  poolId: string | undefined
  range: { tickLower: number; tickUpper: number } | undefined
  account: Hex | undefined
  positionManager: Hex | undefined
}): { options: MoveTargetPositionOption[]; isLoading: boolean } {
  // Searched by the target pool's id (address for v3), server-side: not the whole wallet's history page by page.
  const {
    allPositions,
    isLoading: firstPageLoading,
    hasNextPage,
    isFetchingNextPage,
  } = useWalletPositions({
    account: position.owner,
    chainIds: [position.chainId],
    protocolVersions: [position.version],
    statuses: ALL_STATUSES,
    includeHidden: true,
    pageSize: POOL_PAGE_SIZE,
    liquiditySearch: poolId,
    disabled: !poolId,
  })
  // Pages after the first are still drained automatically: a match may be on one of them.
  const positionsLoading = Boolean(poolId) && (firstPageLoading || hasNextPage || isFetchingNextPage)

  const candidates = useMemo(
    () =>
      poolId && range
        ? pickTargetPositions({
            positions: allPositions.flatMap((owned) =>
              (owned.version === ProtocolVersion.V3 ||
                (owned.version === ProtocolVersion.V4 && !owned.isPermissioned)) &&
              owned.tokenId !== position.tokenId &&
              owned.tickLower !== undefined &&
              owned.tickUpper !== undefined
                ? [
                    {
                      tokenId: owned.tokenId,
                      poolId: owned.poolId,
                      tickLower: owned.tickLower,
                      tickUpper: owned.tickUpper,
                      empty: BigInt(owned.liquidity ?? '0') === 0n,
                      position: owned,
                    },
                  ]
                : [],
            ),
            poolId,
            tickLower: range.tickLower,
            tickUpper: range.tickUpper,
          })
        : [],
    [allPositions, poolId, range, position.tokenId],
  )

  const client = usePublicClient({ chainId: position.chainId })
  const candidateIds = candidates.map((candidate) => candidate.tokenId)
  const { data: ownedIds, isLoading: ownershipLoading } = useQuery({
    queryKey: ['moveTargetOwnership', position.chainId, positionManager, account, candidateIds],
    enabled: Boolean(client && positionManager && account && candidateIds.length > 0),
    queryFn: async (): Promise<string[]> => {
      if (!client || !positionManager || !account) {
        return []
      }
      // A burned NFT's ownerOf reverts: it drops out with the ones owned by someone else.
      const owners = await Promise.allSettled(
        candidateIds.map((tokenId) =>
          client.readContract({
            address: positionManager,
            abi: OWNER_OF_ABI,
            functionName: 'ownerOf',
            args: [BigInt(tokenId)],
          }),
        ),
      )
      return candidateIds.filter((_, index) => {
        const owner = owners[index]
        return owner.status === 'fulfilled' && owner.value.localeCompare(account, 'en', { sensitivity: 'accent' }) === 0
      })
    },
  })

  const options = useMemo(
    () =>
      candidates
        .filter((candidate) => ownedIds?.includes(candidate.tokenId))
        .map(({ tokenId, empty, position: owned }) => ({ tokenId, empty, position: owned })),
    [candidates, ownedIds],
  )
  return { options, isLoading: positionsLoading || (candidateIds.length > 0 && ownershipLoading) }
}

/** A position of the user's in the target pool already holding about the moved amount. */
export interface SimilarTargetPosition {
  tokenId: string
  /** Its amount of the moved token, in the token's smallest unit. */
  held: bigint
}

/**
 * The user's positions in the target pool, overlapping the target range, holding about the moved amount of the moved
 * token (see isAboutTheSame): signs it was moved already, e.g. by hand. Same query as useMoveTargetPositions, so no extra fetch.
 */
export function useSimilarTargetPositions({
  owner,
  chainId,
  version,
  poolId,
  tokenIndex,
  amount,
  range,
}: {
  owner: string | undefined
  chainId: number
  version: ProtocolVersion
  poolId: string
  /** The moved token's index in the target pool. */
  tokenIndex: 0 | 1 | undefined
  amount: bigint | undefined
  /** The target range, in the target pool's ticks: a same-size position elsewhere is another position, not this move. */
  range: { tickLower: number; tickUpper: number } | undefined
}): SimilarTargetPosition[] {
  const enabled = Boolean(owner) && tokenIndex !== undefined && amount !== undefined && range !== undefined
  const { allPositions } = useWalletPositions({
    account: owner ?? '',
    chainIds: [chainId],
    protocolVersions: [version],
    statuses: ALL_STATUSES,
    includeHidden: true,
    pageSize: POOL_PAGE_SIZE,
    liquiditySearch: poolId,
    disabled: !enabled,
  })
  return useMemo(() => {
    if (tokenIndex === undefined || amount === undefined || range === undefined) {
      return []
    }
    return allPositions.flatMap((owned) => {
      if (
        owned.poolId.localeCompare(poolId, 'en', { sensitivity: 'accent' }) !== 0 ||
        owned.tickLower === undefined ||
        owned.tickUpper === undefined ||
        !rangesOverlap({ tickLower: owned.tickLower, tickUpper: owned.tickUpper }, range)
      ) {
        return []
      }
      const holding = tokenIndex === 0 ? owned.currency0Amount : owned.currency1Amount
      const held = BigInt(holding.quotient.toString())
      return owned.tokenId && isAboutTheSame({ held, amount }) ? [{ tokenId: owned.tokenId, held }] : []
    })
  }, [allPositions, poolId, tokenIndex, amount, range])
}
