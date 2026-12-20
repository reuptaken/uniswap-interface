import { TickMath } from '@uniswap/v3-sdk'

/**
 * Which side of its range the price is on. Out of range a position holds a single token: below the range all token0,
 * above it all token1. In range it holds both, and can't be moved by this feature.
 */
export type RangeSide = 'below' | 'above' | 'inRange'

export function rangeSide({
  currentTick,
  tickLower,
  tickUpper,
}: {
  currentTick: number
  tickLower: number
  tickUpper: number
}): RangeSide {
  if (currentTick < tickLower) {
    return 'below'
  }
  // The upper tick is exclusive: at it, the position is already all token1.
  return currentTick >= tickUpper ? 'above' : 'inRange'
}

export interface FittedRange {
  tickLower: number
  tickUpper: number
  /** The range had to move: shown with a clear warning. */
  changed: boolean
  /**
   * Why it moved. 'spacing': an edge isn't a multiple of the target pool's tick spacing. 'targetPrice': it fits, but
   * the target pool's own price is inside it (fee tiers' prices drift apart a little), where it would need both tokens.
   */
  reason?: 'spacing' | 'targetPrice'
}

// How far, in spacings, to look past the rounded edges for a range that stays out of range.
const SEARCH_SPACINGS = 200

/**
 * The range to use in a pool with another tick spacing: the same one if both edges fit the spacing and it's still out
 * of range on the same side; otherwise the nearest that does (least total edge movement), even when a closer range
 * would be in range. Undefined if none is found (e.g. the price sits right where the range would have to be).
 */
export function fitRangeToSpacing({
  tickLower,
  tickUpper,
  tickSpacing,
  currentTick,
  side,
}: {
  tickLower: number
  tickUpper: number
  tickSpacing: number
  /** The target pool's current tick. */
  currentTick: number
  /** The side the source position is out of range on: the target must hold the same single token. */
  side: Exclude<RangeSide, 'inRange'>
}): FittedRange | undefined {
  const minTick = Math.ceil(TickMath.MIN_TICK / tickSpacing) * tickSpacing
  const maxTick = Math.floor(TickMath.MAX_TICK / tickSpacing) * tickSpacing
  const fits = (lower: number, upper: number): boolean =>
    lower < upper &&
    lower >= minTick &&
    upper <= maxTick &&
    rangeSide({ currentTick, tickLower: lower, tickUpper: upper }) === side

  const onSpacing = tickLower % tickSpacing === 0 && tickUpper % tickSpacing === 0
  if (onSpacing && fits(tickLower, tickUpper)) {
    return { tickLower, tickUpper, changed: false }
  }

  const lowerFloor = Math.floor(tickLower / tickSpacing) * tickSpacing
  const upperFloor = Math.floor(tickUpper / tickSpacing) * tickSpacing
  let best: { tickLower: number; tickUpper: number; distance: number; widthChange: number } | undefined
  for (let i = -SEARCH_SPACINGS; i <= SEARCH_SPACINGS + 1; i++) {
    const lower = lowerFloor + i * tickSpacing
    for (let j = -SEARCH_SPACINGS; j <= SEARCH_SPACINGS + 1; j++) {
      const upper = upperFloor + j * tickSpacing
      if (!fits(lower, upper)) {
        continue
      }
      const distance = Math.abs(lower - tickLower) + Math.abs(upper - tickUpper)
      // Ties: keep the width closest to the original.
      const widthChange = Math.abs(upper - lower - (tickUpper - tickLower))
      if (!best || distance < best.distance || (distance === best.distance && widthChange < best.widthChange)) {
        best = { tickLower: lower, tickUpper: upper, distance, widthChange }
      }
    }
  }
  return best
    ? {
        tickLower: best.tickLower,
        tickUpper: best.tickUpper,
        changed: true,
        reason: onSpacing ? 'targetPrice' : 'spacing',
      }
    : undefined
}

export type MoveRangeIssue = 'spacing' | 'order' | 'bounds' | 'inRange'

/**
 * Why a chosen target range can't be used, or undefined when it can: its edges must sit on the target pool's tick
 * spacing, in order, within the usable ticks, and the target pool's price must stay outside it on the source's side,
 * so the position takes the one token being moved.
 */
export function checkMoveRange({
  tickLower,
  tickUpper,
  tickSpacing,
  currentTick,
  side,
}: {
  tickLower: number
  tickUpper: number
  tickSpacing: number
  currentTick: number
  side: Exclude<RangeSide, 'inRange'>
}): MoveRangeIssue | undefined {
  if (tickLower % tickSpacing !== 0 || tickUpper % tickSpacing !== 0) {
    return 'spacing'
  }
  if (tickLower >= tickUpper) {
    return 'order'
  }
  if (tickLower < TickMath.MIN_TICK || tickUpper > TickMath.MAX_TICK) {
    return 'bounds'
  }
  return rangeSide({ currentTick, tickLower, tickUpper }) === side ? undefined : 'inRange'
}

/**
 * Prices as shown: token1 per token0, or inverted (token0 per token1) when that reads as at least 1 (USDC per WETH,
 * not WETH per USDC). Ticks go up with token1-per-token0, so inverted the lower tick is the higher price.
 */
export interface PriceView {
  inverted: boolean
  decimals0: number
  decimals1: number
}

/** Whether prices around `tick` read better inverted. */
export function isReadableInverted({
  tick,
  decimals0,
  decimals1,
}: { tick: number } & Omit<PriceView, 'inverted'>): boolean {
  return 1.0001 ** tick * 10 ** (decimals0 - decimals1) < 1
}

export function tickToViewPrice(tick: number, { inverted, decimals0, decimals1 }: PriceView): number {
  const price = 1.0001 ** tick * 10 ** (decimals0 - decimals1)
  return inverted ? 1 / price : price
}

/** The usable tick (a multiple of the spacing) nearest a typed price; undefined for one that isn't a price. */
export function viewPriceToTick(
  price: number,
  { inverted, decimals0, decimals1, tickSpacing }: PriceView & { tickSpacing: number },
): number | undefined {
  if (!Number.isFinite(price) || price <= 0) {
    return undefined
  }
  const raw = (inverted ? 1 / price : price) / 10 ** (decimals0 - decimals1)
  const tick = Math.round(Math.round(Math.log(raw) / Math.log(1.0001)) / tickSpacing) * tickSpacing
  const min = Math.ceil(TickMath.MIN_TICK / tickSpacing) * tickSpacing
  const max = Math.floor(TickMath.MAX_TICK / tickSpacing) * tickSpacing
  return Math.min(max, Math.max(min, tick))
}

/** The view the move's range is shown in, set by the target pool's price, with its unit ("USDC per WETH"). */
export function movePriceView({
  targetTick,
  currency0,
  currency1,
}: {
  targetTick: number
  currency0: { decimals: number; symbol?: string }
  currency1: { decimals: number; symbol?: string }
}): { view: PriceView; base: typeof currency0; quote: typeof currency0; unit: string } {
  const decimals = { decimals0: currency0.decimals, decimals1: currency1.decimals }
  const view: PriceView = { inverted: isReadableInverted({ tick: targetTick, ...decimals }), ...decimals }
  const [base, quote] = view.inverted ? [currency1, currency0] : [currency0, currency1]
  return { view, base, quote, unit: `${quote.symbol} per ${base.symbol}` }
}
