import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { CHAIN_TO_ADDRESSES_MAP } from '@uniswap/sdk-core'
import { assume0xAddress, type EVMUniverseChainId, type PublicClient, v3PoolStateAbi } from '@universe/chains'
import { isValidHexString } from '@universe/encoding'
import { usePublicClient } from 'wagmi'
import { V4_STATE_VIEW_ABI } from '~/features/Liquidity/hooks/v4PositionHistory'
import {
  appendSwaps,
  type BlockAnchor,
  type PoolSwapsState,
  SWAP_HISTORY_SECONDS,
  type SwapLog,
} from '~/features/Liquidity/PoolSwaps/poolSwaps'

// Same cadence as the live pool price (useLivePositionInfo): a few new blocks per read.
const SWAPS_REFETCH_MS = 4000
// Blocks sampled to measure the chain's block time, which sizes the history window.
const BLOCK_TIME_SAMPLE = 100

const V3_SWAP_EVENT = {
  type: 'event',
  name: 'Swap',
  inputs: [
    { indexed: true, name: 'sender', type: 'address' },
    { indexed: true, name: 'recipient', type: 'address' },
    { indexed: false, name: 'amount0', type: 'int256' },
    { indexed: false, name: 'amount1', type: 'int256' },
    { indexed: false, name: 'sqrtPriceX96', type: 'uint160' },
    { indexed: false, name: 'liquidity', type: 'uint128' },
    { indexed: false, name: 'tick', type: 'int24' },
  ],
} as const

// V4 pools all log swaps on the pool manager, keyed by pool id; amounts are the trader's side and each swap carries its
// fee (in millionths), which can vary.
const V4_SWAP_EVENT = {
  type: 'event',
  name: 'Swap',
  inputs: [
    { indexed: true, name: 'id', type: 'bytes32' },
    { indexed: true, name: 'sender', type: 'address' },
    { indexed: false, name: 'amount0', type: 'int128' },
    { indexed: false, name: 'amount1', type: 'int128' },
    { indexed: false, name: 'sqrtPriceX96', type: 'uint160' },
    { indexed: false, name: 'liquidity', type: 'uint128' },
    { indexed: false, name: 'tick', type: 'int24' },
    { indexed: false, name: 'fee', type: 'uint24' },
  ],
} as const

/** Where a pool's swaps are read: a V3 pool's own contract, or a V4 pool's id on its chain's pool manager. */
type SwapSource =
  | { version: ProtocolVersion.V3; poolAddress: `0x${string}` }
  | { version: ProtocolVersion.V4; poolId: `0x${string}`; poolManager: `0x${string}`; stateView: `0x${string}` }

function getSwapSource({
  chainId,
  poolAddress,
  version,
}: {
  chainId: EVMUniverseChainId | undefined
  poolAddress: string | undefined
  version: ProtocolVersion | undefined
}): SwapSource | undefined {
  if (!chainId || !poolAddress) {
    return undefined
  }
  if (version === ProtocolVersion.V4) {
    const addresses =
      chainId in CHAIN_TO_ADDRESSES_MAP
        ? CHAIN_TO_ADDRESSES_MAP[Number(chainId) as keyof typeof CHAIN_TO_ADDRESSES_MAP]
        : undefined
    const poolManager = assume0xAddress(addresses?.v4PoolManagerAddress)
    const stateView = assume0xAddress(addresses?.v4StateView)
    return poolManager && stateView && isValidHexString(poolAddress)
      ? { version, poolId: poolAddress, poolManager, stateView }
      : undefined
  }
  const address = assume0xAddress(poolAddress)
  return address ? { version: ProtocolVersion.V3, poolAddress: address } : undefined
}

/** The protocol's cut, read when the window starts: V3's slot0.feeProtocol or V4's slot0.protocolFee. */
async function readProtocolFee(
  client: PublicClient,
  source: SwapSource,
): Promise<Pick<PoolSwapsState, 'feeProtocol' | 'v4ProtocolFee'>> {
  if (source.version === ProtocolVersion.V4) {
    const slot0 = await client.readContract({
      address: source.stateView,
      abi: V4_STATE_VIEW_ABI,
      functionName: 'getSlot0',
      args: [source.poolId],
    })
    return { v4ProtocolFee: Number(slot0[2]) }
  }
  const slot0 = await client.readContract({ address: source.poolAddress, abi: v3PoolStateAbi, functionName: 'slot0' })
  // slot0's sixth field: the protocol's cut of swap fees (see lpShareOfFee).
  return { feeProtocol: Number(slot0[5]) }
}

/** The swaps logged in [fromBlock, toBlock], amounts on the pool's side whichever version logged them. */
async function readSwapLogs({
  client,
  source,
  fromBlock,
  toBlock,
}: {
  client: PublicClient
  source: SwapSource
  fromBlock: bigint
  toBlock: bigint
}): Promise<SwapLog[]> {
  if (source.version === ProtocolVersion.V4) {
    const logs = await client.getLogs({
      address: source.poolManager,
      event: V4_SWAP_EVENT,
      args: { id: source.poolId },
      fromBlock,
      toBlock,
      strict: true,
    })
    return logs.map((log) => ({
      blockNumber: Number(log.blockNumber),
      logIndex: log.logIndex,
      txHash: log.transactionHash,
      amount0: -log.args.amount0,
      amount1: -log.args.amount1,
      sqrtPriceX96: log.args.sqrtPriceX96,
      feeRate: log.args.fee / 1_000_000,
    }))
  }
  const logs = await client.getLogs({
    address: source.poolAddress,
    event: V3_SWAP_EVENT,
    fromBlock,
    toBlock,
    strict: true,
  })
  return logs.map((log) => ({
    blockNumber: Number(log.blockNumber),
    logIndex: log.logIndex,
    txHash: log.transactionHash,
    amount0: log.args.amount0,
    amount1: log.args.amount1,
    sqrtPriceX96: log.args.sqrtPriceX96,
  }))
}

/** A fresh window: the last SWAP_HISTORY_SECONDS of blocks, nothing read yet. */
async function startWindow({
  client,
  source,
  latest,
}: {
  client: PublicClient
  source: SwapSource
  latest: BlockAnchor
}): Promise<PoolSwapsState> {
  const [sample, protocolFee] = await Promise.all([
    client.getBlock({ blockNumber: BigInt(latest.number - BLOCK_TIME_SAMPLE) }),
    readProtocolFee(client, source),
  ])
  const secondsPerBlock = Math.max((latest.timestamp - Number(sample.timestamp)) / BLOCK_TIME_SAMPLE, 0.05)
  const windowBlocks = Math.ceil(SWAP_HISTORY_SECONDS / secondsPerBlock)
  return {
    swaps: [],
    lastBlock: { number: latest.number - windowBlocks, timestamp: latest.timestamp - windowBlocks * secondsPerBlock },
    secondsPerBlock,
    ...protocolFee,
  }
}

/** Reads the swaps since the previous read: the whole window the first time, then only the newest blocks. */
async function readNewSwaps({
  client,
  source,
  previous,
}: {
  client: PublicClient
  source: SwapSource
  previous: PoolSwapsState | undefined
}): Promise<PoolSwapsState> {
  const block = await client.getBlock()
  const latest = { number: Number(block.number), timestamp: Number(block.timestamp) }
  // Back after a long pause (a hidden tab doesn't poll), the gap would be more than the window: start over instead.
  const isStale =
    !previous || latest.number - previous.lastBlock.number > SWAP_HISTORY_SECONDS / previous.secondsPerBlock
  const state = isStale ? await startWindow({ client, source, latest }) : previous
  if (latest.number <= state.lastBlock.number) {
    return state
  }
  const logs = await readSwapLogs({
    client,
    source,
    fromBlock: BigInt(state.lastBlock.number + 1),
    toBlock: BigInt(latest.number),
  })
  return appendSwaps({ state, scannedTo: latest, logs })
}

/**
 * A V3 pool's recent swaps, read from the chain: the last 15 minutes on load, then each new block's as it comes.
 * Kept in memory only (the query cache), never stored.
 */
export function usePoolSwaps({
  chainId,
  poolAddress,
  version,
  enabled = true,
}: {
  chainId: EVMUniverseChainId | undefined
  /** A V3 pool's address, or a V4 pool's id. */
  poolAddress: string | undefined
  version: ProtocolVersion | undefined
  enabled?: boolean
}): {
  state: PoolSwapsState | undefined
  isLoading: boolean
  error: Error | null
  /** When the last read succeeded (ms since epoch), 0 before the first; changes on every read, new swaps or not. */
  updatedAt: number
} {
  // wagmi types each client by its configured chain; the reads here only use the chain-agnostic surface.
  const client = usePublicClient({ chainId }) as PublicClient | undefined
  const queryClient = useQueryClient()
  const source = getSwapSource({ chainId, poolAddress, version })
  const queryKey = ['poolSwaps', chainId, version, poolAddress] as const

  const { data, isLoading, error, dataUpdatedAt } = useQuery({
    queryKey,
    queryFn: async (): Promise<PoolSwapsState> => {
      if (!client || !source) {
        throw new Error('pool swaps read is not ready')
      }
      // Each read extends the previous one, which the query cache holds.
      return readNewSwaps({ client, source, previous: queryClient.getQueryData<PoolSwapsState>(queryKey) })
    },
    enabled: enabled && !!client && !!source,
    refetchInterval: SWAPS_REFETCH_MS,
    // The RPC gateway answers 401 until the session is initialized, which can be after this first runs.
    retry: 8,
    retryDelay: (attempt: number) => Math.min(1000 * 2 ** attempt, 8000),
  })
  return { state: data, isLoading, error, updatedAt: dataUpdatedAt }
}
