import { Button, Flex, Text, TouchableArea } from '@universe/mycelium'
import type { ReactNode } from 'react'
import { MouseoverTooltip } from '~/components/Tooltip'
import { type FittedRange, type PriceView, tickToViewPrice } from '~/features/Liquidity/MovePosition/moveRange'

/** A titled group of choices; with one choice it still shows, so the default is always visible. */
export function MoveSection({ title, children }: { title: string; children: ReactNode }): JSX.Element {
  return (
    <Flex gap="$gap8">
      <Text variant="body3" color="$neutral2">
        {title}
      </Text>
      {children}
    </Flex>
  )
}

/** One selectable row: a pool or a target position. */
export function MoveOptionRow({
  selected,
  onPress,
  label,
  note,
  detail,
}: {
  selected: boolean
  onPress: () => void
  label: string
  /** Small, beside the label, e.g. the pool's price. */
  note?: string
  detail?: string
}): JSX.Element {
  return (
    <TouchableArea onPress={onPress}>
      <Flex
        row
        justifyContent="space-between"
        alignItems="center"
        px="$spacing12"
        py="$spacing8"
        borderRadius="$rounded12"
        borderWidth="$spacing1"
        borderColor={selected ? '$accent1' : '$surface3'}
        backgroundColor={selected ? '$accent2' : '$surface1'}
      >
        <Flex row alignItems="baseline" gap="$gap8">
          <Text variant="body2" color="$neutral1">
            {label}
          </Text>
          {note && (
            <Text variant="body4" color="$neutral2">
              {note}
            </Text>
          )}
        </Flex>
        {detail && (
          <Text variant="body3" color="$neutral2">
            {detail}
          </Text>
        )}
      </Flex>
    </TouchableArea>
  )
}

// Same digits after the point on every value, in tabular figures, so right-aligned columns line up on the comma too.
function fixedDecimals(prices: number[]): number {
  const smallest = Math.min(...prices)
  return smallest >= 100 ? 2 : smallest >= 1 ? 4 : 6
}

const TABULAR = { fontVariantNumeric: 'tabular-nums' } as const

function RangeCell({
  price,
  tick,
  decimals,
  changed,
}: {
  price: number
  tick: number
  decimals: number
  changed: boolean
}) {
  return (
    <Flex flex={1} alignItems="flex-end">
      <MouseoverTooltip text={`Tick ${tick}`} placement="top">
        <Text variant="body2" color={changed ? '$statusCritical' : '$neutral1'} style={TABULAR}>
          {price.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}
        </Text>
      </MouseoverTooltip>
    </Flex>
  )
}

/**
 * When the target range isn't the source's own, a warning with both ranges one under the other, the target's changed
 * bounds in red, each bound's tick on hover. By default only a tick-spacing mismatch changes it (a target price inside
 * the range makes the move wait instead, see useMovePlan); otherwise the user changed it.
 */
export function MoveRangeSummary({
  source,
  range,
  byUser,
  targetFee,
  view,
  unit,
  onRevert,
}: {
  source: { tickLower: number; tickUpper: number }
  range: FittedRange
  /** The user set the range, rather than it being moved to fit the spacing. */
  byUser: boolean
  /** As shown, e.g. "0.3%". */
  targetFee: string
  /** How prices read, as in the range input. */
  view: PriceView
  /** e.g. "USDC per WETH". */
  unit: string
  /** Back to the source's own range; absent when it doesn't fit the target's tick spacing. */
  onRevert?: () => void
}): JSX.Element | null {
  if (!range.changed) {
    return null
  }
  // Inverted, the lower tick is the higher price: columns go min price, max price either way.
  const bounds = (r: { tickLower: number; tickUpper: number }): [number, number] =>
    view.inverted ? [r.tickUpper, r.tickLower] : [r.tickLower, r.tickUpper]
  const [sourceMin, sourceMax] = bounds(source)
  const [targetMin, targetMax] = bounds(range)
  const ticks = [sourceMin, sourceMax, targetMin, targetMax]
  const decimals = fixedDecimals(ticks.map((tick) => tickToViewPrice(tick, view)))
  const row = ({
    label,
    bounds: [min, max],
    compareTo,
  }: {
    label: string
    bounds: [number, number]
    compareTo?: [number, number]
  }) => (
    <Flex row alignItems="center" gap="$gap16">
      <Text variant="body3" color="$neutral2" width={56}>
        {label}
      </Text>
      <RangeCell
        price={tickToViewPrice(min, view)}
        tick={min}
        decimals={decimals}
        changed={!!compareTo && min !== compareTo[0]}
      />
      <RangeCell
        price={tickToViewPrice(max, view)}
        tick={max}
        decimals={decimals}
        changed={!!compareTo && max !== compareTo[1]}
      />
    </Flex>
  )

  return (
    <Flex gap="$gap8" p="$spacing12" borderRadius="$rounded12" backgroundColor="$statusCritical2">
      <Flex row alignItems="center" justifyContent="space-between" gap="$gap8">
        <Text variant="buttonLabel3" color="$statusCritical">
          ⚠ Target range is different than source
        </Text>
        {onRevert && (
          <Button size="xxsmall" emphasis="secondary" fill={false} onPress={onRevert}>
            Reset
          </Button>
        )}
      </Flex>
      {!byUser && (
        <Text variant="body3" color="$neutral2">
          Moved to fit the {targetFee} pool’s tick spacing.
        </Text>
      )}
      <Flex gap="$gap4">
        {row({ label: 'Source', bounds: [sourceMin, sourceMax] })}
        {row({ label: 'Target', bounds: [targetMin, targetMax], compareTo: [sourceMin, sourceMax] })}
      </Flex>
      <Text variant="body4" color="$neutral3" textAlign="right">
        {unit}
      </Text>
    </Flex>
  )
}
