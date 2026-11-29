import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { Currency } from '@uniswap/sdk-core'
import { UniverseChainId } from '@universe/chains'
import JSBI from 'jsbi'
import { useEffect, useMemo } from 'react'
import { currencyId } from 'uniswap/src/utils/currencyId'
import { ReactQueryCacheKey } from 'utilities/src/reactQuery/cache'
import { persistableQueryOptions } from 'utilities/src/reactQuery/persistableQueryOptions'
import { calculateTokensLocked } from '~/features/Liquidity/charts/LiquidityChart/utils/calculateTokensLocked'
import { getTickDataFingerprint } from '~/features/Liquidity/charts/LiquidityRangeInput/tickDataFingerprint'
import { ChartEntry } from '~/features/Liquidity/charts/LiquidityRangeInput/types'
import { type LivePoolOverride, usePoolActiveLiquidity } from '~/features/Liquidity/hooks/usePoolTickData'
import { TickProcessed } from '~/features/Liquidity/utils/computeSurroundingTicks'
import { V2Reserves } from '~/features/Liquidity/utils/v2SyntheticTicks'
import { PositionField } from '~/types/position'

/**
 * Currency A and B should be sorted to get accurate data, but you can pass invertPrices = true
 * to get inverted prices.
 */
// How long a live depth entry stays cached after the tick moves on (see useDensityChartData).
const LIVE_DENSITY_GC_MS = 30_000

export function useDensityChartData({
  poolId,
  sdkCurrencies,
  feeAmount,
  priceInverted,
  version,
  chainId,
  tickSpacing,
  hooks,
  skip,
  v2Reserves,
  livePool,
}: {
  poolId?: string
  sdkCurrencies: { [field in PositionField]: Maybe<Currency> }
  feeAmount?: number
  priceInverted?: boolean
  version: ProtocolVersion
  chainId?: UniverseChainId
  tickSpacing?: number
  hooks?: string
  skip?: boolean
  v2Reserves?: V2Reserves
  /** The pool's current state from the chain (see usePoolActiveLiquidity). */
  livePool?: LivePoolOverride
}) {
  const { isLoading, error, data, activeTick, liquidity, sqrtPriceX96 } = usePoolActiveLiquidity({
    sdkCurrencies,
    version,
    poolId,
    feeAmount,
    chainId,
    tickSpacing,
    hooks,
    skip,
    v2Reserves,
    livePool,
  })

  const fetcher = async () => {
    if (!sdkCurrencies.TOKEN0 || !sdkCurrencies.TOKEN1 || feeAmount === undefined || !tickSpacing) {
      return null
    }

    if (!data || activeTick === undefined || !liquidity) {
      return null
    }

    const newData: ChartEntry[] = []

    for (let i = 0; i < data.length; i++) {
      const t: TickProcessed = data[i]

      const price0 = priceInverted ? t.sdkPrice.invert().toSignificant(8) : t.sdkPrice.toSignificant(8)

      const { amount0Locked, amount1Locked } = calculateTokensLocked({
        token0: sdkCurrencies.TOKEN0,
        token1: sdkCurrencies.TOKEN1,
        tickSpacing,
        currentTick: activeTick,
        nextTick: data[i + 1]?.tick,
        amount: JSBI.BigInt(t.liquidityActive.toString()),
        tick: t,
        sqrtPriceX96,
      })

      const chartEntry = {
        liquidityActive: parseFloat(t.liquidityActive.toString()),
        liquidityNet: parseFloat(t.liquidityNet.toString()),
        price0: parseFloat(price0),
        tick: t.tick,
        amount0Locked: priceInverted ? amount0Locked : amount1Locked,
        amount1Locked: priceInverted ? amount1Locked : amount0Locked,
      }

      newData.push(chartEntry)
    }

    return newData
  }

  // react-query hashes the key on every render, and the processed ticks are thousands of entries of
  // JSBIs and SDK Prices, so keying on them directly cost ~0.5s per interaction on a deep pool. The key
  // carries a fingerprint computed once per tick set instead, plus the pool state the formatter reads.
  const dataFingerprint = useMemo(() => (data ? getTickDataFingerprint(data) : undefined), [data])

  const queryKey = [
    ReactQueryCacheKey.DensityChartData,
    poolId,
    sdkCurrencies.TOKEN0 ? currencyId(sdkCurrencies.TOKEN0) : undefined,
    sdkCurrencies.TOKEN1 ? currencyId(sdkCurrencies.TOKEN1) : undefined,
    feeAmount,
    priceInverted,
    version,
    chainId,
    tickSpacing,
    activeTick,
    liquidity?.toString(),
    // From a live pool the exact price moves with nearly every swap; the bars only need recomputing when the tick
    // (or the active liquidity) changes, so the price stays out of the key there.
    livePool ? undefined : sqrtPriceX96?.toString(),
    dataFingerprint,
  ]
  // With a live pool the key moves with the price; keep showing the same pool's bars while the new ones are computed,
  // so they don't blink out. Another pool's never stand in.
  const placeholderData = (
    previous: ChartEntry[] | null | undefined,
    previousQuery?: { queryKey: readonly unknown[] },
  ): ChartEntry[] | null | undefined => (previousQuery?.queryKey[1] === poolId ? previous : undefined)
  // Depth entries restored from disk (saved by earlier visits, for any pool) are thousands of points each, re-saved on
  // every visit, so they never expire for a regular user. Idle ones are cheap to rebuild: drop them once on a live page.
  const queryClient = useQueryClient()
  const isLive = livePool !== undefined
  useEffect(() => {
    if (isLive) {
      queryClient.removeQueries({ queryKey: [ReactQueryCacheKey.DensityChartData], type: 'inactive' })
    }
  }, [isLive, queryClient])

  const { data: formattedData } = useQuery(
    livePool
      ? // Live: a new entry per tick, each thousands of points. Kept only briefly once replaced, and never written to
        // disk (the persisted cache is rewritten whole on every change): it's rebuilt from the live pool anyway.
        { queryKey, queryFn: fetcher, placeholderData, gcTime: LIVE_DENSITY_GC_MS }
      : persistableQueryOptions({ queryKey, queryFn: fetcher, placeholderData }),
  )

  return useMemo(() => {
    return {
      isLoading: isLoading || (Boolean(data) && !formattedData),
      error,
      formattedData: isLoading || !formattedData ? undefined : formattedData,
    }
  }, [data, error, formattedData, isLoading])
}
