import { PositionStatus } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { AddressStringFormat, normalizeAddress } from '@universe/chains'
import { useEffect, useRef } from 'react'
import { getPositionKey } from 'uniswap/src/features/positions/utils'
import { create, type StoreApi, type UseBoundStore } from 'zustand'
import { persist } from 'zustand/middleware'
import type { NftPositionInfo } from '~/features/Liquidity/hooks/useOwnerOpenPositions'

interface AutoSwitchState {
  /** Out of range, the position page moves on to the owner's nearest in-range position by itself. */
  isEnabled: boolean
  setEnabled: (isEnabled: boolean) => void
}

export const useAutoSwitchPositionStore: UseBoundStore<StoreApi<AutoSwitchState>> = create<AutoSwitchState>()(
  persist(
    (set) => ({
      isEnabled: false,
      setEnabled: (isEnabled: boolean): void => set({ isEnabled }),
    }),
    { name: 'uniswap_position_auto_switch' },
  ),
)

// How long the position must stay out of range before the page switches away from it.
export const AUTO_SWITCH_DELAY_MS = 4000

const lowercase = (address: string): string => normalizeAddress(address, AddressStringFormat.Lowercase)

/**
 * Whether a position is in range now. In the current position's pool that's read from the live pool tick (the same
 * read the page shows); for another pool only the backend's status is known, which can lag the chain.
 */
export function isInRange({
  position,
  current,
  liveTick,
}: {
  position: NftPositionInfo
  current: NftPositionInfo
  liveTick: number | undefined
}): boolean {
  const samePool = position.chainId === current.chainId && lowercase(position.poolId) === lowercase(current.poolId)
  if (samePool && liveTick !== undefined && position.tickLower !== undefined && position.tickUpper !== undefined) {
    return (
      Boolean(position.liquidity && position.liquidity !== '0') &&
      position.tickLower <= liveTick &&
      liveTick < position.tickUpper
    )
  }
  return position.status === PositionStatus.IN_RANGE
}

/** The in-range position to switch to: the one closest by token id to the current one; undefined if there's none. */
export function pickInRangePosition({
  current,
  positions,
  liveTick,
}: {
  current: NftPositionInfo
  positions: readonly NftPositionInfo[]
  liveTick: number | undefined
}): NftPositionInfo | undefined {
  const currentKey = getPositionKey(current)
  const currentId = BigInt(current.tokenId)
  const distance = (position: NftPositionInfo): bigint => {
    const difference = BigInt(position.tokenId) - currentId
    return difference < 0n ? -difference : difference
  }
  return positions
    .filter((position) => getPositionKey(position) !== currentKey && isInRange({ position, current, liveTick }))
    .reduce<NftPositionInfo | undefined>(
      (closest, position) => (closest === undefined || distance(position) < distance(closest) ? position : closest),
      undefined,
    )
}

/**
 * With auto-switch on, moves the page to the nearest in-range position (pickInRangePosition) once the current one has
 * stayed out of range for AUTO_SWITCH_DELAY_MS. Waits for the live pool read, so a stale backend status never triggers a switch, and switches
 * at most once per position shown.
 */
export function useAutoSwitchPosition({
  current,
  positions,
  liveTick,
  isLive,
  onSwitch,
}: {
  current: NftPositionInfo | undefined
  positions: readonly NftPositionInfo[]
  liveTick: number | undefined
  /** The current position's range status comes from the chain, not just the backend. */
  isLive: boolean
  onSwitch: (position: NftPositionInfo) => void
}): void {
  const isEnabled = useAutoSwitchPositionStore((state) => state.isEnabled)
  const switchedFromRef = useRef<string | undefined>(undefined)
  // The latest inputs, for the delayed check to read when it fires.
  const latest = useRef({ isEnabled, current, positions, liveTick, isLive, onSwitch })
  latest.current = { isEnabled, current, positions, liveTick, isLive, onSwitch }
  const timerRef = useRef<{ key: string; timeout: ReturnType<typeof setTimeout> } | undefined>(undefined)

  useEffect(() => {
    const cancel = (): void => {
      if (timerRef.current) {
        clearTimeout(timerRef.current.timeout)
        timerRef.current = undefined
      }
    }
    if (!isEnabled || !current || !isLive || liveTick === undefined) {
      cancel()
      return
    }
    const currentKey = getPositionKey(current)
    if (switchedFromRef.current === currentKey || isInRange({ position: current, current, liveTick })) {
      cancel()
      return
    }
    // Out of range: switch only if it still is after AUTO_SWITCH_DELAY_MS, so a brief crossing (or a read right as the
    // page opens) doesn't move the page. A read back in range in the meantime cancels it (above).
    if (timerRef.current?.key === currentKey) {
      return
    }
    cancel()
    timerRef.current = {
      key: currentKey,
      timeout: setTimeout(() => {
        timerRef.current = undefined
        const now = latest.current
        if (!now.isEnabled || !now.current || !now.isLive || now.liveTick === undefined) {
          return
        }
        const nowKey = getPositionKey(now.current)
        if (
          nowKey !== currentKey ||
          switchedFromRef.current === nowKey ||
          isInRange({ position: now.current, current: now.current, liveTick: now.liveTick })
        ) {
          return
        }
        const next = pickInRangePosition({ current: now.current, positions: now.positions, liveTick: now.liveTick })
        if (next) {
          switchedFromRef.current = nowKey
          now.onSwitch(next)
        }
      }, AUTO_SWITCH_DELAY_MS),
    }
  }, [isEnabled, current, positions, liveTick, isLive, onSwitch])

  // Nothing fires after the page is gone.
  useEffect(
    () => () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current.timeout)
      }
    },
    [],
  )
}
