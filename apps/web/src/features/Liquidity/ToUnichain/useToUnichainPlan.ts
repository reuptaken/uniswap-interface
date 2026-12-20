import { useQuery } from '@tanstack/react-query'
import { ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { type Hex, UniverseChainId } from '@universe/chains'
import { useEffect, useMemo } from 'react'
import type { PositionInfo } from 'uniswap/src/features/positions/types'
import { usePublicClient } from 'wagmi'
import { formatUnits } from '~/chains'
import { type PositionEvent, usePositionMintData } from '~/features/Liquidity/hooks/usePositionMintData'
import { principalFromLiquidity } from '~/features/Liquidity/MovePosition/buildMoveTransaction'
import { removedSinceLastDeposit } from '~/features/Liquidity/MovePosition/emptiedAmount'
import { fitRangeToSpacing, rangeSide } from '~/features/Liquidity/MovePosition/moveRange'
import { chainAddresses, SLOT0_ABI } from '~/features/Liquidity/MovePosition/useMovePlan'
import {
  type MoveTargetPositionOption,
  useMoveTargetPositions,
} from '~/features/Liquidity/MovePosition/useMoveTargetPositions'
import {
  canMoveEmptiedToUnichain,
  canMoveToUnichain,
  ethTokenIndex,
  type MovedToken,
  movedTokenIndex,
  movedTokenToUnichain,
  sourceSide,
  type TickRange,
  UNICHAIN_TARGET,
  unichainRange,
  unichainSide,
} from '~/features/Liquidity/ToUnichain/toUnichain'
import {
  type UnichainMoveRecord,
  unichainMoveKey,
  useToUnichainStore,
} from '~/features/Liquidity/ToUnichain/toUnichainStore'

export const decimalsOf = (token: MovedToken): number => (token === 'ETH' ? 18 : 6)
const UNICHAIN_TICK_REFRESH_MS = 15_000

export interface ToUnichainPlan {
  /** What moves: the one token the source holds. */
  token: MovedToken | undefined
  /** How much: what the remove returns without fees, in the token's smallest unit. Saved, so it outlives the remove. */
  amount: bigint | undefined
  /** The same in whole tokens, exact, for copying and Superbridge's form. */
  amountText: string | undefined
  /** The source still holds liquidity: the remove is still to do. */
  removePending: boolean
  /** The bridge deposit went out from this page. */
  bridged: boolean
  /** Where this move is saved; undefined in a simulation (nothing is saved). */
  moveKey: string | undefined
  /** The range on Unichain: the source's prices, on the pool's tick spacing. */
  range: TickRange | undefined
  /** Moved to fit the Unichain pool's tick spacing. */
  rangeChanged: boolean
  /** Unichain's ETH price isn't on the side of the range where only the moved token goes in: nothing to add. */
  unichainPriceWrongSide: boolean
  /** The Unichain pool's current price, for the mint. */
  unichainSlot0: { sqrtPriceX96: bigint; tick: number } | undefined
  /** The user's Unichain position with exactly this range, newest first (empty ones too); first is the default. */
  existing: MoveTargetPositionOption | undefined
  isLoading: boolean
}

/** What the source's remove returns (its one token, no fees), while it qualifies and still holds liquidity. */
function liveRecord(position: PositionInfo | undefined): UnichainMoveRecord | undefined {
  const liquidity = BigInt(position?.liquidity ?? '0')
  const ethIndex = position ? ethTokenIndex(position) : undefined
  const token = position ? movedTokenToUnichain(position) : undefined
  // Only a position that qualifies (out of range, one token held); opened by URL for any other, nothing moves.
  if (
    !position ||
    !canMoveToUnichain(position) ||
    liquidity === 0n ||
    ethIndex === undefined ||
    !token ||
    position.tickLower === undefined ||
    position.tickUpper === undefined
  ) {
    return undefined
  }
  const { tickLower, tickUpper } = position
  const side = sourceSide(movedTokenIndex({ token, ethIndex }))
  const amount = principalFromLiquidity({ liquidity, side, tickLower, tickUpper })
  return { amountWei: amount.toString(), token, tickLower, tickUpper, ethIndex, savedAt: 0 }
}

/**
 * An emptied position's move, from its history: what its last removals returned, when that was one token alone (and,
 * on v4, ETH as native ETH: the add pays native ETH).
 */
export function historyRecord(
  position: PositionInfo | undefined,
  events: readonly Pick<PositionEvent, 'deposited' | 'withdrawn'>[],
): UnichainMoveRecord | undefined {
  const ethIndex = position ? ethTokenIndex(position) : undefined
  const removed = removedSinceLastDeposit(events)
  if (
    !position ||
    !canMoveEmptiedToUnichain(position) ||
    ethIndex === undefined ||
    !removed ||
    position.tickLower === undefined ||
    position.tickUpper === undefined
  ) {
    return undefined
  }
  const token: MovedToken = removed.index === ethIndex ? 'ETH' : 'USDC'
  const ethCurrency = (ethIndex === 0 ? position.currency0Amount : position.currency1Amount).currency
  if (token === 'ETH' && position.version === ProtocolVersion.V4 && !ethCurrency.isNative) {
    return undefined
  }
  const { tickLower, tickUpper } = position
  return { amountWei: removed.amount.toString(), token, tickLower, tickUpper, ethIndex, savedAt: 0 }
}

/** A test run's record: the given ETH amount and the position's range, whatever the position holds. */
function simulatedRecord(position: PositionInfo | undefined, amountWei: bigint): UnichainMoveRecord | undefined {
  const ethIndex = position ? ethTokenIndex(position) : undefined
  if (!position || ethIndex === undefined || position.tickLower === undefined || position.tickUpper === undefined) {
    return undefined
  }
  const { tickLower, tickUpper } = position
  return { amountWei: amountWei.toString(), token: 'ETH', tickLower, tickUpper, ethIndex, savedAt: 0 }
}

/**
 * The source's range on Unichain: the same prices, kept as they are when they fit the pool's tick spacing; otherwise
 * the nearest range that does and still holds only the moved token (needs the pool's tick; undefined until read).
 */
function unichainTargetRange(
  record: UnichainMoveRecord,
  unichainTick: number | undefined,
): (TickRange & { changed: boolean }) | undefined {
  const mapped = unichainRange(record)
  const spacing = UNICHAIN_TARGET.tickSpacing
  if (mapped.tickLower % spacing === 0 && mapped.tickUpper % spacing === 0) {
    return { ...mapped, changed: false }
  }
  if (unichainTick === undefined) {
    return undefined
  }
  const side = unichainSide(record.token ?? 'ETH')
  const fitted = fitRangeToSpacing({ ...mapped, tickSpacing: spacing, currentTick: unichainTick, side })
  return fitted ? { tickLower: fitted.tickLower, tickUpper: fitted.tickUpper, changed: true } : undefined
}

/** Everything the remove → bridge → add page needs for one mainnet ETH/USDC position (its ETH or its USDC). */
/** historyRecord, from the position's history: read only for an emptied position with no move known otherwise. */
/** `needed`: no move known otherwise (live, saved or simulated). */
function useHistoryRecord({ position, needed }: { position: PositionInfo | undefined; needed: boolean }): {
  record: UnichainMoveRecord | undefined
  isLoading: boolean
} {
  const wanted = needed && canMoveEmptiedToUnichain(position)
  const history = usePositionMintData({
    chainId: UniverseChainId.Mainnet,
    tokenId: position?.tokenId,
    version: position?.version,
    v4:
      position?.version === ProtocolVersion.V4 && position.tickLower !== undefined && position.tickUpper !== undefined
        ? { poolId: position.poolId, tickLower: position.tickLower, tickUpper: position.tickUpper }
        : undefined,
    enabled: wanted,
  })
  const record = useMemo(
    () => (wanted ? historyRecord(position, history.events) : undefined),
    [wanted, position, history.events],
  )
  return { record, isLoading: wanted && history.timestamp === undefined }
}

/**
 * Keeps the move saved: the live amount while the source holds liquidity (updated as it changes), or, emptied with
 * nothing saved, the one from its history; saved like a live one, so the bridge can be marked done on it.
 */
function useSaveMove({
  key,
  live,
  simulated,
  fromHistory,
  saved,
  saveMove,
}: {
  key: string | undefined
  live: UnichainMoveRecord | undefined
  /** A test run: nothing is saved. */
  simulated: UnichainMoveRecord | undefined
  fromHistory: UnichainMoveRecord | undefined
  saved: UnichainMoveRecord | undefined
  saveMove: (key: string, record: UnichainMoveRecord) => void
}): void {
  useEffect(() => {
    if (!key || simulated) {
      return
    }
    if (live && live.amountWei !== saved?.amountWei) {
      saveMove(key, { ...live, savedAt: Date.now() })
    } else if (fromHistory && !saved) {
      saveMove(key, { ...fromHistory, savedAt: Date.now() })
    }
  }, [key, live, simulated, fromHistory, saved, saveMove])
}

export function useToUnichainPlan({
  position,
  account,
  simulatedAmountWei,
}: {
  position: PositionInfo | undefined
  account: Hex | undefined
  /**
   * A test run: this amount and the position's range, as if its remove were done, whatever the position holds. Nothing
   * is saved; the page sends nothing in it.
   */
  simulatedAmountWei?: bigint
}): ToUnichainPlan {
  const key = position ? unichainMoveKey({ version: position.version, tokenId: position.tokenId ?? '' }) : undefined
  const saved = useToUnichainStore((state) => (key ? state.moves[key] : undefined))
  const saveMove = useToUnichainStore((state) => state.saveMove)

  // While the source still holds liquidity the amount is worked out from it, exactly as the pool rounds a removal.
  const live = useMemo(() => liveRecord(position), [position])
  const simulated = useMemo(
    () => (simulatedAmountWei === undefined ? undefined : simulatedRecord(position, simulatedAmountWei)),
    [position, simulatedAmountWei],
  )

  const known = simulated ?? live ?? saved
  // Emptied with no move saved here (removed by hand, or in another browser): what it held comes from its history.
  const { record: fromHistory, isLoading: historyLoading } = useHistoryRecord({ position, needed: !known })
  useSaveMove({ key, live, simulated, fromHistory, saved, saveMove })

  const record = known ?? fromHistory
  const token = record ? (record.token ?? 'ETH') : undefined
  const amount = record ? BigInt(record.amountWei) : undefined

  const client = usePublicClient({ chainId: UNICHAIN_TARGET.chainId })
  const addresses = chainAddresses(UNICHAIN_TARGET.chainId)
  const { data: unichainSlot0, isLoading: tickLoading } = useQuery({
    queryKey: ['toUnichainTick', UNICHAIN_TARGET.poolId],
    enabled: Boolean(client && addresses?.v4StateView),
    refetchInterval: UNICHAIN_TICK_REFRESH_MS,
    queryFn: async (): Promise<{ sqrtPriceX96: bigint; tick: number }> => {
      if (!client || !addresses?.v4StateView) {
        throw new Error('No Unichain client')
      }
      const [sqrtPriceX96, tick] = await client.readContract({
        address: addresses.v4StateView as Hex,
        abi: SLOT0_ABI,
        functionName: 'getSlot0',
        args: [UNICHAIN_TARGET.poolId],
      })
      return { sqrtPriceX96, tick }
    },
  })
  const unichainTick = unichainSlot0?.tick

  const target = record ? unichainTargetRange(record, unichainTick) : undefined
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
    position: { owner: account ?? '', chainId: UNICHAIN_TARGET.chainId, version: ProtocolVersion.V4 },
    poolId: account ? UNICHAIN_TARGET.poolId : undefined,
    range,
    account,
    positionManager: addresses?.v4PositionManagerAddress as Hex | undefined,
  })

  return {
    token,
    amount,
    amountText: token && amount !== undefined ? formatUnits(amount, decimalsOf(token)) : undefined,
    removePending: !simulated && live !== undefined,
    bridged: !simulated && Boolean(saved?.bridged),
    moveKey: simulated ? undefined : key,
    range,
    rangeChanged: Boolean(target?.changed),
    unichainPriceWrongSide: Boolean(
      token &&
      range &&
      unichainTick !== undefined &&
      rangeSide({ currentTick: unichainTick, ...range }) !== unichainSide(token),
    ),
    unichainSlot0,
    existing: options.at(0),
    isLoading: tickLoading || existingLoading || historyLoading,
  }
}
