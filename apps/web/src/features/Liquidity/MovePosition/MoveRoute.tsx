import type { UniverseChainId } from '@universe/chains'
import { Flex, Text } from '@universe/mycelium'
import { ArrowRight } from '@universe/mycelium/icons/ArrowRight'
import { SplitLogo } from 'uniswap/src/components/CurrencyLogo/SplitLogo'
import { getChainInfo } from 'uniswap/src/features/chains/chainInfo'
import type { PositionInfo } from 'uniswap/src/features/positions/types'
import { useCurrencyInfos } from 'uniswap/src/features/tokens/useCurrencyInfo'
import { shouldReverseForWaterfall } from 'uniswap/src/features/tokens/waterfallPriority'
import { getPoolDetailsURL } from 'uniswap/src/utils/linking'
import { LiquidityPositionInfo } from '~/features/Liquidity/LiquidityPositionInfo'
import { LiquidityPositionInfoBadges } from '~/features/Liquidity/LiquidityPositionInfoBadges'

/** The pool a move puts its liquidity into. */
export interface MoveTargetPool {
  chainId: UniverseChainId
  /** v3: the pool's address; v4: its id. */
  poolId: string
  version: 'v3' | 'v4'
  fee: number
  tickSpacing: number
  /** Its two currencies' ids, in pool order. */
  currencyIds: [string, string]
}

const LOGO_SIZE = 44

function TargetPool({ pool }: { pool: MoveTargetPool }): JSX.Element {
  const [info0, info1] = useCurrencyInfos(pool.currencyIds)
  // Base first, as the source position (and the rest of the app) shows a pair.
  const reversed = !!info0 && !!info1 && shouldReverseForWaterfall(info0.currency, info1.currency)
  const [base, quote] = reversed ? [info1, info0] : [info0, info1]
  const pair = base && quote ? `${base.currency.symbol} / ${quote.currency.symbol}` : '…'

  return (
    <Flex row gap="$gap16" alignItems="flex-start">
      <SplitLogo inputCurrencyInfo={base} outputCurrencyInfo={quote} size={LOGO_SIZE} chainId={pool.chainId} />
      <Flex gap="$spacing2">
        <Flex row alignItems="center" gap="$gap12" flexWrap="wrap">
          <Text tag="a" href={getPoolDetailsURL(pool.poolId, pool.chainId)} textDecorationLine="none">
            <Text variant="subheading1">{pair}</Text>
          </Text>
          <Flex row gap={2} alignItems="center">
            <LiquidityPositionInfoBadges
              size="small"
              version={pool.version}
              chainId={pool.chainId}
              feeTier={{ feeAmount: pool.fee, tickSpacing: pool.tickSpacing, isDynamic: false }}
            />
          </Flex>
        </Flex>
        <Text variant="body3" color="$neutral2">
          {getChainInfo(pool.chainId).label}
        </Text>
      </Flex>
    </Flex>
  )
}

/** The move at a glance: the source position, an arrow, and the pool it goes into. */
export function MoveRoute({
  positionInfo,
  target,
}: {
  positionInfo: PositionInfo
  target: MoveTargetPool
}): JSX.Element {
  return (
    <Flex row alignItems="center" gap="$gap16" flexWrap="wrap">
      <LiquidityPositionInfo positionInfo={positionInfo} />
      <ArrowRight size="$icon.24" color="$neutral2" />
      <TargetPool pool={target} />
    </Flex>
  )
}
