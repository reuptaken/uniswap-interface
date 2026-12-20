import type { Currency } from '@uniswap/sdk-core'
import { TickMath } from '@uniswap/v3-sdk'
import { Flex, Text } from '@universe/mycelium'
import { useEffect, useRef, useState } from 'react'
import { noop } from 'utilities/src/react/noop'
import {
  PriceRangeAmountInput,
  RangeSelectionInput,
} from '~/features/Liquidity/charts/D3LiquidityRangeInput/D3LiquidityRangeChart/components/D3RangeAmountInput'
import type { MoveSide } from '~/features/Liquidity/MovePosition/buildMoveTransaction'
import {
  type MoveRangeIssue,
  movePriceView,
  tickToViewPrice,
  viewPriceToTick,
} from '~/features/Liquidity/MovePosition/moveRange'

interface TickRange {
  tickLower: number
  tickUpper: number
}

/**
 * Pulls a range back to one the target price stays outside of, on the source's side: above it, the upper edge at or
 * under the price's tick; below it, the lower edge over it. Edges stay on the spacing and in order.
 */
export function boundMoveRange(
  { tickLower, tickUpper }: TickRange,
  { tickSpacing, targetTick, side }: { tickSpacing: number; targetTick: number; side: MoveSide },
): TickRange {
  const min = Math.ceil(TickMath.MIN_TICK / tickSpacing) * tickSpacing
  const max = Math.floor(TickMath.MAX_TICK / tickSpacing) * tickSpacing
  const priceEdge = Math.floor(targetTick / tickSpacing) * tickSpacing
  if (side === 'above') {
    const upper = Math.max(min + tickSpacing, Math.min(tickUpper, priceEdge, max))
    return { tickLower: Math.max(min, Math.min(tickLower, upper - tickSpacing)), tickUpper: upper }
  }
  const lower = Math.min(max - tickSpacing, Math.max(tickLower, priceEdge + tickSpacing, min))
  return { tickLower: lower, tickUpper: Math.min(max, Math.max(tickUpper, lower + tickSpacing)) }
}

const BLOCKED_NOTE_MS = 2500

// A plain number the price box can take back as typed input: no grouping, six significant digits.
const toInputValue = (price: number): string => String(Number(price.toPrecision(6)))

/**
 * The target range as the new-position page sets it, without the chart: min and max price boxes, each step one tick
 * spacing of the target pool. Every edit is bounded so the target pool's price stays out of range.
 */
export function MoveRangeInput({
  range,
  tickSpacing,
  targetTick,
  targetFee,
  side,
  currency0,
  currency1,
  issue,
  onChange,
}: {
  range: TickRange
  tickSpacing: number
  targetTick: number
  /** As shown, e.g. "0.3%". */
  targetFee: string
  side: MoveSide
  currency0: Currency
  currency1: Currency
  issue: MoveRangeIssue | undefined
  onChange: (range: TickRange) => void
}): JSX.Element {
  // A brief note when an edit is held back, instead of a disabled button with no reason.
  const [blocked, setBlocked] = useState(false)
  const blockedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(blockedTimer.current), [])
  const flashBlocked = (): void => {
    setBlocked(true)
    clearTimeout(blockedTimer.current)
    blockedTimer.current = setTimeout(() => setBlocked(false), BLOCKED_NOTE_MS)
  }
  const [typed, setTyped] = useState<{ [RangeSelectionInput.MIN]?: string; [RangeSelectionInput.MAX]?: string }>({})

  const { view, base, quote } = movePriceView({ targetTick, currency0, currency1 })
  // Inverted, the higher tick is the lower price, and a higher price is a lower tick.
  const edgeOf = (input: RangeSelectionInput): 'tickLower' | 'tickUpper' =>
    (input === RangeSelectionInput.MIN) !== view.inverted ? 'tickLower' : 'tickUpper'
  const priceStep = view.inverted ? -tickSpacing : tickSpacing
  const bounds = { tickSpacing, targetTick, side }

  const withEdge = (input: RangeSelectionInput, tick: number): TickRange =>
    boundMoveRange({ ...range, [edgeOf(input)]: tick }, bounds)
  const sameRange = (other: TickRange): boolean =>
    other.tickLower === range.tickLower && other.tickUpper === range.tickUpper
  const step = (input: RangeSelectionInput, direction: 1 | -1): TickRange =>
    withEdge(input, range[edgeOf(input)] + direction * priceStep)

  const box = (input: RangeSelectionInput): JSX.Element => {
    const price = tickToViewPrice(range[edgeOf(input)], view)
    const typedValue = typed[input]
    const up = step(input, 1)
    const down = step(input, -1)
    return (
      <PriceRangeAmountInput
        input={input}
        value={toInputValue(price)}
        typedValue={typedValue ?? ''}
        displayUserTypedValue={typedValue !== undefined}
        price={price}
        handleIncrement={() => (sameRange(up) ? flashBlocked() : onChange(up))}
        handleDecrement={() => (sameRange(down) ? flashBlocked() : onChange(down))}
        handleInputModeToggle={noop}
        handlePriceRangeInput={(_, value) => setTyped((prev) => ({ ...prev, [input]: value }))}
        onBlur={() => {
          const tick =
            typedValue === undefined ? undefined : viewPriceToTick(Number(typedValue), { ...view, tickSpacing })
          if (tick !== undefined) {
            const bounded = withEdge(input, tick)
            // Pulled back from what was typed: say why.
            if (bounded[edgeOf(input)] !== tick) {
              flashBlocked()
            }
            onChange(bounded)
          }
          setTyped((prev) => ({ ...prev, [input]: undefined }))
        }}
        isInvalid={issue !== undefined}
        baseSymbol={base.symbol}
        quoteSymbol={quote.symbol}
        quoteDecimals={quote.decimals}
      />
    )
  }

  return (
    <Flex gap="$gap8">
      <Flex row gap="$gap4" $lg={{ row: false }} borderRadius="$rounded20" overflow="hidden">
        {box(RangeSelectionInput.MIN)}
        {box(RangeSelectionInput.MAX)}
      </Flex>
      {blocked && (
        <Text variant="body3" color="$statusCritical">
          Can’t include the {targetFee} price
        </Text>
      )}
    </Flex>
  )
}
