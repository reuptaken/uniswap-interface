import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { NONFUNGIBLE_POSITION_MANAGER_ADDRESSES } from '@uniswap/sdk-core'
import { assume0xAddress, type EVMUniverseChainId, type PublicClient, v3PoolStateAbi } from '@universe/chains'
import { useMemo } from 'react'
import { ZERO_ADDRESS } from 'uniswap/src/constants/misc'
import { persistableQueryOptions } from 'utilities/src/reactQuery/persistableQueryOptions'
import { useConfig, usePublicClient } from 'wagmi'
import { getPublicClient } from 'wagmi/actions'
import { fetchV4MintData, type PositionState } from '~/features/Liquidity/hooks/v4PositionHistory'

export interface PositionEvent {
  type: 'mint' | 'increase' | 'decrease' | 'collect' | 'decrease_collect' | 'burn'
  timestamp: number
  txHash: string
  /** What the history line shows. */
  amount0: bigint
  amount1: bigint
  /** Principal put in here (mint, increase), valued at this event's price (see sqrtPriceX96). */
  deposited?: readonly [bigint, bigint]
  /** Principal taken out of the position here (a removal), valued at this event's price. */
  withdrawn?: readonly [bigint, bigint]
  /** Fees paid out here (collects, removals; V4 increases pay them out too), income valued at the market price. */
  fees?: readonly [bigint, bigint]
  /** The pool price just before the event (end of the previous block): what it was worth then. */
  sqrtPriceX96?: bigint
}

export interface MintData {
  timestamp: number | undefined
  totalDeposited0: bigint | undefined
  totalDeposited1: bigint | undefined
  totalCollected0: bigint | undefined
  totalCollected1: bigint | undefined
  /** Principal removed via DecreaseLiquidity; it leaves through Collect, so collected minus this is fees. */
  totalWithdrawn0: bigint | undefined
  totalWithdrawn1: bigint | undefined
  events: PositionEvent[]
  /** V4: the blocks where the position changed and its state after the last one, to resume the search from. */
  v4Scan?: { changeBlocks: bigint[]; lastState: PositionState }
  /** A saved history being checked for newer changes: what's derived from it may still change. */
  isRefreshing?: boolean
}

const LIQUIDITY_CHANGE_INPUTS = [
  { indexed: true, name: 'tokenId', type: 'uint256' },
  { indexed: false, name: 'liquidity', type: 'uint128' },
  { indexed: false, name: 'amount0', type: 'uint256' },
  { indexed: false, name: 'amount1', type: 'uint256' },
] as const

const TRANSFER_EVENT = {
  type: 'event',
  name: 'Transfer',
  inputs: [
    { indexed: true, name: 'from', type: 'address' },
    { indexed: true, name: 'to', type: 'address' },
    { indexed: true, name: 'tokenId', type: 'uint256' },
  ],
} as const
const INCREASE_LIQUIDITY_EVENT = { type: 'event', name: 'IncreaseLiquidity', inputs: LIQUIDITY_CHANGE_INPUTS } as const
const DECREASE_LIQUIDITY_EVENT = { type: 'event', name: 'DecreaseLiquidity', inputs: LIQUIDITY_CHANGE_INPUTS } as const
const COLLECT_EVENT = {
  type: 'event',
  name: 'Collect',
  inputs: [
    { indexed: true, name: 'tokenId', type: 'uint256' },
    { indexed: false, name: 'recipient', type: 'address' },
    { indexed: false, name: 'amount0', type: 'uint256' },
    { indexed: false, name: 'amount1', type: 'uint256' },
  ],
} as const

const EMPTY_MINT_DATA: MintData = {
  timestamp: undefined,
  totalDeposited0: undefined,
  totalDeposited1: undefined,
  totalCollected0: undefined,
  totalCollected1: undefined,
  totalWithdrawn0: undefined,
  totalWithdrawn1: undefined,
  events: [],
}

async function fetchMintData({
  client,
  managerAddress,
  tokenId,
  poolAddress,
}: {
  client: PublicClient
  managerAddress: string
  tokenId: string
  /** The position's pool: with it, each event carries the pool price at the time. */
  poolAddress?: string
}): Promise<MintData> {
  const tokenIdBigInt = BigInt(tokenId)
  const logFilter = {
    address: assume0xAddress(managerAddress),
    fromBlock: 0n,
    toBlock: 'latest',
    strict: true,
  } as const

  const [mintTransfers, burnTransfers, increaseEvents, decreaseEvents, collectEvents] = await Promise.all([
    client.getLogs({
      ...logFilter,
      event: TRANSFER_EVENT,
      args: { from: assume0xAddress(ZERO_ADDRESS), tokenId: tokenIdBigInt },
    }),
    client.getLogs({
      ...logFilter,
      event: TRANSFER_EVENT,
      args: { to: assume0xAddress(ZERO_ADDRESS), tokenId: tokenIdBigInt },
    }),
    client.getLogs({ ...logFilter, event: INCREASE_LIQUIDITY_EVENT, args: { tokenId: tokenIdBigInt } }),
    client.getLogs({ ...logFilter, event: DECREASE_LIQUIDITY_EVENT, args: { tokenId: tokenIdBigInt } }),
    client.getLogs({ ...logFilter, event: COLLECT_EVENT, args: { tokenId: tokenIdBigInt } }),
  ])

  const rawEvents = [
    ...mintTransfers.map((ev) => ({ type: 'mint' as const, log: ev, amount0: 0n, amount1: 0n })),
    ...burnTransfers.map((ev) => ({ type: 'burn' as const, log: ev, amount0: 0n, amount1: 0n })),
    ...increaseEvents.map((ev) => ({ type: 'increase' as const, log: ev, ...ev.args })),
    ...decreaseEvents.map((ev) => ({ type: 'decrease' as const, log: ev, ...ev.args })),
    ...collectEvents.map((ev) => ({ type: 'collect' as const, log: ev, ...ev.args })),
  ]

  const uniqueBlocks = [...new Set(rawEvents.map((e) => e.log.blockNumber))]
  const blocks = await Promise.all(uniqueBlocks.map((blockNumber) => client.getBlock({ blockNumber })))
  const blockTimestamps = new Map(blocks.map((block) => [block.number, Number(block.timestamp)]))

  // The pool price at the end of each event's previous block, to value what moved at the time.
  const pool = assume0xAddress(poolAddress)
  const blockPrices = new Map<bigint, bigint>()
  if (pool) {
    await Promise.all(
      uniqueBlocks.map(async (blockNumber) => {
        const slot0 = await client
          .readContract({ address: pool, abi: v3PoolStateAbi, functionName: 'slot0', blockNumber: blockNumber - 1n })
          .catch(() => undefined)
        if (slot0) {
          blockPrices.set(blockNumber, slot0[0])
        }
      }),
    )
  }

  const events: PositionEvent[] = rawEvents
    .map((raw) => ({
      type: raw.type,
      timestamp: blockTimestamps.get(raw.log.blockNumber) ?? 0,
      txHash: raw.log.transactionHash,
      amount0: raw.amount0,
      amount1: raw.amount1,
      sqrtPriceX96: blockPrices.get(raw.log.blockNumber),
    }))
    .sort((a, b) => a.timestamp - b.timestamp || a.type.localeCompare(b.type))

  // Mint + IncreaseLiquidity shows as a mint with amounts; DecreaseLiquidity + Collect shows as one line.
  const mintTxHashes = new Set(events.filter((e) => e.type === 'mint').map((e) => e.txHash))
  const decreaseTxHashes = new Set(events.filter((e) => e.type === 'decrease').map((e) => e.txHash))
  const mergedEvents: PositionEvent[] = []

  for (const ev of events) {
    if (ev.type === 'mint') {
      const matchingIncrease = events.find((e) => e.type === 'increase' && e.txHash === ev.txHash)
      mergedEvents.push({
        ...ev,
        amount0: matchingIncrease?.amount0 ?? 0n,
        amount1: matchingIncrease?.amount1 ?? 0n,
      })
    } else if (ev.type === 'increase' && mintTxHashes.has(ev.txHash)) {
      continue
    } else if (ev.type === 'decrease') {
      const matchingCollect = events.find((e) => e.type === 'collect' && e.txHash === ev.txHash)
      mergedEvents.push(
        matchingCollect
          ? {
              type: 'decrease_collect',
              timestamp: ev.timestamp,
              txHash: ev.txHash,
              amount0: matchingCollect.amount0,
              amount1: matchingCollect.amount1,
              // Same transaction, same block: the decrease's price is the collect's.
              sqrtPriceX96: ev.sqrtPriceX96,
              // The principal removed; whatever the collect paid beyond it (and beyond earlier uncollected
              // principal) is fees, worked out below.
              withdrawn: [ev.amount0, ev.amount1] as const,
            }
          : ev,
      )
    } else if (ev.type === 'collect' && decreaseTxHashes.has(ev.txHash)) {
      continue
    } else {
      mergedEvents.push(ev)
    }
  }

  // What each line put in or took out. A decrease takes principal out of the position at its own price; it reaches the
  // owner with a collect (the same transaction or later), and whatever a collect pays beyond the principal still
  // waiting is fees.
  let pending0 = 0n
  let pending1 = 0n
  const positive = (value: bigint): bigint => (value > 0n ? value : 0n)
  const flows = mergedEvents.map((ev): PositionEvent => {
    if (ev.type === 'mint' || ev.type === 'increase') {
      return { ...ev, deposited: [ev.amount0, ev.amount1] as const }
    }
    if (ev.type === 'decrease') {
      pending0 += ev.amount0
      pending1 += ev.amount1
      return { ...ev, withdrawn: [ev.amount0, ev.amount1] as const }
    }
    if (ev.type === 'collect' || ev.type === 'decrease_collect') {
      const [principal0, principal1] = ev.withdrawn ?? [0n, 0n]
      const fees = [positive(ev.amount0 - principal0 - pending0), positive(ev.amount1 - principal1 - pending1)] as const
      pending0 = 0n
      pending1 = 0n
      return { ...ev, fees }
    }
    return ev
  })

  return {
    timestamp: mergedEvents[0]?.timestamp,
    totalDeposited0: increaseEvents.reduce((sum, ev) => sum + ev.args.amount0, 0n),
    totalDeposited1: increaseEvents.reduce((sum, ev) => sum + ev.args.amount1, 0n),
    totalCollected0: collectEvents.reduce((sum, ev) => sum + ev.args.amount0, 0n),
    totalCollected1: collectEvents.reduce((sum, ev) => sum + ev.args.amount1, 0n),
    totalWithdrawn0: decreaseEvents.reduce((sum, ev) => sum + ev.args.amount0, 0n),
    totalWithdrawn1: decreaseEvents.reduce((sum, ev) => sum + ev.args.amount1, 0n),
    events: flows,
  }
}

function mintDataQueryOptions({
  client,
  chainId,
  tokenId,
  poolAddress,
  enabled,
}: {
  // wagmi types each client by its configured chain; the log reads only use the chain-agnostic surface.
  client: unknown
  chainId: EVMUniverseChainId | undefined
  tokenId: string | undefined
  poolAddress?: string
  enabled: boolean
}) {
  const managerAddress = chainId ? NONFUNGIBLE_POSITION_MANAGER_ADDRESSES[chainId] : undefined
  return {
    queryKey: ['positionMintData', chainId, tokenId, poolAddress],
    queryFn: () =>
      fetchMintData({
        client: client as PublicClient,
        managerAddress: managerAddress as string,
        tokenId: tokenId as string,
        poolAddress,
      }),
    enabled: enabled && !!client && !!managerAddress && !!tokenId,
    // The RPC gateway answers 401 until the session is initialized, which can be after this first runs.
    retry: 8,
    retryDelay: (attempt: number) => Math.min(1000 * 2 ** attempt, 8000),
    staleTime: 60_000,
    // Saved in the browser: a reload shows the last history at once (marked as refreshing) while it's re-read.
    meta: { persist: true },
  }
}

/** Where a v4 position lives: its history is read from pool state, which is keyed by these (v4PositionHistory). */
export interface V4PositionKey {
  poolId: string
  tickLower: number
  tickUpper: number
}

export function usePositionMintData({
  chainId,
  tokenId,
  version,
  v4,
  v3PoolAddress,
  enabled = true,
}: {
  chainId: EVMUniverseChainId | undefined
  tokenId: string | undefined
  version: ProtocolVersion | undefined
  v4?: V4PositionKey
  /** A V3 position's pool, so its events carry the price at the time (for profit in dollars). */
  v3PoolAddress?: string
  enabled?: boolean
}): MintData {
  const client = usePublicClient({ chainId })
  const queryClient = useQueryClient()
  const { data: v3Data, isFetching: v3Fetching } = useQuery(
    mintDataQueryOptions({
      client,
      chainId,
      tokenId,
      poolAddress: v3PoolAddress,
      enabled: enabled && version === ProtocolVersion.V3,
    }),
  )
  const v4QueryKey = ['positionMintDataV4', chainId, tokenId, v4?.poolId, v4?.tickLower, v4?.tickUpper] as const
  const { data: v4Data, isFetching: v4Fetching } = useQuery(
    persistableQueryOptions({
      queryKey: v4QueryKey,
      queryFn: () =>
        fetchV4MintData({
          // The saved history: only changes after its last one are searched for.
          previous: queryClient.getQueryData<MintData>(v4QueryKey),
          client: client as unknown as PublicClient,
          chainId: chainId as EVMUniverseChainId,
          tokenId: tokenId as string,
          poolId: (v4 as V4PositionKey).poolId,
          tickLower: (v4 as V4PositionKey).tickLower,
          tickUpper: (v4 as V4PositionKey).tickUpper,
        }),
      enabled: enabled && version === ProtocolVersion.V4 && !!client && !!chainId && !!tokenId && !!v4,
      // A few dozen reads at past blocks; the history only grows when the position changes, which reloads the page.
      staleTime: 5 * 60_000,
      retry: 8,
      retryDelay: (attempt: number) => Math.min(1000 * 2 ** attempt, 8000),
    }),
  )
  const isV4 = version === ProtocolVersion.V4
  const data = isV4 ? v4Data : v3Data
  const isRefreshing = data !== undefined && (isV4 ? v4Fetching : v3Fetching)
  return useMemo(() => (data ? { ...data, isRefreshing } : EMPTY_MINT_DATA), [data, isRefreshing])
}

/** Same cache entries as usePositionMintData, so a list and its rows share one fetch per position. */
export function usePositionsMintData(
  positions: readonly { chainId: EVMUniverseChainId; tokenId: string }[],
): (MintData | undefined)[] {
  const config = useConfig()
  const results = useQueries({
    queries: positions.map(({ chainId, tokenId }) =>
      mintDataQueryOptions({
        client: getPublicClient(config, { chainId }),
        chainId,
        tokenId,
        enabled: true,
      }),
    ),
  })
  return results.map((result) => result.data)
}
