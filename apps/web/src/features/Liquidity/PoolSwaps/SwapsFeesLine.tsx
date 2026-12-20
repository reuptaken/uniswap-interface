import { Flex, Text } from '@universe/mycelium'
import { MouseoverTooltip } from '~/components/Tooltip'
import { SWAP_HISTORY_SECONDS } from '~/features/Liquidity/PoolSwaps/poolSwaps'
import { TABULAR_NUMBERS } from '~/features/Liquidity/PoolSwaps/swapTableCells'
import { useFlashColor } from '~/pages/Positions/useFlashColor'

const YEAR_SECONDS = 365 * 24 * 60 * 60

/** The window's fees, per position: the shown one marked; more than one when the owner has several in the pool. */
export interface WindowFees {
  totalUsd: number
  breakdown: { tokenId: string; usd: number; isCurrent: boolean }[]
}

/**
 * APR from the window: the shown position's fees over the last 15 minutes, as if earned all year, against what it's
 * worth now. Undefined without both.
 */
export function windowFeesApr({
  positionFeesUsd,
  positionValueUsd,
}: {
  positionFeesUsd: number | undefined
  positionValueUsd: number | undefined
}): number | undefined {
  return positionFeesUsd !== undefined && positionValueUsd !== undefined && positionValueUsd > 0
    ? (positionFeesUsd * (YEAR_SECONDS / SWAP_HISTORY_SECONDS)) / positionValueUsd
    : undefined
}

/** "Recent fees: ≈ $x · APR: ≈ y%" (the 15-minute window is named in the tooltip), live, with the per-position breakdown on hover. */
export function SwapsFeesLine({ fees, apr }: { fees: WindowFees; apr: number | undefined }): JSX.Element {
  const feesText = `≈ $${fees.totalUsd.toFixed(2)}`
  const aprText = apr === undefined ? undefined : `≈ ${(apr * 100).toFixed(1)}%`
  // Green when they grow, red when they shrink (old swaps leaving the 15 minutes), like other live values.
  const feesFlashColor = useFlashColor(feesText)
  const aprFlashColor = useFlashColor(aprText)

  return (
    <MouseoverTooltip
      placement="top"
      text={
        <Flex gap="$spacing4">
          <Text variant="body4" color="$neutral2">
            {fees.breakdown.length > 1
              ? 'The owner’s positions in this pool, last 15 min'
              : 'This position, last 15 min'}
          </Text>
          {fees.breakdown.map((owned) => {
            const color = owned.isCurrent ? '$neutral1' : owned.usd > 0 ? '$neutral2' : '$neutral3'
            return (
              <Flex key={owned.tokenId} row justifyContent="space-between" gap="$spacing16">
                <Text variant="body4" color={color} fontWeight={owned.isCurrent ? '600' : undefined}>
                  #{owned.tokenId}
                  {owned.isCurrent ? ' (shown)' : ''}
                </Text>
                <Text variant="body4" color={color} style={TABULAR_NUMBERS}>
                  ${owned.usd.toFixed(2)}
                </Text>
              </Flex>
            )
          })}
          <Text variant="body4" color="$neutral3">
            Estimated from each swap’s price move inside each range, its liquidity and the pool fee, after the
            protocol’s cut. APR: the shown position’s 15 minutes, over a year, against its value now.
          </Text>
        </Flex>
      }
    >
      <Text variant="body3" color="$neutral2">
        Recent fees:{' '}
        <Text variant="body3" color={feesFlashColor ?? '$neutral1'} style={TABULAR_NUMBERS}>
          {feesText}
        </Text>
        {aprText && (
          <>
            {'  ·  APR: '}
            <Text variant="body3" color={aprFlashColor ?? '$neutral1'} style={TABULAR_NUMBERS}>
              {aprText}
            </Text>
          </>
        )}
      </Text>
    </MouseoverTooltip>
  )
}
