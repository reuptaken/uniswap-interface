import { CHAIN_TO_ADDRESSES_MAP } from '@uniswap/sdk-core'
import { TickMath } from '@uniswap/v3-sdk'
import { assume0xAddress, type EVMUniverseChainId, type PublicClient } from '@universe/chains'
import { isValidHexString } from '@universe/encoding'
import type { MintData, PositionEvent } from '~/features/Liquidity/hooks/usePositionMintData'

/**
 * A v4 position's history, rebuilt from state reads at past blocks. v4 has no per-position deposit or collect
 * events (the pool manager logs only liquidity changes, and RPCs cap log searches at a few thousand blocks), so:
 * - the mint block is found by bisecting the position manager's token counter;
 * - each later change by bisecting the position's state: its liquidity, or its fee checkpoint (fee-only collects);
 * - amounts in and out from each change's liquidity at the pool price just before it;
 * - fees paid out from the position's fee checkpoint, which moves at every payout (a liquidity change, or a
 *   fee-only collect that changes nothing else), times the liquidity it was earned on.
 * Changes that leave the state exactly as it was between bisection points would be missed; the amounts use the price at the end of
 * the block before, not the exact price inside the transaction.
 */

const Q96 = 2n ** 96n
const Q128 = 2n ** 128n
const Q256 = 2n ** 256n

const POSITION_MANAGER_ABI = [
  { type: 'function', name: 'nextTokenId', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
] as const

export const V4_STATE_VIEW_ABI = [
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
    name: 'getPositionInfo',
    stateMutability: 'view',
    inputs: [
      { name: 'poolId', type: 'bytes32' },
      { name: 'owner', type: 'address' },
      { name: 'tickLower', type: 'int24' },
      { name: 'tickUpper', type: 'int24' },
      { name: 'salt', type: 'bytes32' },
    ],
    outputs: [
      { name: 'liquidity', type: 'uint128' },
      { name: 'feeGrowthInside0LastX128', type: 'uint256' },
      { name: 'feeGrowthInside1LastX128', type: 'uint256' },
    ],
  },
  {
    type: 'function',
    name: 'getLiquidity',
    stateMutability: 'view',
    inputs: [{ name: 'poolId', type: 'bytes32' }],
    outputs: [{ name: 'liquidity', type: 'uint128' }],
  },
  {
    type: 'function',
    name: 'getFeeGrowthInside',
    stateMutability: 'view',
    inputs: [
      { name: 'poolId', type: 'bytes32' },
      { name: 'tickLower', type: 'int24' },
      { name: 'tickUpper', type: 'int24' },
    ],
    outputs: [
      { name: 'feeGrowthInside0X128', type: 'uint256' },
      { name: 'feeGrowthInside1X128', type: 'uint256' },
    ],
  },
] as const

const MODIFY_LIQUIDITY_EVENT = {
  type: 'event',
  name: 'ModifyLiquidity',
  inputs: [
    { indexed: true, name: 'id', type: 'bytes32' },
    { indexed: true, name: 'sender', type: 'address' },
    { indexed: false, name: 'tickLower', type: 'int24' },
    { indexed: false, name: 'tickUpper', type: 'int24' },
    { indexed: false, name: 'liquidityDelta', type: 'int256' },
    { indexed: false, name: 'salt', type: 'bytes32' },
  ],
} as const

/** The v4 position manager's salt for a token's position: the token id as bytes32. */
export function v4PositionSalt(tokenId: string): `0x${string}` {
  return `0x${BigInt(tokenId).toString(16).padStart(64, '0')}`
}

export function sqrtRatioAtTick(tick: number): bigint {
  return BigInt(TickMath.getSqrtRatioAtTick(tick).toString())
}

/** Token amounts for `liquidity` in [sqrtLower, sqrtUpper] at sqrtPrice, all Q64.96 (Uniswap's LiquidityAmounts). */
export function amountsForLiquidity({
  liquidity,
  sqrtPrice,
  sqrtLower,
  sqrtUpper,
}: {
  liquidity: bigint
  sqrtPrice: bigint
  sqrtLower: bigint
  sqrtUpper: bigint
}): { amount0: bigint; amount1: bigint } {
  const amount0Between = (a: bigint, b: bigint): bigint => (liquidity * Q96 * (b - a)) / b / a
  const amount1Between = (a: bigint, b: bigint): bigint => (liquidity * (b - a)) / Q96
  if (sqrtPrice <= sqrtLower) {
    return { amount0: amount0Between(sqrtLower, sqrtUpper), amount1: 0n }
  }
  if (sqrtPrice >= sqrtUpper) {
    return { amount0: 0n, amount1: amount1Between(sqrtLower, sqrtUpper) }
  }
  return { amount0: amount0Between(sqrtPrice, sqrtUpper), amount1: amount1Between(sqrtLower, sqrtPrice) }
}

/** Fees earned on `liquidity` while the fee-growth checkpoint moved from `from` to `to` (uint256, wrapping). */
export function feesBetween({ liquidity, from, to }: { liquidity: bigint; from: bigint; to: bigint }): bigint {
  return (liquidity * ((((to - from) % Q256) + Q256) % Q256)) / Q128
}

/** The first block in (lo, hi] where `changed(block)` holds, given it fails at lo and holds at hi. */
async function firstBlockWhere({
  lo,
  hi,
  changed,
}: {
  lo: bigint
  hi: bigint
  changed: (block: bigint) => Promise<boolean>
}): Promise<bigint> {
  let [low, high] = [lo, hi]
  while (high - low > 1n) {
    const mid = (low + high) / 2n
    if (await changed(mid)) {
      high = mid
    } else {
      low = mid
    }
  }
  return high
}

export interface PositionState {
  liquidity: bigint
  feeGrowth0: bigint
  feeGrowth1: bigint
}

const EMPTY_POSITION_STATE: PositionState = { liquidity: 0n, feeGrowth0: 0n, feeGrowth1: 0n }

const isSameState = (a: PositionState, b: PositionState): boolean =>
  a.liquidity === b.liquidity && a.feeGrowth0 === b.feeGrowth0 && a.feeGrowth1 === b.feeGrowth1

export async function fetchV4MintData({
  client,
  chainId,
  tokenId,
  poolId,
  tickLower,
  tickUpper,
  previous,
}: {
  client: PublicClient
  chainId: EVMUniverseChainId
  tokenId: string
  poolId: string
  tickLower: number
  tickUpper: number
  /** An earlier result (e.g. restored from the browser cache): only what happened after it is searched. */
  previous?: MintData
}): Promise<MintData> {
  const addresses = CHAIN_TO_ADDRESSES_MAP[Number(chainId) as keyof typeof CHAIN_TO_ADDRESSES_MAP]
  const positionManager = assume0xAddress(addresses.v4PositionManagerAddress)
  const stateView = assume0xAddress(addresses.v4StateView)
  const poolManager = assume0xAddress(addresses.v4PoolManagerAddress)
  if (!positionManager || !stateView || !isValidHexString(poolId)) {
    throw new Error(`no v4 contracts on chain ${chainId}, or a malformed pool id`)
  }
  const pool = poolId
  const id = BigInt(tokenId)
  const salt = v4PositionSalt(tokenId)

  // Before the contract existed the read reverts: no tokens minted yet.
  const nextTokenIdAt = async (blockNumber: bigint): Promise<bigint> =>
    client
      .readContract({ address: positionManager, abi: POSITION_MANAGER_ABI, functionName: 'nextTokenId', blockNumber })
      .catch(() => 0n)
  const positionAt = async (blockNumber: bigint): Promise<PositionState> => {
    const [liquidity, feeGrowth0, feeGrowth1] = await client.readContract({
      address: stateView,
      abi: V4_STATE_VIEW_ABI,
      functionName: 'getPositionInfo',
      args: [pool, positionManager, tickLower, tickUpper, salt],
      blockNumber,
    })
    return { liquidity, feeGrowth0, feeGrowth1 }
  }
  const sqrtPriceAt = async (blockNumber: bigint): Promise<bigint> =>
    (
      await client.readContract({
        address: stateView,
        abi: V4_STATE_VIEW_ABI,
        functionName: 'getSlot0',
        args: [pool],
        blockNumber,
      })
    )[0]

  const latest = await client.getBlockNumber()
  const known = previous?.v4Scan
  if (known && known.changeBlocks.length > 0) {
    // Unchanged since the last change found: the saved history still holds (one read instead of a full search).
    if (isSameState(await positionAt(latest), known.lastState)) {
      return previous
    }
  }

  // Every block where the position's state changed, mint included: its liquidity, or its fee checkpoint (which every
  // payout moves, so fee-only collects show up too, with liquidity unchanged). Bisect each stretch whose ends differ,
  // from the last change already known, if any.
  const changeBlocks = known?.changeBlocks.length
    ? [...known.changeBlocks]
    : [await firstBlockWhere({ lo: 0n, hi: latest, changed: async (b) => (await nextTokenIdAt(b)) > id })]
  let from = changeBlocks[changeBlocks.length - 1]
  let fromState = known?.changeBlocks.length ? known.lastState : await positionAt(from)
  while (from < latest && !isSameState(await positionAt(latest), fromState)) {
    const startState = fromState
    const change = await firstBlockWhere({
      lo: from,
      hi: latest,
      changed: async (b) => !isSameState(await positionAt(b), startState),
    })
    changeBlocks.push(change)
    from = change
    fromState = await positionAt(change)
  }

  const sqrtLower = sqrtRatioAtTick(tickLower)
  const sqrtUpper = sqrtRatioAtTick(tickUpper)
  const states = await Promise.all(changeBlocks.map((block) => positionAt(block)))
  // Nothing changes between two found changes, so each one's "before" is the previous one's "after".
  const before = states.map((_, index) => (index === 0 ? EMPTY_POSITION_STATE : states[index - 1]))
  const prices = await Promise.all(changeBlocks.map((block) => sqrtPriceAt(block - 1n)))
  // The transaction behind each change: the pool manager's ModifyLiquidity log for this position, in that one block.
  const txHashes = await Promise.all(
    changeBlocks.map(async (blockNumber) => {
      if (!poolManager) {
        return ''
      }
      const logs = await client
        .getLogs({
          address: poolManager,
          event: MODIFY_LIQUIDITY_EVENT,
          args: { id: pool, sender: positionManager },
          fromBlock: blockNumber,
          toBlock: blockNumber,
          strict: true,
        })
        .catch(() => [])
      return logs.find((log) => log.args.salt === salt)?.transactionHash ?? ''
    }),
  )
  const timestamps = await Promise.all(
    changeBlocks.map(async (blockNumber) => Number((await client.getBlock({ blockNumber })).timestamp)),
  )

  let deposited0 = 0n
  let deposited1 = 0n
  let withdrawn0 = 0n
  let withdrawn1 = 0n
  let fees0 = 0n
  let fees1 = 0n
  const events: PositionEvent[] = []
  changeBlocks.forEach((_, index) => {
    const prior = before[index]
    const state = states[index]
    const delta = state.liquidity - prior.liquidity
    const { amount0, amount1 } =
      delta === 0n
        ? { amount0: 0n, amount1: 0n }
        : amountsForLiquidity({
            liquidity: delta < 0n ? -delta : delta,
            sqrtPrice: prices[index],
            sqrtLower,
            sqrtUpper,
          })
    // What this change paid out in fees: the liquidity held up to it, times how far its checkpoint moved. Every
    // change pays them (an increase too, crediting them against the deposit); the mint has none to pay.
    const paid0 =
      index === 0 ? 0n : feesBetween({ liquidity: prior.liquidity, from: prior.feeGrowth0, to: state.feeGrowth0 })
    const paid1 =
      index === 0 ? 0n : feesBetween({ liquidity: prior.liquidity, from: prior.feeGrowth1, to: state.feeGrowth1 })
    fees0 += paid0
    fees1 += paid1
    if (delta > 0n) {
      deposited0 += amount0
      deposited1 += amount1
    } else {
      withdrawn0 += amount0
      withdrawn1 += amount1
    }
    // Every change pays out the fees earned so far, an increase too (they count against the deposit).
    const common = {
      timestamp: timestamps[index],
      txHash: txHashes[index],
      sqrtPriceX96: prices[index],
      fees: [paid0, paid1] as const,
    }
    events.push(
      index === 0
        ? { ...common, type: 'mint', amount0, amount1, deposited: [amount0, amount1] as const }
        : delta > 0n
          ? { ...common, type: 'increase', amount0, amount1, deposited: [amount0, amount1] as const }
          : delta < 0n
            ? // What left: the principal and the fees paid with it (as V3's decrease + collect shows them).
              {
                ...common,
                type: 'decrease_collect',
                amount0: amount0 + paid0,
                amount1: amount1 + paid1,
                withdrawn: [amount0, amount1] as const,
              }
            : // Liquidity unchanged, only the checkpoint moved: a fee-only collect.
              { ...common, type: 'collect', amount0: paid0, amount1: paid1 },
    )
  })

  return {
    timestamp: timestamps[0],
    totalDeposited0: deposited0,
    totalDeposited1: deposited1,
    // What left the position: withdrawn principal and the fees paid out with it or on their own.
    totalCollected0: withdrawn0 + fees0,
    totalCollected1: withdrawn1 + fees1,
    totalWithdrawn0: withdrawn0,
    totalWithdrawn1: withdrawn1,
    events,
    v4Scan: { changeBlocks, lastState: states[states.length - 1] },
  }
}
