import { useQueries } from '@tanstack/react-query'
import { ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { CHAIN_TO_ADDRESSES_MAP } from '@uniswap/sdk-core'
import { assume0xAddress, type PublicClient, v3PoolStateAbi } from '@universe/chains'
import { isValidHexString } from '@universe/encoding'
import { useCallback, useMemo } from 'react'
import type { PositionInfo } from 'uniswap/src/features/positions/types'
import { useConfig } from 'wagmi'
import { getPublicClient } from 'wagmi/actions'
import { V4_STATE_VIEW_ABI } from '~/features/Liquidity/hooks/v4PositionHistory'
import { applyLivePoolState, type LivePoolState } from '~/pages/Positions/useLivePositionInfo'

// The list refreshes less eagerly than a single position's page; one read per pool covers all its positions.
const LIST_POOL_REFETCH_MS = 15_000
const STABLECOIN_SYMBOLS = ['USDC', 'USDT', 'DAI', 'BUSD', 'FRAX', 'LUSD']

type PoolRef = { key: string; chainId: number; poolId: string; version: ProtocolVersion }

const poolKey = (position: PositionInfo): string => `${position.chainId}:${position.version}:${position.poolId}`

async function readPool(client: PublicClient, pool: PoolRef): Promise<LivePoolState> {
  if (pool.version === ProtocolVersion.V3) {
    const address = assume0xAddress(pool.poolId)
    if (!address) {
      throw new Error(`bad pool address ${pool.poolId}`)
    }
    const [slot0, liquidity] = await Promise.all([
      client.readContract({ address, abi: v3PoolStateAbi, functionName: 'slot0' }),
      client.readContract({ address, abi: v3PoolStateAbi, functionName: 'liquidity' }),
    ])
    return { sqrtPriceX96: slot0[0], tick: slot0[1], liquidity, updatedAt: Date.now() }
  }
  const stateView = assume0xAddress(
    CHAIN_TO_ADDRESSES_MAP[pool.chainId as keyof typeof CHAIN_TO_ADDRESSES_MAP]?.v4StateView,
  )
  if (!stateView || !isValidHexString(pool.poolId)) {
    throw new Error(`no v4 state view on chain ${pool.chainId}`)
  }
  const [slot0, liquidity] = await Promise.all([
    client.readContract({ address: stateView, abi: V4_STATE_VIEW_ABI, functionName: 'getSlot0', args: [pool.poolId] }),
    client.readContract({
      address: stateView,
      abi: V4_STATE_VIEW_ABI,
      functionName: 'getLiquidity',
      args: [pool.poolId],
    }),
  ])
  return { sqrtPriceX96: slot0[0], tick: slot0[1], liquidity, updatedAt: Date.now() }
}

/**
 * The position's USD value at the live amounts: a pair with a stablecoin priced from its own pool (the stablecoin as
 * $1, like the position page), anything else at the backend's token prices; undefined parts keep the backend's value.
 */
function liveValueUsd(position: PositionInfo): number | undefined {
  const amount0 = Number(position.currency0Amount.toExact())
  const amount1 = Number(position.currency1Amount.toExact())
  const pool = position.poolOrPair
  if (pool && position.version !== ProtocolVersion.V2) {
    const price0In1 = Number(pool.token0Price.toSignificant(12))
    if (STABLECOIN_SYMBOLS.includes(position.currency1Amount.currency.symbol ?? '')) {
      return amount0 * price0In1 + amount1
    }
    if (STABLECOIN_SYMBOLS.includes(position.currency0Amount.currency.symbol ?? '')) {
      return amount0 + amount1 / price0In1
    }
  }
  const { token0PriceUsd, token1PriceUsd } = position
  return token0PriceUsd === undefined || token1PriceUsd === undefined
    ? position.totalValueUsd
    : amount0 * token0PriceUsd + amount1 * token1PriceUsd
}

/**
 * The backend's position list with each pool's price read from the chain instead of its snapshot, which can lag far
 * behind: the range status, the token amounts and the value follow the pool. Positions whose pool hasn't been read
 * yet (or can't be, e.g. V2) pass through unchanged.
 */
export function useLivePositionsList(positions: PositionInfo[]): PositionInfo[] {
  const config = useConfig()
  const pools = useMemo(() => {
    const unique = new Map<string, PoolRef>()
    for (const position of positions) {
      if (position.version === ProtocolVersion.V3 || position.version === ProtocolVersion.V4) {
        unique.set(poolKey(position), {
          key: poolKey(position),
          chainId: position.chainId,
          poolId: position.poolId,
          version: position.version,
        })
      }
    }
    return [...unique.values()]
  }, [positions])

  // Stable across renders, so React Query re-runs it only when a pool's result changes.
  const combineByPool = useCallback(
    (results: { data?: LivePoolState }[]): Map<string, LivePoolState> => {
      const byPool = new Map<string, LivePoolState>()
      pools.forEach((pool, index) => {
        const data = results[index]?.data
        if (data) {
          byPool.set(pool.key, data)
        }
      })
      return byPool
    },
    [pools],
  )
  // Combined into one map of pool → live state; React Query keeps it the same object while no pool's data changed.
  const liveByPool = useQueries({
    queries: pools.map((pool) => ({
      queryKey: ['livePoolState', pool.key],
      queryFn: () =>
        readPool(getPublicClient(config, { chainId: pool.chainId as never }) as unknown as PublicClient, pool),
      refetchInterval: LIST_POOL_REFETCH_MS,
      retry: 4,
    })),
    combine: combineByPool,
  })

  return useMemo(
    () =>
      positions.map((position) => {
        const live = liveByPool.get(poolKey(position))
        if (!live) {
          return position
        }
        const updated = applyLivePoolState(position, live)
        return { ...updated, totalValueUsd: liveValueUsd(updated) }
      }),
    [positions, liveByPool],
  )
}
