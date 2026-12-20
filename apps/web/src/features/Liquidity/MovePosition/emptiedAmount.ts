import type { PositionEvent } from '~/features/Liquidity/hooks/usePositionMintData'

/**
 * What an emptied position's removals took out of it since it was last added to (its history oldest first): the
 * principal of one token, by its index in the pool, when that's all they returned. Undefined when they returned both
 * tokens (removed in range: not a single-token move), or nothing.
 */
export function removedSinceLastDeposit(
  events: readonly Pick<PositionEvent, 'deposited' | 'withdrawn'>[],
): { index: 0 | 1; amount: bigint } | undefined {
  let [sum0, sum1] = [0n, 0n]
  for (let i = events.length - 1; i >= 0; i--) {
    const { deposited, withdrawn } = events[i]
    if (deposited) {
      break
    }
    if (withdrawn) {
      sum0 += withdrawn[0]
      sum1 += withdrawn[1]
    }
  }
  if (sum0 > 0n && sum1 === 0n) {
    return { index: 0, amount: sum0 }
  }
  if (sum1 > 0n && sum0 === 0n) {
    return { index: 1, amount: sum1 }
  }
  return undefined
}

/** Within `tolerance` (a fraction) of `amount`: about the same size, e.g. a position the moved amount already went into. */
export function isAboutTheSame({
  held,
  amount,
  tolerance = 0.02,
}: {
  held: bigint
  amount: bigint
  tolerance?: number
}): boolean {
  if (amount <= 0n || held <= 0n) {
    return false
  }
  const diff = held > amount ? held - amount : amount - held
  // In basis points, so the bigints compare without a float conversion of the amounts.
  return diff * 10_000n <= amount * BigInt(Math.round(tolerance * 10_000))
}

interface TickRange {
  tickLower: number
  tickUpper: number
}

/** Whether two tick ranges share any price (touching at one tick doesn't count). */
export function rangesOverlap(a: TickRange, b: TickRange): boolean {
  return a.tickLower < b.tickUpper && b.tickLower < a.tickUpper
}
