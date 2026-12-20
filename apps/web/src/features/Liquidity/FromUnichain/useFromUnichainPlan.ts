import { useQuery } from '@tanstack/react-query'
import { ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { type Hex, UniverseChainId } from '@universe/chains'
import { useEffect, useMemo } from 'react'
import type { PositionInfo } from 'uniswap/src/features/positions/types'
import { usePublicClient } from 'wagmi'
import {
  canMoveEmptiedFromUnichain,
  canMoveFromUnichain,
  MAINNET_TARGET,
  mainnetRange,
  mainnetSide,
  type MovedToken,
  movedToken,
  unichainSide,
} from '~/features/Liquidity/FromUnichain/fromUnichain'
import { type MainnetMoveRecord, useFromUnichainStore } from '~/features/Liquidity/FromUnichain/fromUnichainStore'
import { type PositionEvent, usePositionMintData } from '~/features/Liquidity/hooks/usePositionMintData'
import { principalFromLiquidity } from '~/features/Liquidity/MovePosition/buildMoveTransaction'
import { removedSinceLastDeposit } from '~/features/Liquidity/MovePosition/emptiedAmount'
import { fitRangeToSpacing, rangeSide } from '~/features/Liquidity/MovePosition/moveRange'
import { chainAddresses, SLOT0_ABI } from '~/features/Liquidity/MovePosition/useMovePlan'
import {
  type MoveTargetPositionOption,
  useMoveTargetPositions,
} from '~/features/Liquidity/MovePosition/useMoveTargetPositions'
import type { TickRange } from '~/features/Liquidity/ToUnichain/toUnichain'

const MAINNET_TICK_REFRESH_MS = 15_000

export interface FromUnichainPlan {
  /** The token moved: ETH or USDC, whichever the source holds. */
  token: MovedToken | undefined
  /** What the remove returns without fees, in the token's smallest unit. Saved, so it outlives the remove. */
  amount: bigint | undefined
  /** The source still holds liquidity: the remove is still to do. */
  removePending: boolean
  /** The bridge transaction went out from this page. */
  bridged: boolean
  /** Where this move is saved. */
  moveKey: string | undefined
  /** The range on mainnet: the source's prices, on the 0.3% pool's tick spacing. */
  range: TickRange | undefined
  /** Moved to fit the mainnet pool's tick spacing (or to stay out of range there). */
  rangeChanged: boolean
  /** Mainnet's price isn't on the side of the range where only the moved token goes in: nothing to add. */
  mainnetPriceWrongSide: boolean
  /** The user's mainnet 0.3% position with exactly this range, newest first; first is the default. */
  existing: MoveTargetPositionOption | undefined
  isLoading: boolean
}

/** What the source's remove returns (one token, no fees), while it qualifies and still holds liquidity. */
function liveRecord(position: PositionInfo | undefined): MainnetMoveRecord | undefined {
  const token = position ? movedToken(position) : undefined
  if (!position || !canMoveFromUnichain(position) || !token) {
    return undefined
  }
  const { tickLower, tickUpper } = position
  if (tickLower === undefined || tickUpper === undefined) {
    return undefined
  }
  const liquidity = BigInt(position.liquidity ?? '0')
  const amount = principalFromLiquidity({ liquidity, side: unichainSide(token), tickLower, tickUpper })
  return { token, amount: amount.toString(), tickLower, tickUpper, savedAt: 0 }
}

/**
 * An emptied position's move, from its history: what its last removals returned, when that was one token alone (ETH is
 * the Unichain pool's token0, USDC its token1).
 */
export function historyRecord(
  position: PositionInfo | undefined,
  events: readonly Pick<PositionEvent, 'deposited' | 'withdrawn'>[],
): MainnetMoveRecord | undefined {
  const removed = removedSinceLastDeposit(events)
  if (
    !position ||
    !canMoveEmptiedFromUnichain(position) ||
    !removed ||
    position.tickLower === undefined ||
    position.tickUpper === undefined
  ) {
    return undefined
  }
  const token: MovedToken = removed.index === 0 ? 'ETH' : 'USDC'
  const { tickLower, tickUpper } = position
  return { token, amount: removed.amount.toString(), tickLower, tickUpper, savedAt: 0 }
}

/**
 * The source's range on mainnet: the same prices, kept when they fit the 0.3% pool's spacing and its price is on the
 * right side; otherwise the nearest range that does (needs the pool's tick; undefined until it's read).
 */
function mainnetTargetRange(
  record: MainnetMoveRecord,
  mainnetTick: number | undefined,
): (TickRange & { changed: boolean }) | undefined {
  if (mainnetTick === undefined) {
    return undefined
  }
  const fitted = fitRangeToSpacing({
    ...mainnetRange(record),
    tickSpacing: MAINNET_TARGET.tickSpacing,
    currentTick: mainnetTick,
    side: mainnetSide(record.token),
  })
  return fitted ? { tickLower: fitted.tickLower, tickUpper: fitted.tickUpper, changed: fitted.changed } : undefined
}

/** Everything the remove → bridge → add page needs for one Unichain ETH/USDC position. */
export function useFromUnichainPlan({
  position,
  account,
}: {
  position: PositionInfo | undefined
  account: Hex | undefined
}): FromUnichainPlan {
  const key = position?.tokenId
  const saved = useFromUnichainStore((state) => (key ? state.moves[key] : undefined))
  const saveMove = useFromUnichainStore((state) => state.saveMove)

  const live = useMemo(() => liveRecord(position), [position])
  // Emptied with no move saved here (removed by hand, or in another browser): what it held comes from its history.
  const fromHistoryWanted = !live && !saved && canMoveEmptiedFromUnichain(position)
  const history = usePositionMintData({
    chainId: UniverseChainId.Unichain,
    tokenId: position?.tokenId,
    version: ProtocolVersion.V4,
    v4:
      position?.tickLower !== undefined && position.tickUpper !== undefined
        ? { poolId: position.poolId, tickLower: position.tickLower, tickUpper: position.tickUpper }
        : undefined,
    enabled: fromHistoryWanted,
  })
  const fromHistory = useMemo(
    () => (fromHistoryWanted ? historyRecord(position, history.events) : undefined),
    [fromHistoryWanted, position, history.events],
  )
  const historyLoading = fromHistoryWanted && history.timestamp === undefined
  useEffect(() => {
    if (key && live && live.amount !== saved?.amount) {
      saveMove(key, { ...live, savedAt: Date.now() })
    } else if (key && fromHistory && !saved) {
      // Saved like a live one, so the bridge can be marked done on it.
      saveMove(key, { ...fromHistory, savedAt: Date.now() })
    }
  }, [key, live, fromHistory, saved, saveMove])
  const record = live ?? saved ?? fromHistory

  const client = usePublicClient({ chainId: MAINNET_TARGET.chainId })
  const { data: mainnetTick, isLoading: tickLoading } = useQuery({
    queryKey: ['fromUnichainMainnetTick', MAINNET_TARGET.pool],
    enabled: Boolean(client),
    refetchInterval: MAINNET_TICK_REFRESH_MS,
    queryFn: async (): Promise<number> => {
      if (!client) {
        throw new Error('No mainnet client')
      }
      const [, tick] = await client.readContract({
        address: MAINNET_TARGET.pool,
        abi: SLOT0_ABI,
        functionName: 'slot0',
      })
      return tick
    },
  })

  const target = record ? mainnetTargetRange(record, mainnetTick) : undefined
  // Memoized on the ticks, not the objects (rebuilt each render): the existing-position lookup keys on it.
  const [rangeLower, rangeUpper] = [target?.tickLower, target?.tickUpper]
  const range = useMemo(
    (): TickRange | undefined =>
      rangeLower !== undefined && rangeUpper !== undefined
        ? { tickLower: rangeLower, tickUpper: rangeUpper }
        : undefined,
    [rangeLower, rangeUpper],
  )

  const { options, isLoading: existingLoading } = useMoveTargetPositions({
    position: { owner: account ?? '', chainId: MAINNET_TARGET.chainId, version: ProtocolVersion.V3 },
    poolId: account ? MAINNET_TARGET.pool : undefined,
    range,
    account,
    positionManager: chainAddresses(MAINNET_TARGET.chainId)?.nonfungiblePositionManagerAddress as Hex | undefined,
  })

  return {
    token: record?.token,
    amount: record ? BigInt(record.amount) : undefined,
    removePending: live !== undefined,
    bridged: Boolean(saved?.bridged),
    moveKey: key,
    range,
    rangeChanged: Boolean(target?.changed),
    mainnetPriceWrongSide: Boolean(
      record &&
      range &&
      mainnetTick !== undefined &&
      rangeSide({ currentTick: mainnetTick, ...range }) !== mainnetSide(record.token),
    ),
    existing: options.at(0),
    isLoading: tickLoading || existingLoading || historyLoading,
  }
}
