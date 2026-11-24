import { ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import type { PositionInfo } from 'uniswap/src/features/positions/types'
import { shouldReverseForWaterfall } from 'uniswap/src/features/tokens/waterfallPriority'
import type { SortDirection } from '~/features/Liquidity/PositionsTableColumns'

/**
 * The range's lower price as the Position column shows it: token1 per token0 at tickLower, or, for a pair the
 * column shows the other way round (usePositionRangeDisplay), the inverse of the upper bound.
 */
export function displayedLowerPrice(position: PositionInfo | undefined): number | undefined {
  if (
    !position ||
    position.version === ProtocolVersion.V2 ||
    position.tickLower === undefined ||
    position.tickUpper === undefined
  ) {
    return undefined
  }
  const token0 = position.currency0Amount.currency
  const token1 = position.currency1Amount.currency
  const priceAt = (tick: number): number => 1.0001 ** tick * 10 ** (token0.decimals - token1.decimals)
  return shouldReverseForWaterfall(token0, token1) ? 1 / priceAt(position.tickUpper) : priceAt(position.tickLower)
}

/** Orders rows by their range's lower price; rows without a range (V2 pairs, the totals row) keep their order at the end. */
export function sortRowsByLowerPrice<T extends { position?: PositionInfo }>(
  rows: readonly T[],
  direction: SortDirection,
): T[] {
  const keyed = rows.map((row, index) => ({ row, index, price: displayedLowerPrice(row.position) }))
  keyed.sort((a, b) => {
    if (a.price === undefined || b.price === undefined) {
      return a.price === undefined && b.price === undefined ? a.index - b.index : a.price === undefined ? 1 : -1
    }
    if (a.price === b.price) {
      return a.index - b.index
    }
    const ascending = a.price < b.price ? -1 : 1
    return direction === 'asc' ? ascending : -ascending
  })
  return keyed.map(({ row }) => row)
}
