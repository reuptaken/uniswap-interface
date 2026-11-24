import { CHAIN_TO_ADDRESSES_MAP } from '@uniswap/sdk-core'
import { TickMath } from '@uniswap/v3-sdk'
import { assume0xAddress, type EVMUniverseChainId, type PublicClient } from '@universe/chains'
import { isValidHexString } from '@universe/encoding'
import type { MintData, PositionEvent } from '~/features/Liquidity/hooks/usePositionMintData'

/**
 * A v4 position's history, rebuilt from state reads at past blocks. v4 has no per-position deposit or collect
 * events (the pool manager logs only liquidity changes, and RPCs cap log searches at a few thousand blocks), so:
 * - the mint block is found by bisecting the position manager's token counter;
 * - each later liquidity change by bisecting the position's liquidity;
 * - amounts in and out from each change's liquidity at the pool price just before it;
 * - fees paid out from the position's fee checkpoint, which moves at every payout (a liquidity change, or a
 *   fee-only collect that changes nothing else), times the liquidity it was earned on.
 * Two changes that cancel out between bisection points would be missed; the amounts use the price at the end of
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

interface PositionState {
  liquidity: bigint
  feeGrowth0: bigint
  feeGrowth1: bigint
}

export async function fetchV4MintData({
  client,
  chainId,
  tokenId,
  poolId,
  tickLower,
  tickUpper,
}: {
  client: PublicClient
  chainId: EVMUniverseChainId
  tokenId: string
  poolId: string
  tickLower: number
  tickUpper: number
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
  const mintBlock = await firstBlockWhere({ lo: 0n, hi: latest, changed: async (b) => (await nextTokenIdAt(b)) > id })

  // Every block where the liquidity changed, mint included: bisect each stretch whose ends differ.
  const changeBlocks = [mintBlock]
  let from = mintBlock
  let fromLiquidity = (await positionAt(mintBlock)).liquidity
  while (from < latest && (await positionAt(latest)).liquidity !== fromLiquidity) {
    const startLiquidity = fromLiquidity
    const change = await firstBlockWhere({
      lo: from,
      hi: latest,
      changed: async (b) => (await positionAt(b)).liquidity !== startLiquidity,
    })
    changeBlocks.push(change)
    from = change
    fromLiquidity = (await positionAt(change)).liquidity
  }

  const sqrtLower = sqrtRatioAtTick(tickLower)
  const sqrtUpper = sqrtRatioAtTick(tickUpper)
  const states = await Promise.all(changeBlocks.map((block) => positionAt(block)))
  const before = await Promise.all(
    changeBlocks.map(async (block) =>
      block === mintBlock ? { liquidity: 0n, feeGrowth0: 0n, feeGrowth1: 0n } : positionAt(block - 1n),
    ),
  )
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
  const now = await positionAt(latest)

  let deposited0 = 0n
  let deposited1 = 0n
  let withdrawn0 = 0n
  let withdrawn1 = 0n
  let fees0 = 0n
  let fees1 = 0n
  const events: PositionEvent[] = []
  changeBlocks.forEach((_, index) => {
    const delta = states[index].liquidity - before[index].liquidity
    const { amount0, amount1 } = amountsForLiquidity({
      liquidity: delta < 0n ? -delta : delta,
      sqrtPrice: prices[index],
      sqrtLower,
      sqrtUpper,
    })
    if (delta > 0n) {
      deposited0 += amount0
      deposited1 += amount1
    } else {
      withdrawn0 += amount0
      withdrawn1 += amount1
    }
    events.push({
      type: index === 0 ? 'mint' : delta > 0n ? 'increase' : 'decrease_collect',
      timestamp: timestamps[index],
      txHash: txHashes[index],
      amount0,
      amount1,
    })
    // Fees paid out on this stretch's liquidity: its checkpoint's moves up to the next change, whose payout is
    // still on this liquidity (or up to now, catching fee-only collects; what's still unpaid comes from the page).
    const start = states[index]
    const end = states[index + 1] ?? now
    fees0 += feesBetween({ liquidity: start.liquidity, from: start.feeGrowth0, to: end.feeGrowth0 })
    fees1 += feesBetween({ liquidity: start.liquidity, from: start.feeGrowth1, to: end.feeGrowth1 })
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
  }
}
