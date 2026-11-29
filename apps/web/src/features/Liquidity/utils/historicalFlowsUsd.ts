import type { PositionEvent } from '~/features/Liquidity/hooks/usePositionMintData'

/**
 * The dollar value of everything put into and taken out of a position, for a pair with a stablecoin (counted as $1):
 * - principal (deposits, withdrawals) at the range's edge it was out of range on: the lower bound below the range, the
 *   upper bound above it, the market price inside. Out of range the position is all one token, and valuing it at its
 *   bound makes moving a position (withdraw, then add to the same range here or on another chain) neutral whatever
 *   the market did in between;
 * - fees at the market price when paid out: income, not principal being moved.
 * Undefined unless every event that moved tokens carries its price.
 */
export function historicalFlowsUsd({
  events,
  decimals0,
  decimals1,
  stableIndex,
  tickLower,
  tickUpper,
}: {
  events: readonly PositionEvent[]
  decimals0: number
  decimals1: number
  stableIndex: 0 | 1 | undefined
  tickLower: number | undefined
  tickUpper: number | undefined
}): { depositedUsd: number; collectedUsd: number; feesUsd: number } | undefined {
  if (stableIndex === undefined || tickLower === undefined || tickUpper === undefined) {
    return undefined
  }
  const moving = events.filter((event) => event.deposited || event.withdrawn || event.fees)
  if (moving.length === 0 || moving.some((event) => event.sqrtPriceX96 === undefined)) {
    return undefined
  }
  const decimalShift = 10 ** (decimals0 - decimals1)
  // token1 per token0, in whole tokens.
  const priceAtTick = (tick: number): number => 1.0001 ** tick * decimalShift
  const lowerPrice = priceAtTick(tickLower)
  const upperPrice = priceAtTick(tickUpper)
  const marketPrice = (sqrtPriceX96: bigint): number => (Number(sqrtPriceX96) / 2 ** 96) ** 2 * decimalShift
  const principalPrice = (sqrtPriceX96: bigint): number => {
    const price = marketPrice(sqrtPriceX96)
    return price <= lowerPrice ? lowerPrice : price >= upperPrice ? upperPrice : price
  }
  const usdOf = (amounts: readonly [bigint, bigint], price0In1: number): number => {
    const amount0 = Number(amounts[0]) / 10 ** decimals0
    const amount1 = Number(amounts[1]) / 10 ** decimals1
    return stableIndex === 1 ? amount0 * price0In1 + amount1 : amount0 + amount1 / price0In1
  }

  let depositedUsd = 0
  let withdrawnUsd = 0
  let feesUsd = 0
  for (const event of moving) {
    const sqrtPriceX96 = event.sqrtPriceX96 as bigint
    depositedUsd += event.deposited ? usdOf(event.deposited, principalPrice(sqrtPriceX96)) : 0
    withdrawnUsd += event.withdrawn ? usdOf(event.withdrawn, principalPrice(sqrtPriceX96)) : 0
    feesUsd += event.fees ? usdOf(event.fees, marketPrice(sqrtPriceX96)) : 0
  }
  return { depositedUsd, collectedUsd: withdrawnUsd + feesUsd, feesUsd }
}
