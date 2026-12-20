/**
 * Fork test of the "Move to Ethereum" page's own transactions (Unichain v4 ETH/USDC 0.05% → mainnet v3 USDC/WETH
 * 0.3%), sent for real on local anvil copies of Unichain and mainnet as an impersonated wallet. The bridge in between
 * (Across, via the trading API) isn't part of it: its transaction comes from the API.
 *
 *   bunx vitest run -c vitest.fork.config.ts scripts/fork-test-from-unichain.fork.test.ts   (from apps/web)
 *
 * Unichain: an ETH-only position is minted, then removed with the page's v4 remove; exactly the computed ETH leaves the
 * pool. Mainnet: the page's v3 add, paid in ETH (mint, then increase) and in USDC (approve, mint), each with exactly
 * the computed liquidity and amounts.
 */
import type { ChildProcess } from 'node:child_process'
import { CHAIN_TO_ADDRESSES_MAP } from '@uniswap/sdk-core'
import { Pool as V4Pool } from '@uniswap/v4-sdk'
import { enableNetConnect } from 'nock'
import { nativeOnChain, USDC_UNICHAIN } from 'uniswap/src/constants/tokens'
import { encodeAbiParameters, type Hex, keccak256, pad, parseAbi, parseEther, parseEventLogs, toHex } from 'viem'
import {
  buildApproveCalldata,
  buildMainnetV3AddCalldata,
} from '~/features/Liquidity/FromUnichain/buildFromUnichainTransactions'
import { MAINNET_TARGET, mainnetRange } from '~/features/Liquidity/FromUnichain/fromUnichain'
import { principalFromLiquidity, singleSidedLiquidity } from '~/features/Liquidity/MovePosition/buildMoveTransaction'
import { fitRangeToSpacing } from '~/features/Liquidity/MovePosition/moveRange'
import {
  buildUnichainAddCalldata,
  buildV4RemoveCalldata,
} from '~/features/Liquidity/ToUnichain/buildToUnichainTransactions'
import { UNICHAIN_TARGET } from '~/features/Liquidity/ToUnichain/toUnichain'
import { createChecker, type ForkClient, forkClients, startAnvil } from './forkTestUtils'

const OWNER = (process.env.FORK_OWNER ?? '0xA4DDaFf0c5BcC41b11386AF4488a6AC5f2c3ab03') as Hex
const MAINNET_RPC = process.env.MAINNET_RPC ?? 'https://ethereum-rpc.publicnode.com'
const UNICHAIN_RPC = process.env.UNICHAIN_RPC ?? 'https://mainnet.unichain.org'
const MAINNET_PORT = 8655
const UNICHAIN_PORT = 8656

const NPM = CHAIN_TO_ADDRESSES_MAP[1].nonfungiblePositionManagerAddress as Hex
const V4_POSITION_MANAGER = CHAIN_TO_ADDRESSES_MAP[130].v4PositionManagerAddress as Hex
const STATE_VIEW = CHAIN_TO_ADDRESSES_MAP[130].v4StateView as Hex
const POOL_MANAGER: Hex = '0x1F98400000000000000000000000000000000004'
// FiatToken (USDC) keeps balances in the mapping at storage slot 9.
const USDC_BALANCES_SLOT = 9n

const ERC20_ABI = parseAbi(['function balanceOf(address) view returns (uint256)'])
const NPM_ABI = parseAbi([
  'function positions(uint256) view returns (uint96,address,address,address,uint24,int24,int24,uint128 liquidity,uint256,uint256,uint128,uint128)',
  'function ownerOf(uint256) view returns (address)',
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
])
const POOL_ABI = parseAbi(['function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)'])
const STATE_VIEW_ABI = parseAbi(['function getSlot0(bytes32) view returns (uint160,int24,uint24,uint24)'])
const V4_PM_ABI = parseAbi([
  'function getPositionLiquidity(uint256) view returns (uint128)',
  'function nextTokenId() view returns (uint256)',
])

const { log, check, failures } = createChecker()
const deadline = (): bigint => BigInt(Math.floor(Date.now() / 1000) + 3600)

/** Unichain: mint an ETH-only position, then take it out with the page's remove. Returns what came out, and its range. */
async function testUnichainRemove(): Promise<{ principal: bigint; tickLower: number; tickUpper: number }> {
  log('\n— Unichain fork —')
  const { test, send } = await forkClients(UNICHAIN_PORT, OWNER)
  const [sqrtPriceX96, tick] = await test.readContract({
    address: STATE_VIEW,
    abi: STATE_VIEW_ABI,
    functionName: 'getSlot0',
    args: [UNICHAIN_TARGET.poolId],
  })
  const eth = nativeOnChain(130)
  const pool = new V4Pool(eth, USDC_UNICHAIN, 500, 10, '0x0000000000000000000000000000000000000000', sqrtPriceX96.toString(), 0, tick)
  // ETH-only on Unichain: the range above the price.
  const tickLower = Math.ceil(tick / 10) * 10 + 100
  const tickUpper = tickLower + 300
  const tokenId = await test.readContract({ address: V4_POSITION_MANAGER, abi: V4_PM_ABI, functionName: 'nextTokenId' })
  await send({
    to: V4_POSITION_MANAGER,
    data: buildUnichainAddCalldata({ target: { kind: 'mint' }, pool, tickLower, tickUpper, amount: parseEther('1'), recipient: OWNER, deadline: deadline() }),
    value: parseEther('1'),
  })
  const liquidity = await test.readContract({ address: V4_POSITION_MANAGER, abi: V4_PM_ABI, functionName: 'getPositionLiquidity', args: [tokenId] })
  check('source position minted on Unichain, ETH only', liquidity > 0n, `#${tokenId}, ticks ${tickLower}..${tickUpper}`)

  const principal = principalFromLiquidity({ liquidity, side: 'below', tickLower, tickUpper })
  const poolBefore = await test.getBalance({ address: POOL_MANAGER })
  const { receipt } = await send({
    to: V4_POSITION_MANAGER,
    data: buildV4RemoveCalldata({
      tokenId,
      liquidity,
      movedIndex: 0,
      principal,
      recipient: OWNER,
      deadline: deadline(),
      currency0: pool.currency0,
      currency1: pool.currency1,
    }),
  })
  const out = poolBefore - (await test.getBalance({ address: POOL_MANAGER }))
  const left = await test.readContract({ address: V4_POSITION_MANAGER, abi: V4_PM_ABI, functionName: 'getPositionLiquidity', args: [tokenId] })
  check('remove succeeds', receipt.status === 'success')
  check('exactly the computed ETH leaves the pool, to the wallet', out === principal, `${out} wei`)
  check('source position emptied', left === 0n)
  return { principal, tickLower, tickUpper }
}

async function readV3Liquidity(test: ForkClient, tokenId: bigint): Promise<bigint> {
  return (await test.readContract({ address: NPM, abi: NPM_ABI, functionName: 'positions', args: [tokenId] }))[7]
}

/** Mainnet: the page's v3 add paid in ETH, into a new position with the Unichain range flipped, then into it again. */
async function testMainnetEthAdd(source: { principal: bigint; tickLower: number; tickUpper: number }): Promise<void> {
  log('\n— Mainnet fork: ETH —')
  const { test, send } = await forkClients(MAINNET_PORT, OWNER)
  const [, tick] = await test.readContract({ address: MAINNET_TARGET.pool, abi: POOL_ABI, functionName: 'slot0' })
  const range = fitRangeToSpacing({ ...mainnetRange(source), tickSpacing: 60, currentTick: tick, side: 'above' })
  if (!range) {
    check('a mainnet range for the flipped Unichain one', false, `mainnet tick ${tick}`)
    return
  }
  const { tickLower, tickUpper } = range
  const wethInPool = (): Promise<bigint> =>
    test.readContract({ address: MAINNET_TARGET.weth, abi: ERC20_ABI, functionName: 'balanceOf', args: [MAINNET_TARGET.pool] })

  const poolBefore = await wethInPool()
  const ethBefore = await test.getBalance({ address: OWNER })
  const { receipt, gasCost } = await send({
    to: NPM,
    data: buildMainnetV3AddCalldata({ target: { kind: 'mint' }, tickLower, tickUpper, token: 'ETH', amount: source.principal, recipient: OWNER, deadline: deadline() }),
    value: source.principal,
  })
  const [minted] = parseEventLogs({ abi: NPM_ABI, logs: receipt.logs, eventName: 'Transfer' })
  const tokenId = minted?.args.tokenId ?? 0n
  const expected = singleSidedLiquidity({ amount: source.principal, side: 'above', tickLower, tickUpper })
  const spent = ethBefore - (await test.getBalance({ address: OWNER })) - gasCost
  check('mint (ETH) succeeds', receipt.status === 'success', `#${tokenId}, ticks ${tickLower}..${tickUpper}${range.changed ? ', fitted' : ''}`)
  check('the new position is the wallet’s', minted?.args.to.toLowerCase() === OWNER.toLowerCase())
  check('with exactly the computed liquidity', (await readV3Liquidity(test, tokenId)) === expected.liquidity)
  check('the pool takes exactly the WETH that liquidity needs', (await wethInPool()) - poolBefore === expected.amountUsed)
  check('the wallet pays exactly that, the rest refunded', spent === expected.amountUsed, `${spent} of ${source.principal} wei`)
  check('nothing left in the position manager', (await test.getBalance({ address: NPM })) === 0n)

  const more = parseEther('0.5')
  const before = await readV3Liquidity(test, tokenId)
  const { receipt: increase } = await send({
    to: NPM,
    data: buildMainnetV3AddCalldata({ target: { kind: 'increase', tokenId }, tickLower, tickUpper, token: 'ETH', amount: more, recipient: OWNER, deadline: deadline() }),
    value: more,
  })
  const grown = (await readV3Liquidity(test, tokenId)) - before
  check('increase (ETH) succeeds', increase.status === 'success')
  check('its liquidity grows by exactly the computed amount', grown === singleSidedLiquidity({ amount: more, side: 'above', tickLower, tickUpper }).liquidity)

  // WETH already in the wallet, which the page prefers: wrap, approve, then add pulling WETH (no value, no refund).
  const wethOf = (address: Hex): Promise<bigint> =>
    test.readContract({ address: MAINNET_TARGET.weth, abi: ERC20_ABI, functionName: 'balanceOf', args: [address] })
  const wethHeld = await wethOf(OWNER)
  await send({ to: MAINNET_TARGET.weth, data: '0xd0e30db0', value: more }) // deposit()
  check('wallet holds the wrapped WETH', (await wethOf(OWNER)) - wethHeld === more)
  await send({ to: MAINNET_TARGET.weth, data: buildApproveCalldata({ spender: NPM, amount: more }) })
  const [wethBefore, liquidityBefore] = [await wethOf(OWNER), await readV3Liquidity(test, tokenId)]
  const { receipt: wethIncrease } = await send({
    to: NPM,
    data: buildMainnetV3AddCalldata({ target: { kind: 'increase', tokenId }, tickLower, tickUpper, token: 'WETH', amount: more, recipient: OWNER, deadline: deadline() }),
  })
  const wethExpected = singleSidedLiquidity({ amount: more, side: 'above', tickLower, tickUpper })
  check('increase (WETH) succeeds', wethIncrease.status === 'success')
  check('its liquidity grows by exactly the computed amount', (await readV3Liquidity(test, tokenId)) - liquidityBefore === wethExpected.liquidity)
  check('the wallet pays exactly that in WETH', wethBefore - (await wethOf(OWNER)) === wethExpected.amountUsed, `${wethExpected.amountUsed} of ${more} wei`)
}

/** Mainnet: the page's v3 add paid in USDC (approve, then mint), with a range above the price. */
async function testMainnetUsdcAdd(): Promise<void> {
  log('\n— Mainnet fork: USDC —')
  const { test, send } = await forkClients(MAINNET_PORT, OWNER)
  const amount = 3_000_000_000n // 3,000 USDC
  const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [OWNER, USDC_BALANCES_SLOT]))
  await test.setStorageAt({ address: MAINNET_TARGET.usdc, index: slot, value: pad(toHex(amount)) })
  const usdcOf = (address: Hex): Promise<bigint> =>
    test.readContract({ address: MAINNET_TARGET.usdc, abi: ERC20_ABI, functionName: 'balanceOf', args: [address] })
  check('wallet funded with USDC on the fork', (await usdcOf(OWNER)) === amount)

  const [, tick] = await test.readContract({ address: MAINNET_TARGET.pool, abi: POOL_ABI, functionName: 'slot0' })
  // USDC-only: the range above the price (USDC is token0).
  const tickLower = Math.ceil(tick / 60) * 60 + 600
  const tickUpper = tickLower + 1200
  await send({ to: MAINNET_TARGET.usdc, data: buildApproveCalldata({ spender: NPM, amount }) })
  const [poolBefore, walletBefore] = [await usdcOf(MAINNET_TARGET.pool), await usdcOf(OWNER)]
  const { receipt } = await send({
    to: NPM,
    data: buildMainnetV3AddCalldata({ target: { kind: 'mint' }, tickLower, tickUpper, token: 'USDC', amount, recipient: OWNER, deadline: deadline() }),
  })
  const [minted] = parseEventLogs({ abi: NPM_ABI, logs: receipt.logs, eventName: 'Transfer' })
  const tokenId = minted?.args.tokenId ?? 0n
  const expected = singleSidedLiquidity({ amount, side: 'below', tickLower, tickUpper })
  check('mint (USDC) succeeds', receipt.status === 'success', `#${tokenId}, ticks ${tickLower}..${tickUpper}`)
  check('with exactly the computed liquidity', (await readV3Liquidity(test, tokenId)) === expected.liquidity)
  check('the pool takes exactly the USDC that liquidity needs', (await usdcOf(MAINNET_TARGET.pool)) - poolBefore === expected.amountUsed)
  check('and the wallet pays exactly that', walletBefore - (await usdcOf(OWNER)) === expected.amountUsed, `${expected.amountUsed} of ${amount}`)
}

describe('Move from Unichain on forks', () => {
  const forks: ChildProcess[] = []
  beforeAll(async () => {
    // The unit-test setup blocks the network; the forks are local.
    enableNetConnect('127.0.0.1')
    forks.push(await startAnvil(MAINNET_RPC, MAINNET_PORT), await startAnvil(UNICHAIN_RPC, UNICHAIN_PORT))
  })
  afterAll(() => {
    forks.forEach((fork) => fork.kill())
  })

  it('removes on Unichain and adds on mainnet v3 0.3% with the exact amounts, in ETH and in USDC', async () => {
    const source = await testUnichainRemove()
    await testMainnetEthAdd(source)
    await testMainnetUsdcAdd()
    expect(failures()).toBe(0)
  })
})
