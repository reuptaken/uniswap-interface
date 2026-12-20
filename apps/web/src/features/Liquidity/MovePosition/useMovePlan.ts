import { useQuery } from '@tanstack/react-query'
import { ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { CHAIN_TO_ADDRESSES_MAP, type Currency, CurrencyAmount } from '@uniswap/sdk-core'
import { Pool as V4Pool } from '@uniswap/v4-sdk'
import { type Hex, viemEncodeFunctionData as encodeFunctionData } from '@universe/chains'
import { useMemo } from 'react'
import { ZERO_ADDRESS } from 'uniswap/src/constants/misc'
import type { PositionInfo, V3PositionInfo, V4PositionInfo } from 'uniswap/src/features/positions/types'
import type { ValidatedTransactionRequest } from 'uniswap/src/features/transactions/types/transactionRequests'
import { usePublicClient } from 'wagmi'
import { useAllFeeTierPoolData } from '~/features/Liquidity/hooks/useAllFeeTierPoolData'
import {
  buildV3MoveCalldata,
  buildV4MoveCalldata,
  type MoveSide,
  type MoveTarget,
  principalFromLiquidity,
} from '~/features/Liquidity/MovePosition/buildMoveTransaction'
import {
  checkMoveRange,
  type FittedRange,
  fitRangeToSpacing,
  type MoveRangeIssue,
  rangeSide,
} from '~/features/Liquidity/MovePosition/moveRange'
import { type MoveTargetPool, pickTargetPools } from '~/features/Liquidity/MovePosition/moveTargets'
import {
  type MoveTargetPositionOption,
  useMoveTargetPositions,
} from '~/features/Liquidity/MovePosition/useMoveTargetPositions'
import type { FeeTierData } from '~/types/liquidity'

export type MovablePosition = V3PositionInfo | V4PositionInfo

export interface MoveTargetPoolOption extends MoveTargetPool {
  tier: FeeTierData
}

export interface MovePlan {
  side: MoveSide
  /** The one token the source holds, exactly what removing its liquidity returns. */
  principal: CurrencyAmount<Currency>
  targetPools: MoveTargetPoolOption[]
  selectedPool: MoveTargetPoolOption | undefined
  range: FittedRange | undefined
  /** What the range starts at: the source's, or the nearest on the target's spacing. */
  defaultRange: FittedRange | undefined
  rangeIssue: MoveRangeIssue | undefined
  /** The target pool's tick spacing and current tick: what a custom range is bounded by. */
  targetTickSpacing: number | undefined
  targetTick: number | undefined
  /** Each offered pool's current tick, by pool id. */
  targetPoolTicks: Record<string, number>
  /** The user's positions in the selected pool with exactly that range, newest first. */
  targetPositionIds: string[]
  /** The same, with whether each is empty (closed). */
  targetPositions: MoveTargetPositionOption[]
  /** Still looking up the user's positions in the selected pool. */
  targetPositionsLoading: boolean
  target: MoveTarget | undefined
  /** V3 only, when the position manager can't pull the moved token back yet. */
  approvalRequest: ValidatedTransactionRequest | undefined
  /** The move itself; undefined until everything it needs is known. */
  buildRequest: ((deadline: bigint) => ValidatedTransactionRequest) | undefined
  isLoading: boolean
  /** Why the move can't be built, for the user. */
  problem: string | undefined
}

const ERC20_ABI = [
  {
    type: 'function',
    name: 'allowance',
    stateMutability: 'view',
    inputs: [
      { name: 'owner', type: 'address' },
      { name: 'spender', type: 'address' },
    ],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'approve',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'spender', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
] as const

// Both return the current tick second; the rest of v3's slot0 isn't needed.
export const SLOT0_ABI = [
  {
    type: 'function',
    name: 'slot0',
    stateMutability: 'view',
    inputs: [],
    outputs: [
      { name: 'sqrtPriceX96', type: 'uint160' },
      { name: 'tick', type: 'int24' },
    ],
  },
  {
    type: 'function',
    name: 'getSlot0',
    stateMutability: 'view',
    inputs: [{ name: 'poolId', type: 'bytes32' }],
    outputs: [
      { name: 'sqrtPriceX96', type: 'uint160' },
      { name: 'tick', type: 'int24' },
    ],
  },
] as const

export function chainAddresses(chainId: number) {
  return CHAIN_TO_ADDRESSES_MAP[chainId as keyof typeof CHAIN_TO_ADDRESSES_MAP] as
    | { nonfungiblePositionManagerAddress?: string; v4PositionManagerAddress?: string; v4StateView?: string }
    | undefined
}

export function isMovablePosition(position: PositionInfo | undefined): position is MovablePosition {
  return position?.version === ProtocolVersion.V3 || position?.version === ProtocolVersion.V4
}

/** The pool's own currencies: v3's are always tokens (WETH, not ETH); v4's may be native. */
function positionCurrencies(position: MovablePosition): [Currency, Currency] {
  const v4Pool = position.version === ProtocolVersion.V4 ? position.poolOrPair : undefined
  const v3Pool = position.version === ProtocolVersion.V3 ? position.poolOrPair : undefined
  return v4Pool
    ? [v4Pool.currency0, v4Pool.currency1]
    : v3Pool
      ? [v3Pool.token0, v3Pool.token1]
      : [position.currency0Amount.currency, position.currency1Amount.currency]
}

/**
 * The pools the liquidity can move to: the pair's other fee tiers (same hook) with liquidity, the two with the most
 * TVL, deepest first. Shared by the page's Move button (disabled when there are none) and the modal; one cached query.
 */
export function useMoveTargetPools({
  position,
  skip = false,
}: {
  position: MovablePosition | undefined
  skip?: boolean
}): {
  targetPools: MoveTargetPoolOption[]
  isLoading: boolean
} {
  const [currency0, currency1] = position ? positionCurrencies(position) : [undefined, undefined]
  const { feeTierData, isLoading } = useAllFeeTierPoolData({
    chainId: position?.chainId,
    protocolVersion: position?.version ?? ProtocolVersion.V3,
    sdkCurrencies: { TOKEN0: currency0, TOKEN1: currency1 },
    hook: (position?.version === ProtocolVersion.V4 ? position.v4hook : undefined) ?? ZERO_ADDRESS,
    skip: skip || !position,
  })
  const sourcePoolId = position?.poolId
  const targetPools = useMemo(
    () =>
      sourcePoolId
        ? pickTargetPools({
            pools: Object.values(feeTierData).flatMap((tier): MoveTargetPoolOption[] =>
              tier.created && tier.id
                ? [
                    {
                      poolId: tier.id,
                      fee: tier.fee.feeAmount,
                      tickSpacing: tier.fee.tickSpacing,
                      // Ranked by TVL: the indexed pools carry no on-chain liquidity figure.
                      liquidity: BigInt(Math.trunc(tier.totalLiquidityUsd)),
                      tier,
                    },
                  ]
                : [],
            ),
            sourcePoolId,
          })
        : [],
    [feeTierData, sourcePoolId],
  )
  return { targetPools, isLoading: !skip && Boolean(position) && isLoading }
}

/**
 * Everything the Move modal shows and sends, for the chosen target pool (default: the most liquid other fee tier)
 * and target position (default: the newest one with the exact range; 'new' mints).
 */
// oxlint-disable-next-line complexity -- one linear derivation; splitting it would only scatter the steps
export function useMovePlan({
  position,
  account,
  targetPoolId,
  targetTokenId,
  customRange,
}: {
  position: MovablePosition
  account: Hex | undefined
  targetPoolId: string | undefined
  targetTokenId: string | 'new' | undefined
  /** The user's own range for the target, in its tick spacing; undefined uses the default (see below). */
  customRange?: { tickLower: number; tickUpper: number }
}): MovePlan {
  const { chainId, version, tickLower = 0, tickUpper = 0 } = position
  const isV4 = version === ProtocolVersion.V4
  const pool = position.poolOrPair
  const v4Pool = position.version === ProtocolVersion.V4 ? position.poolOrPair : undefined
  const [currency0, currency1] = positionCurrencies(position)
  const sourceSide = pool ? rangeSide({ currentTick: pool.tickCurrent, tickLower, tickUpper }) : 'inRange'
  const side: MoveSide = sourceSide === 'above' ? 'above' : 'below'
  const sourceLiquidity = BigInt(position.liquidity ?? '0')
  const principalRaw = principalFromLiquidity({ liquidity: sourceLiquidity, side, tickLower, tickUpper })
  const movedCurrency = side === 'below' ? currency0 : currency1
  const principal = CurrencyAmount.fromRawAmount(movedCurrency, principalRaw.toString())
  const addresses = chainAddresses(chainId)
  const positionManager = (
    isV4 ? addresses?.v4PositionManagerAddress : addresses?.nonfungiblePositionManagerAddress
  ) as Hex | undefined

  const { targetPools, isLoading: poolsLoading } = useMoveTargetPools({ position })
  const selectedPool: MoveTargetPoolOption | undefined =
    targetPools.find((option) => option.poolId === targetPoolId) ?? targetPools.at(0)

  const client = usePublicClient({ chainId })
  // Every offered pool's price: the selected one's bounds the range, and each is shown in its row.
  const targetPoolIds = useMemo(() => targetPools.map((option) => option.poolId), [targetPools])
  const { data: slot0s, isLoading: slot0Loading } = useQuery({
    queryKey: ['moveTargetSlot0s', chainId, targetPoolIds],
    enabled: Boolean(client && targetPoolIds.length > 0),
    // Kept fresh: a lagging target price can leave the range while the modal is open, restoring the original range.
    refetchInterval: 15_000,
    queryFn: async (): Promise<Record<string, { sqrtPriceX96: bigint; tick: number }>> => {
      if (!client) {
        throw new Error('No client')
      }
      const entries = await Promise.all(
        targetPoolIds.map(async (poolId) => {
          const [sqrtPriceX96, tick] = isV4
            ? await client.readContract({
                address: addresses?.v4StateView as Hex,
                abi: SLOT0_ABI,
                functionName: 'getSlot0',
                args: [poolId as Hex],
              })
            : await client.readContract({ address: poolId as Hex, abi: SLOT0_ABI, functionName: 'slot0' })
          return [poolId, { sqrtPriceX96, tick }] as const
        }),
      )
      return Object.fromEntries(entries)
    },
  })
  const slot0 = selectedPool ? slot0s?.[selectedPool.poolId] : undefined
  const targetPoolTicks = useMemo(
    () => Object.fromEntries(Object.entries(slot0s ?? {}).map(([poolId, { tick }]) => [poolId, tick])),
    [slot0s],
  )

  const fitted = useMemo(
    () =>
      selectedPool && slot0 && sourceSide !== 'inRange'
        ? fitRangeToSpacing({
            tickLower,
            tickUpper,
            tickSpacing: selectedPool.tickSpacing,
            currentTick: slot0.tick,
            side,
          })
        : undefined,
    [selectedPool, slot0, sourceSide, tickLower, tickUpper, side],
  )
  // The default: the source's own range, moved only when it doesn't fit the target's tick spacing. When it fits but
  // the target pool's price (fee tiers drift apart a little) is inside it, it's kept, never narrowed for that: the move
  // waits for the price to leave, unless the user picks another range.
  const defaultRange = useMemo(
    (): FittedRange | undefined =>
      fitted?.reason === 'targetPrice' ? { tickLower, tickUpper, changed: false } : fitted,
    [fitted, tickLower, tickUpper],
  )
  const range = useMemo(
    (): FittedRange | undefined =>
      customRange
        ? {
            ...customRange,
            changed: customRange.tickLower !== tickLower || customRange.tickUpper !== tickUpper,
          }
        : defaultRange,
    [customRange, defaultRange, tickLower, tickUpper],
  )
  // Never a range the target price is inside: there the position would need both tokens.
  const rangeIssue =
    range && selectedPool && slot0 && sourceSide !== 'inRange'
      ? checkMoveRange({ ...range, tickSpacing: selectedPool.tickSpacing, currentTick: slot0.tick, side })
      : undefined
  const rangeBlocked = rangeIssue !== undefined

  // Existing NFTs first, open or emptied by an earlier move: minting is the fallback, never the shortcut.
  const { options: targetPositions, isLoading: targetPositionsLoading } = useMoveTargetPositions({
    position,
    poolId: selectedPool?.poolId,
    range,
    account,
    positionManager,
  })
  const targetPositionIds = useMemo(() => targetPositions.map((option) => option.tokenId), [targetPositions])
  const chosenTokenId: string | undefined =
    targetTokenId === 'new'
      ? undefined
      : (targetPositionIds.find((id) => id === targetTokenId) ?? targetPositionIds.at(0))
  const target = useMemo(
    (): MoveTarget | undefined =>
      range ? (chosenTokenId ? { kind: 'increase', tokenId: BigInt(chosenTokenId) } : { kind: 'mint' }) : undefined,
    [range, chosenTokenId],
  )

  // V3 sends the principal to the wallet and pulls it back, so the position manager needs an allowance for it.
  const movedToken = movedCurrency.isToken ? (movedCurrency.address as Hex) : undefined
  const { data: allowance, isLoading: allowanceLoading } = useQuery({
    queryKey: ['moveAllowance', chainId, movedToken, account, positionManager],
    enabled: !isV4 && Boolean(client && movedToken && account && positionManager),
    queryFn: async (): Promise<bigint> => {
      if (!client || !movedToken || !account || !positionManager) {
        throw new Error('Missing allowance inputs')
      }
      return client.readContract({
        address: movedToken,
        abi: ERC20_ABI,
        functionName: 'allowance',
        args: [account, positionManager],
      })
    },
  })
  const approvalRequest: ValidatedTransactionRequest | undefined =
    !isV4 && movedToken && positionManager && account && allowance !== undefined && allowance < principalRaw
      ? {
          to: movedToken,
          chainId,
          from: account,
          value: '0x0',
          data: encodeFunctionData({ abi: ERC20_ABI, functionName: 'approve', args: [positionManager, principalRaw] }),
        }
      : undefined

  const buildRequest = useMemo(() => {
    if (
      rangeBlocked ||
      // Until the user's NFTs are known, the default could wrongly be a mint.
      targetPositionsLoading ||
      !account ||
      !positionManager ||
      !position.tokenId ||
      !selectedPool ||
      !slot0 ||
      !range ||
      !target
    ) {
      return undefined
    }
    const common = {
      sourceTokenId: BigInt(position.tokenId),
      sourceLiquidity,
      side,
      principal: principalRaw,
      target,
      tickLower: range.tickLower,
      tickUpper: range.tickUpper,
      recipient: account,
    }
    return (deadline: bigint): ValidatedTransactionRequest => {
      let data: Hex
      if (v4Pool) {
        const targetPool = new V4Pool(
          v4Pool.currency0,
          v4Pool.currency1,
          selectedPool.fee,
          selectedPool.tickSpacing,
          v4Pool.hooks,
          slot0.sqrtPriceX96.toString(),
          0,
          slot0.tick,
        )
        data = buildV4MoveCalldata({
          ...common,
          deadline,
          targetPool,
          currency0: v4Pool.currency0,
          currency1: v4Pool.currency1,
        })
      } else {
        const token0 = currency0.wrapped.address as Hex
        const token1 = currency1.wrapped.address as Hex
        data = buildV3MoveCalldata({ ...common, deadline, targetPool: { token0, token1, fee: selectedPool.fee } })
      }
      return { to: positionManager, chainId, from: account, value: '0x0', data }
    }
  }, [
    rangeBlocked,
    targetPositionsLoading,
    account,
    positionManager,
    position.tokenId,
    selectedPool,
    slot0,
    range,
    target,
    sourceLiquidity,
    side,
    principalRaw,
    v4Pool,
    currency0,
    currency1,
    chainId,
  ])

  const problem =
    sourceSide === 'inRange'
      ? 'The position is in range now: it holds both tokens, so it can’t be moved.'
      : principalRaw === 0n
        ? 'The position is empty.'
        : !poolsLoading && targetPools.length === 0
          ? 'There’s no other pool of this pair with liquidity to move to.'
          : rangeIssue === 'inRange' && selectedPool
            ? `The ${selectedPool.tier.formattedFee} pool’s price is inside this range. Change the range, or wait for the price to leave it.`
            : rangeIssue
              ? 'This range isn’t valid in the target pool.'
              : selectedPool && slot0 && !range
                ? 'No range in the target pool stays out of range on this side.'
                : !positionManager
                  ? 'This chain has no position manager.'
                  : undefined

  return {
    side,
    principal,
    targetPools,
    selectedPool,
    range,
    defaultRange,
    rangeIssue,
    targetTickSpacing: selectedPool?.tickSpacing,
    targetTick: slot0?.tick,
    targetPoolTicks,
    targetPositionIds,
    targetPositions,
    targetPositionsLoading,
    target,
    approvalRequest,
    buildRequest,
    isLoading: poolsLoading || slot0Loading || targetPositionsLoading || (!isV4 && allowanceLoading),
    problem,
  }
}
