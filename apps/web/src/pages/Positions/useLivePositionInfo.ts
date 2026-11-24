import { PositionStatus, ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { CHAIN_TO_ADDRESSES_MAP, CurrencyAmount, NONFUNGIBLE_POSITION_MANAGER_ADDRESSES } from '@uniswap/sdk-core'
import { Pool as V3Pool, Position as V3Position } from '@uniswap/v3-sdk'
import { Pool as V4Pool, Position as V4Position } from '@uniswap/v4-sdk'
import { v3PoolStateAbi } from '@universe/chains'
import { useMemo } from 'react'
import type { PositionInfo } from 'uniswap/src/features/positions/types'
import { useReadContracts } from 'wagmi'
import { assume0xAddress } from '~/chains'
import {
  feesBetween,
  V4_STATE_VIEW_ABI as V4_POSITION_STATE_ABI,
  v4PositionSalt,
} from '~/features/Liquidity/hooks/v4PositionHistory'

const LIVE_POOL_REFETCH_MS = 4000

const V4_STATE_VIEW_ABI = [
  {
    type: 'function',
    name: 'getSlot0',
    stateMutability: 'view',
    inputs: [{ name: 'poolId', type: 'bytes32' }],
    outputs: [
      { name: 'sqrtPriceX96', type: 'uint160' },
      { name: 'tick', type: 'int24' },
      { name: 'protocolFee', type: 'uint24' },
      { name: 'lpFee', type: 'uint24' },
    ],
  },
  {
    type: 'function',
    name: 'getLiquidity',
    stateMutability: 'view',
    inputs: [{ name: 'poolId', type: 'bytes32' }],
    outputs: [{ name: 'liquidity', type: 'uint128' }],
  },
] as const

type LiveFees = readonly [bigint, bigint]

const Q256 = 2n ** 256n
const wrap = (value: bigint): bigint => ((value % Q256) + Q256) % Q256

/**
 * A V3 position's claimable fees from plain state reads (the core's own maths): fee growth inside the range is the
 * pool's global growth less what accrued outside each edge, and the position is owed its liquidity times the growth
 * since its checkpoint, plus whatever the position manager already holds for it (tokensOwed, which also carries
 * withdrawn principal not yet collected). The same figures a collect would pay out, but batchable with the pool read.
 */
export function v3ClaimableFees({
  tickCurrent,
  tickLower,
  tickUpper,
  feeGrowthGlobal,
  lowerOutside,
  upperOutside,
  liquidity,
  insideLast,
  tokensOwed,
}: {
  tickCurrent: number
  tickLower: number
  tickUpper: number
  feeGrowthGlobal: readonly [bigint, bigint]
  lowerOutside: readonly [bigint, bigint]
  upperOutside: readonly [bigint, bigint]
  liquidity: bigint
  insideLast: readonly [bigint, bigint]
  tokensOwed: readonly [bigint, bigint]
}): LiveFees {
  const owed = (index: 0 | 1): bigint => {
    const global = feeGrowthGlobal[index]
    const below = tickCurrent >= tickLower ? lowerOutside[index] : wrap(global - lowerOutside[index])
    const above = tickCurrent < tickUpper ? upperOutside[index] : wrap(global - upperOutside[index])
    const inside = wrap(global - below - above)
    return tokensOwed[index] + feesBetween({ liquidity, from: insideLast[index], to: inside })
  }
  return [owed(0), owed(1)] as const
}

/** Swaps in the chain's fee amounts, re-pricing them with the backend's token prices like the backend itself does. */
export function applyLiveFees(info: PositionInfo, fees: LiveFees): PositionInfo {
  const fee0Amount = CurrencyAmount.fromRawAmount(info.currency0Amount.currency, fees[0].toString())
  const fee1Amount = CurrencyAmount.fromRawAmount(info.currency1Amount.currency, fees[1].toString())
  const token0UncollectedFeesUsd =
    info.token0PriceUsd !== undefined ? Number(fee0Amount.toExact()) * info.token0PriceUsd : undefined
  const token1UncollectedFeesUsd =
    info.token1PriceUsd !== undefined ? Number(fee1Amount.toExact()) * info.token1PriceUsd : undefined
  return {
    ...info,
    fee0Amount,
    fee1Amount,
    token0UncollectedFeesUsd,
    token1UncollectedFeesUsd,
    uncollectedFeesUsd:
      token0UncollectedFeesUsd !== undefined && token1UncollectedFeesUsd !== undefined
        ? token0UncollectedFeesUsd + token1UncollectedFeesUsd
        : info.uncollectedFeesUsd,
  }
}

// NonfungiblePositionManager.positions: the position's own state (liquidity, fee checkpoints, tokens owed).
const V3_POSITIONS_ABI = [
  {
    type: 'function',
    name: 'positions',
    stateMutability: 'view',
    inputs: [{ name: 'tokenId', type: 'uint256' }],
    outputs: [
      { name: 'nonce', type: 'uint96' },
      { name: 'operator', type: 'address' },
      { name: 'token0', type: 'address' },
      { name: 'token1', type: 'address' },
      { name: 'fee', type: 'uint24' },
      { name: 'tickLower', type: 'int24' },
      { name: 'tickUpper', type: 'int24' },
      { name: 'liquidity', type: 'uint128' },
      { name: 'feeGrowthInside0LastX128', type: 'uint256' },
      { name: 'feeGrowthInside1LastX128', type: 'uint256' },
      { name: 'tokensOwed0', type: 'uint128' },
      { name: 'tokensOwed1', type: 'uint128' },
    ],
  },
] as const
const V3_POSITION_LIQUIDITY_INDEX = 7
// StateView.getPositionInfo returns (liquidity, feeGrowthInside0LastX128, feeGrowthInside1LastX128).
const V4_POSITION_LIQUIDITY_INDEX = 0

export type LivePoolState = {
  sqrtPriceX96: bigint
  tick: number
  liquidity: bigint
  /** The position's own liquidity, so adds, removals and closing made anywhere show up without re-reading the backend. */
  positionLiquidity?: bigint
  /** The position's claimable fees, from the same batched read. */
  fees?: LiveFees
  updatedAt: number
}

type ContractRead = { result?: unknown; error?: Error | null }

/**
 * The batched read's results, in order: pool slot0, pool liquidity and the position itself, whose liquidity sits at
 * `positionLiquidityIndex` in its result (V3's `positions` tuple, V4's `getPositionInfo`).
 */
function decodeLivePoolRead({
  results,
  error,
  updatedAt,
  waitingMessage,
  positionLiquidityIndex,
}: {
  results: readonly ContractRead[] | undefined
  error: Error | null
  updatedAt: number
  waitingMessage: string
  positionLiquidityIndex: number
}): { live?: LivePoolState; error?: string } {
  const slot0 = results?.[0]?.result as readonly [bigint, number, ...unknown[]] | undefined
  const liquidity = results?.[1]?.result as bigint | undefined
  // A failed position read (e.g. a burned NFT) leaves the backend's liquidity in place rather than failing the pool read.
  const position = results?.[2]?.result as readonly unknown[] | undefined
  const positionLiquidity = position?.[positionLiquidityIndex] as bigint | undefined
  const readError = error ?? results?.[0]?.error ?? results?.[1]?.error
  const errorMessage = readError
    ? ((readError as { shortMessage?: string }).shortMessage ?? readError.message)
    : undefined
  if (!slot0 || liquidity === undefined) {
    return { error: errorMessage ?? waitingMessage }
  }
  return {
    live: { sqrtPriceX96: slot0[0], tick: slot0[1], liquidity, positionLiquidity, updatedAt },
    error: errorMessage,
  }
}

/** The contracts the live read talks to on the position's chain: V3's position manager, V4's and its state view. */
function liveReadContracts(chainId: number | undefined): {
  positionManager?: `0x${string}`
  v4PositionManager?: `0x${string}`
  stateView?: `0x${string}`
} {
  if (!chainId) {
    return {}
  }
  // Not every chain has an entry, whatever the map's type says.
  const addresses =
    chainId in CHAIN_TO_ADDRESSES_MAP
      ? CHAIN_TO_ADDRESSES_MAP[chainId as keyof typeof CHAIN_TO_ADDRESSES_MAP]
      : undefined
  return {
    positionManager: assume0xAddress(NONFUNGIBLE_POSITION_MANAGER_ADDRESSES[chainId]),
    v4PositionManager: assume0xAddress(addresses?.v4PositionManagerAddress),
    stateView: assume0xAddress(addresses?.v4StateView),
  }
}

function useLivePoolState(positionInfo: PositionInfo | undefined): { live?: LivePoolState; error?: string } {
  const { chainId, poolId, version, tickLower, tickUpper } = positionInfo ?? {}
  const tokenId = positionInfo && positionInfo.version !== ProtocolVersion.V2 ? positionInfo.tokenId : undefined
  const { positionManager, v4PositionManager, stateView } = liveReadContracts(chainId)
  const poolAddress = assume0xAddress(poolId)
  const isV3 = version === ProtocolVersion.V3 && !!poolAddress
  const isV4 = version === ProtocolVersion.V4 && !!poolAddress && !!stateView
  const query = { refetchInterval: LIVE_POOL_REFETCH_MS }
  // Placeholders for reads that stay disabled until the real values are known.
  const lower = tickLower ?? 0
  const upper = tickUpper ?? 0
  const pool = poolAddress ?? '0x'

  const v3 = useReadContracts({
    contracts: [
      { address: poolAddress, abi: v3PoolStateAbi, functionName: 'slot0', chainId },
      { address: poolAddress, abi: v3PoolStateAbi, functionName: 'liquidity', chainId },
      {
        address: positionManager,
        abi: V3_POSITIONS_ABI,
        functionName: 'positions',
        args: [tokenId ? BigInt(tokenId) : 0n],
        chainId,
      },
      // For the claimable fees (v3ClaimableFees), in the same request.
      { address: poolAddress, abi: v3PoolStateAbi, functionName: 'feeGrowthGlobal0X128', chainId },
      { address: poolAddress, abi: v3PoolStateAbi, functionName: 'feeGrowthGlobal1X128', chainId },
      { address: poolAddress, abi: v3PoolStateAbi, functionName: 'ticks', args: [lower], chainId },
      { address: poolAddress, abi: v3PoolStateAbi, functionName: 'ticks', args: [upper], chainId },
    ],
    query: {
      ...query,
      enabled: isV3 && !!positionManager && !!tokenId && tickLower !== undefined && tickUpper !== undefined,
    },
  })
  const v4 = useReadContracts({
    contracts: [
      { address: stateView, abi: V4_STATE_VIEW_ABI, functionName: 'getSlot0', args: [pool], chainId },
      {
        address: stateView,
        abi: V4_STATE_VIEW_ABI,
        functionName: 'getLiquidity',
        args: [pool],
        chainId,
      },
      {
        address: stateView,
        abi: V4_POSITION_STATE_ABI,
        functionName: 'getPositionInfo',
        args: [pool, v4PositionManager ?? '0x', lower, upper, v4PositionSalt(tokenId ?? '0')],
        chainId,
      },
      // For the unpaid fees: the range's fee growth now, against the position's checkpoint above.
      {
        address: stateView,
        abi: V4_POSITION_STATE_ABI,
        functionName: 'getFeeGrowthInside',
        args: [pool, lower, upper],
        chainId,
      },
    ],
    query: {
      ...query,
      enabled: isV4 && !!v4PositionManager && !!tokenId && tickLower !== undefined && tickUpper !== undefined,
    },
  })
  const { data, dataUpdatedAt, error, fetchStatus } = isV4 ? v4 : v3
  const decoded = decodeLivePoolRead({
    results: data,
    error,
    updatedAt: dataUpdatedAt,
    waitingMessage: isV3 || isV4 ? `no result yet (${fetchStatus})` : 'no pool to read',
    positionLiquidityIndex: isV4 ? V4_POSITION_LIQUIDITY_INDEX : V3_POSITION_LIQUIDITY_INDEX,
  })
  return withLiveFees({ decoded, results: data, isV4, tickLower, tickUpper })
}

/** Adds the claimable fees decoded from the same batch to the pool read, when it has what they need. */
function withLiveFees({
  decoded,
  results,
  isV4,
  tickLower,
  tickUpper,
}: {
  decoded: { live?: LivePoolState; error?: string }
  results: readonly ContractRead[] | undefined
  isV4: boolean
  tickLower: number | undefined
  tickUpper: number | undefined
}): { live?: LivePoolState; error?: string } {
  if (!decoded.live || tickLower === undefined || tickUpper === undefined) {
    return decoded
  }
  const fees = isV4
    ? decodeV4Fees(results)
    : decodeV3Fees({ results, tickCurrent: decoded.live.tick, tickLower, tickUpper })
  return fees ? { ...decoded, live: { ...decoded.live, fees } } : decoded
}

/** V4 batch: [slot0, liquidity, getPositionInfo, getFeeGrowthInside]. */
function decodeV4Fees(results: readonly ContractRead[] | undefined): LiveFees | undefined {
  const position = results?.[2]?.result as readonly [bigint, bigint, bigint] | undefined
  const inside = results?.[3]?.result as readonly [bigint, bigint] | undefined
  if (!position || !inside) {
    return undefined
  }
  const [liquidity, last0, last1] = position
  return [
    feesBetween({ liquidity, from: last0, to: inside[0] }),
    feesBetween({ liquidity, from: last1, to: inside[1] }),
  ] as const
}

/** V3 batch: [slot0, liquidity, positions, feeGrowthGlobal0, feeGrowthGlobal1, ticks(lower), ticks(upper)]. */
function decodeV3Fees({
  results,
  tickCurrent,
  tickLower,
  tickUpper,
}: {
  results: readonly ContractRead[] | undefined
  tickCurrent: number
  tickLower: number
  tickUpper: number
}): LiveFees | undefined {
  const position = results?.[2]?.result as readonly bigint[] | undefined
  const global0 = results?.[3]?.result as bigint | undefined
  const global1 = results?.[4]?.result as bigint | undefined
  const lower = results?.[5]?.result as readonly bigint[] | undefined
  const upper = results?.[6]?.result as readonly bigint[] | undefined
  if (!position || global0 === undefined || global1 === undefined || !lower || !upper) {
    return undefined
  }
  // positions: liquidity at 7, fee checkpoints at 8 and 9, tokensOwed at 10 and 11; ticks: feeGrowthOutside at 2 and 3.
  return v3ClaimableFees({
    tickCurrent,
    tickLower,
    tickUpper,
    feeGrowthGlobal: [global0, global1],
    lowerOutside: [lower[2], lower[3]],
    upperOutside: [upper[2], upper[3]],
    liquidity: position[7],
    insideLast: [position[8], position[9]],
    tokensOwed: [position[10], position[11]],
  })
}

export function applyLivePoolState(info: PositionInfo, live: LivePoolState): PositionInfo {
  const { tickLower, tickUpper } = info
  if (info.version === ProtocolVersion.V2 || !info.poolOrPair || tickLower === undefined || tickUpper === undefined) {
    return info
  }
  const sqrtPrice = live.sqrtPriceX96.toString()
  const poolLiquidity = live.liquidity.toString()
  const liquidity = live.positionLiquidity?.toString() ?? info.liquidity ?? '0'
  const rangeStatus =
    live.tick >= tickLower && live.tick < tickUpper ? PositionStatus.IN_RANGE : PositionStatus.OUT_OF_RANGE
  // With the position's own liquidity read live, closing and reopening show up too; otherwise only the range can move.
  const status =
    live.positionLiquidity !== undefined
      ? live.positionLiquidity === 0n
        ? PositionStatus.CLOSED
        : rangeStatus
      : info.status === PositionStatus.IN_RANGE || info.status === PositionStatus.OUT_OF_RANGE
        ? rangeStatus
        : info.status

  if (info.version === ProtocolVersion.V3) {
    const { token0, token1, fee } = info.poolOrPair
    const pool = new V3Pool(token0, token1, fee, sqrtPrice, poolLiquidity, live.tick)
    const position = new V3Position({ pool, liquidity, tickLower, tickUpper })
    return {
      ...info,
      status,
      liquidity,
      poolOrPair: pool,
      position,
      currency0Amount: position.amount0,
      currency1Amount: position.amount1,
    }
  }

  const { currency0, currency1, fee, tickSpacing, hooks } = info.poolOrPair
  const pool = new V4Pool(currency0, currency1, fee, tickSpacing, hooks, sqrtPrice, poolLiquidity, live.tick)
  const position = new V4Position({ pool, liquidity, tickLower, tickUpper })
  return {
    ...info,
    status,
    liquidity,
    poolOrPair: pool,
    position,
    currency0Amount: position.amount0,
    currency1Amount: position.amount1,
  }
}

/**
 * The backend's pool snapshot can lag the chain by far longer than its poll, so price, amounts, the position's
 * liquidity and its claimable fees all come from the chain, in one batched read every few seconds.
 */
export function useLivePositionInfo(positionInfo: PositionInfo | undefined): {
  positionInfo: PositionInfo | undefined
  poolUpdatedAt: number | undefined
  poolError: string | undefined
} {
  const { live, error } = useLivePoolState(positionInfo)
  const liveFees = live?.fees

  const livePositionInfo = useMemo(() => {
    if (!positionInfo) {
      return positionInfo
    }
    let info = positionInfo
    if (live) {
      try {
        info = applyLivePoolState(info, live)
      } catch {
        info = positionInfo
      }
    }
    return liveFees ? applyLiveFees(info, liveFees) : info
  }, [positionInfo, live, liveFees])

  return { positionInfo: livePositionInfo, poolUpdatedAt: live?.updatedAt, poolError: error }
}
