/**
 * Fork test of the "Move to Unichain" page's transactions: the page's own calldata builders, sent for real on local
 * anvil copies of Ethereum mainnet and Unichain, as the user's wallet (impersonated). Nothing reaches a real chain.
 *
 *   bunx vitest run -c vitest.fork.config.ts   (from apps/web; needs anvil, `brew install foundry`)
 *
 * Mainnet: a fresh WETH-only USDC/WETH 0.05% position below the price (as the page needs), then the page's Remove
 * (fees to the wallet, principal unwrapped to ETH) and Bridge (native depositETH) transactions.
 * Unichain: the bridged ETH credited (the relay is out of reach of two separate forks), then the page's Add, into the
 * wallet's existing position and as a new one.
 *
 * Env: FORK_OWNER (default: the wallet the feature was built for), FORK_UNICHAIN_POSITION (an existing Unichain
 * ETH/USDC 0.05% position of that wallet, below its range), MAINNET_RPC / UNICHAIN_RPC (fork sources).
 */
import type { ChildProcess } from 'node:child_process'
import { CHAIN_TO_ADDRESSES_MAP } from '@uniswap/sdk-core'
import { enableNetConnect } from 'nock'
import { Pool as V4Pool } from '@uniswap/v4-sdk'
import { nativeOnChain, USDC_UNICHAIN } from 'uniswap/src/constants/tokens'
import { encodeAbiParameters, type Hex, keccak256, pad, parseAbi, parseEther, parseEventLogs, toHex } from 'viem'
import { principalFromLiquidity, singleSidedLiquidity } from '~/features/Liquidity/MovePosition/buildMoveTransaction'
import { buildApproveCalldata } from '~/features/Liquidity/FromUnichain/buildFromUnichainTransactions'
import {
  buildBridgeDepositCalldata,
  buildPermit2ApproveCalldata,
  buildUnichainAddCalldata,
  buildV3RemoveCalldata,
  buildV4RemoveCalldata,
  buildV3RemoveToEthCalldata,
} from '~/features/Liquidity/ToUnichain/buildToUnichainTransactions'
import { UNICHAIN_TARGET, unichainRange } from '~/features/Liquidity/ToUnichain/toUnichain'
import { createChecker, encode, type ForkClient, forkClients as forkClientsAs, startAnvil } from './forkTestUtils'

const OWNER = (process.env.FORK_OWNER ?? '0xA4DDaFf0c5BcC41b11386AF4488a6AC5f2c3ab03') as Hex
const UNICHAIN_POSITION = BigInt(process.env.FORK_UNICHAIN_POSITION ?? '2491472')
const MAINNET_RPC = process.env.MAINNET_RPC ?? 'https://ethereum-rpc.publicnode.com'
const UNICHAIN_RPC = process.env.UNICHAIN_RPC ?? 'https://mainnet.unichain.org'
const MAINNET_PORT = 8645
const UNICHAIN_PORT = 8646

const NPM = CHAIN_TO_ADDRESSES_MAP[1].nonfungiblePositionManagerAddress as Hex
const WETH: Hex = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'
const USDC: Hex = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
const USDC_WETH_005: Hex = '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640'
// Where the bridge's deposits are held (OP Stack's ETHLockbox, behind Unichain's OptimismPortal).
const ETH_LOCKBOX: Hex = '0x28CaC9a54B762422239Bac2698ce7aFc72280624'
const UNICHAIN_ADDRESSES = CHAIN_TO_ADDRESSES_MAP[130] as { v4PositionManagerAddress: string; v4StateView: string }
const V4_POSITION_MANAGER = UNICHAIN_ADDRESSES.v4PositionManagerAddress as Hex
const STATE_VIEW = UNICHAIN_ADDRESSES.v4StateView as Hex
const POOL_MANAGER: Hex = '0x1F98400000000000000000000000000000000004'

const NPM_ABI = parseAbi([
  'function mint((address token0,address token1,uint24 fee,int24 tickLower,int24 tickUpper,uint256 amount0Desired,uint256 amount1Desired,uint256 amount0Min,uint256 amount1Min,address recipient,uint256 deadline)) payable returns (uint256 tokenId,uint128 liquidity,uint256 amount0,uint256 amount1)',
  'function positions(uint256) view returns (uint96,address,address,address,uint24,int24,int24,uint128 liquidity,uint256,uint256,uint128,uint128)',
  'event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
])
const WETH_ABI = parseAbi([
  'function deposit() payable',
  'function approve(address,uint256) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
])
const BRIDGE_ABI = parseAbi(['event ETHDepositInitiated(address indexed from, address indexed to, uint256 amount, bytes extraData)'])
const POOL_ABI = parseAbi(['function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)'])
const STATE_VIEW_ABI = parseAbi(['function getSlot0(bytes32) view returns (uint160,int24,uint24,uint24)'])
const V4_PM_ABI = parseAbi([
  'function getPositionLiquidity(uint256) view returns (uint128)',
  'function nextTokenId() view returns (uint256)',
  'function ownerOf(uint256) view returns (address)',
])

const ERC20_ABI = parseAbi(['function balanceOf(address) view returns (uint256)'])
// Both chains' USDC is Circle's FiatToken, which keeps balances in the mapping at storage slot 9.
const USDC_BALANCES_SLOT = 9n
const PERMIT2: Hex = '0x000000000022D473030F116dDEE9F6B43aC78BA3'

const { log, check, failures } = createChecker()
const forkClients = (port: number) => forkClientsAs(port, OWNER)

async function testMainnet(): Promise<bigint> {
  log('\n— Mainnet fork —')
  const { test, send } = await forkClients(MAINNET_PORT)
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600)
  const [, tick] = await test.readContract({ address: USDC_WETH_005, abi: POOL_ABI, functionName: 'slot0' })
  // USDC is token0, WETH token1: a range wholly below the current tick holds only WETH (ETH price below the range).
  const tickUpper = Math.floor(tick / 10) * 10 - 100
  const tickLower = tickUpper - 300

  await send({ to: WETH, data: encode(WETH_ABI, 'deposit', []), value: parseEther('2') })
  await send({ to: WETH, data: encode(WETH_ABI, 'approve', [NPM, parseEther('2')]) })
  const { receipt: mintReceipt } = await send({
    to: NPM,
    data: encode(NPM_ABI, 'mint', [
      {
        token0: USDC,
        token1: WETH,
        fee: 500,
        tickLower,
        tickUpper,
        amount0Desired: 0n,
        amount1Desired: parseEther('1'),
        amount0Min: 0n,
        amount1Min: 0n,
        recipient: OWNER,
        deadline,
      },
    ]),
  })
  const minted = mintReceipt.logs.find((log) => log.address.toLowerCase() === NPM.toLowerCase() && log.topics.length === 2)
  const tokenId = BigInt(minted?.topics[1] ?? '0x0')
  const position = await test.readContract({ address: NPM, abi: NPM_ABI, functionName: 'positions', args: [tokenId] })
  const liquidity = position[7]
  check('test position minted, WETH only', tokenId > 0n && liquidity > 0n, `#${tokenId}, ticks ${tickLower}..${tickUpper}`)

  // The page's amount: what the remove returns, without fees.
  const principal = principalFromLiquidity({ liquidity, side: 'above', tickLower, tickUpper })
  const ethBefore = await test.getBalance({ address: OWNER })
  const wethBefore = await test.readContract({ address: WETH, abi: WETH_ABI, functionName: 'balanceOf', args: [OWNER] })
  const { receipt: removeReceipt, gasCost: removeGas } = await send({
    to: NPM,
    data: buildV3RemoveToEthCalldata({ tokenId, liquidity, movedIndex: 1, principal, recipient: OWNER, deadline }),
  })
  const ethGained = (await test.getBalance({ address: OWNER })) - ethBefore + removeGas
  const wethAfter = await test.readContract({ address: WETH, abi: WETH_ABI, functionName: 'balanceOf', args: [OWNER] })
  const left = await test.readContract({ address: NPM, abi: NPM_ABI, functionName: 'positions', args: [tokenId] })
  check('remove succeeds', removeReceipt.status === 'success')
  check('remove pays exactly the computed principal, as ETH', ethGained === principal, `${ethGained} wei`)
  check("remove doesn't touch WETH beyond fees (none on a fresh position)", wethAfter === wethBefore)
  check('source position emptied, left open', left[7] === 0n)

  const lockboxBefore = await test.getBalance({ address: ETH_LOCKBOX })
  const { receipt: bridgeReceipt } = await send({
    to: UNICHAIN_TARGET.l1StandardBridge as Hex,
    data: buildBridgeDepositCalldata(),
    value: principal,
  })
  const lockboxGained = (await test.getBalance({ address: ETH_LOCKBOX })) - lockboxBefore
  const [deposit] = parseEventLogs({ abi: BRIDGE_ABI, logs: bridgeReceipt.logs, eventName: 'ETHDepositInitiated' })
  check('bridge deposit succeeds', bridgeReceipt.status === 'success')
  check('bridge locks exactly the principal', lockboxGained === principal, `${lockboxGained} wei`)
  check(
    'and credits it to the same wallet on Unichain',
    deposit?.args.to.toLowerCase() === OWNER.toLowerCase() && deposit.args.amount === principal,
  )

  // What the Unichain side uses: the same prices there (ETH is token0 on Unichain, so the ticks flip).
  testRange = unichainRange({ tickLower, tickUpper, ethIndex: 1 })
  return principal
}

let testRange: { tickLower: number; tickUpper: number } | undefined

/**
 * Where an add's ETH goes: into the pool (the PoolManager holds all v4 pools' ETH) and none left in the position
 * manager, the rest swept back. (The wallet's own balance can't be checked to the wei: the fork charges Unichain's
 * L1 data fee without reporting it in the receipt.)
 */
async function ethFlow(test: ForkClient, tx: () => Promise<unknown>) {
  const [poolBefore, managerBefore] = await Promise.all([
    test.getBalance({ address: POOL_MANAGER }),
    test.getBalance({ address: V4_POSITION_MANAGER }),
  ])
  await tx()
  const [poolAfter, managerAfter] = await Promise.all([
    test.getBalance({ address: POOL_MANAGER }),
    test.getBalance({ address: V4_POSITION_MANAGER }),
  ])
  return { intoPool: poolAfter - poolBefore, leftInManager: managerAfter - managerBefore }
}

async function testUnichain(principal: bigint): Promise<void> {
  log('\n— Unichain fork —')
  const { test, send } = await forkClients(UNICHAIN_PORT)
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600)
  const [sqrtPriceX96, tick] = await test.readContract({
    address: STATE_VIEW,
    abi: STATE_VIEW_ABI,
    functionName: 'getSlot0',
    args: [UNICHAIN_TARGET.poolId],
  })
  const pool = new V4Pool(
    nativeOnChain(130),
    USDC_UNICHAIN,
    UNICHAIN_TARGET.fee,
    UNICHAIN_TARGET.tickSpacing,
    '0x0000000000000000000000000000000000000000',
    sqrtPriceX96.toString(),
    0,
    tick,
  )

  // Into the existing position: its own range, which must be above the price (only ETH goes in).
  const owner = await test.readContract({ address: V4_POSITION_MANAGER, abi: V4_PM_ABI, functionName: 'ownerOf', args: [UNICHAIN_POSITION] })
  const existingRange = { tickLower: -202140, tickUpper: -201840 }
  if (owner.toLowerCase() !== OWNER.toLowerCase() || tick >= existingRange.tickLower) {
    log(`SKIP  add to #${UNICHAIN_POSITION}: not the owner's, or Unichain's price isn't below its range (tick ${tick})`)
  } else {
    // First its accrued fees, with the page's v4 remove at zero liquidity, so the add's ETH can be checked exactly.
    const { receipt: collectReceipt } = await send({
      to: V4_POSITION_MANAGER,
      data: buildV4RemoveCalldata({
        tokenId: UNICHAIN_POSITION,
        liquidity: 0n,
        movedIndex: 0,
        principal: 0n,
        recipient: OWNER,
        deadline,
        currency0: pool.currency0,
        currency1: pool.currency1,
      }),
    })
    check(`fees of #${UNICHAIN_POSITION} collected (v4 remove builder)`, collectReceipt.status === 'success')
    const before = await test.readContract({ address: V4_POSITION_MANAGER, abi: V4_PM_ABI, functionName: 'getPositionLiquidity', args: [UNICHAIN_POSITION] })
    let status = ''
    const flow = await ethFlow(test, async () => {
      const { receipt } = await send({
        to: V4_POSITION_MANAGER,
        data: buildUnichainAddCalldata({ target: { kind: 'increase', tokenId: UNICHAIN_POSITION }, pool, ...existingRange, amount: principal, recipient: OWNER, deadline }),
        value: principal,
      })
      status = receipt.status
    })
    const after = await test.readContract({ address: V4_POSITION_MANAGER, abi: V4_PM_ABI, functionName: 'getPositionLiquidity', args: [UNICHAIN_POSITION] })
    const expected = singleSidedLiquidity({ amount: principal, side: 'below', ...existingRange })
    check(`add to #${UNICHAIN_POSITION} succeeds`, status === 'success')
    check('its liquidity grows by exactly the computed amount', after - before === expected.liquidity, `+${after - before}`)
    check('the pool takes exactly the ETH that liquidity needs', flow.intoPool === expected.amountUsed, `${flow.intoPool} of ${principal} wei`)
    check('the rest is swept back, none left in the position manager', flow.leftInManager === 0n)
  }

  // A new position, with the mainnet test position's range flipped onto Unichain.
  const range = testRange
  if (!range || tick >= range.tickLower) {
    log(`SKIP  mint: Unichain's price isn't below the flipped range (tick ${tick})`)
    return
  }
  const nextId = await test.readContract({ address: V4_POSITION_MANAGER, abi: V4_PM_ABI, functionName: 'nextTokenId' })
  let mintStatus = ''
  const mintFlow = await ethFlow(test, async () => {
    const { receipt } = await send({
      to: V4_POSITION_MANAGER,
      data: buildUnichainAddCalldata({ target: { kind: 'mint' }, pool, ...range, amount: principal, recipient: OWNER, deadline }),
      value: principal,
    })
    mintStatus = receipt.status
  })
  const minted = await test.readContract({ address: V4_POSITION_MANAGER, abi: V4_PM_ABI, functionName: 'ownerOf', args: [nextId] })
  const liquidity = await test.readContract({ address: V4_POSITION_MANAGER, abi: V4_PM_ABI, functionName: 'getPositionLiquidity', args: [nextId] })
  const expected = singleSidedLiquidity({ amount: principal, side: 'below', ...range })
  check('mint succeeds', mintStatus === 'success', `#${nextId}, ticks ${range.tickLower}..${range.tickUpper}`)
  check('the new position is the wallet’s', minted.toLowerCase() === OWNER.toLowerCase())
  check('with exactly the computed liquidity', liquidity === expected.liquidity, `${liquidity}`)
  check('the pool takes exactly the ETH that liquidity needs', mintFlow.intoPool === expected.amountUsed, `${mintFlow.intoPool} of ${principal} wei`)
  check('the rest is swept back, none left in the position manager', mintFlow.leftInManager === 0n)
}

/** Gives `owner` exactly `amount` of a FiatToken (USDC) on a fork, through its balances mapping. */
async function setUsdc(test: ForkClient, usdc: Hex, amount: bigint): Promise<void> {
  const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [OWNER, USDC_BALANCES_SLOT]))
  await test.setStorageAt({ address: usdc, index: slot, value: pad(toHex(amount)) })
}

/**
 * USDC: a USDC-only mainnet position (the ETH price above its range) removed with the page's v3 remove, then, on
 * Unichain, the page's two approvals (USDC to Permit2, Permit2 to the position manager) and its USDC add, as a new
 * position in the same prices. (The bridge is Across, from the trading API: not the page's own calldata.)
 */
async function testUsdcMove(): Promise<void> {
  log('\n— USDC: mainnet fork —')
  const { test, send } = await forkClients(MAINNET_PORT)
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600)
  const usdcOf = (client: ForkClient, address: Hex, token: Hex): Promise<bigint> =>
    client.readContract({ address: token, abi: ERC20_ABI, functionName: 'balanceOf', args: [address] })
  const funded = 5_000_000_000n // 5,000 USDC
  await setUsdc(test, USDC, funded)
  check('wallet funded with USDC on the mainnet fork', (await usdcOf(test, OWNER, USDC)) === funded)

  const [, tick] = await test.readContract({ address: USDC_WETH_005, abi: POOL_ABI, functionName: 'slot0' })
  // USDC is token0: a range wholly above the current tick holds only USDC (the ETH price above the range).
  const tickLower = Math.ceil(tick / 10) * 10 + 100
  const tickUpper = tickLower + 300
  await send({ to: USDC, data: buildApproveCalldata({ spender: NPM, amount: funded }) })
  const { receipt: mintReceipt } = await send({
    to: NPM,
    data: encode(NPM_ABI, 'mint', [
      {
        token0: USDC,
        token1: WETH,
        fee: 500,
        tickLower,
        tickUpper,
        amount0Desired: funded,
        amount1Desired: 0n,
        amount0Min: 0n,
        amount1Min: 0n,
        recipient: OWNER,
        deadline,
      },
    ]),
  })
  const minted = mintReceipt.logs.find((log) => log.address.toLowerCase() === NPM.toLowerCase() && log.topics.length === 2)
  const tokenId = BigInt(minted?.topics[1] ?? '0x0')
  const liquidity = (await test.readContract({ address: NPM, abi: NPM_ABI, functionName: 'positions', args: [tokenId] }))[7]
  check('test position minted, USDC only', tokenId > 0n && liquidity > 0n, `#${tokenId}, ticks ${tickLower}..${tickUpper}`)

  const principal = principalFromLiquidity({ liquidity, side: 'below', tickLower, tickUpper })
  const usdcBefore = await usdcOf(test, OWNER, USDC)
  const { receipt: removeReceipt } = await send({
    to: NPM,
    data: buildV3RemoveCalldata({ tokenId, liquidity, movedIndex: 0, principal, recipient: OWNER, deadline }),
  })
  const usdcGained = (await usdcOf(test, OWNER, USDC)) - usdcBefore
  const left = await test.readContract({ address: NPM, abi: NPM_ABI, functionName: 'positions', args: [tokenId] })
  check('remove (USDC) succeeds', removeReceipt.status === 'success')
  check('remove pays exactly the computed principal, as USDC', usdcGained === principal, `${usdcGained}`)
  check('source position emptied, left open', left[7] === 0n)

  log('\n— USDC: Unichain fork —')
  const unichain = await forkClients(UNICHAIN_PORT)
  const usdcUnichain = USDC_UNICHAIN.address as Hex
  await setUsdc(unichain.test, usdcUnichain, principal)
  check('the bridged USDC credited on the Unichain fork', (await usdcOf(unichain.test, OWNER, usdcUnichain)) === principal)
  const [sqrtPriceX96, unichainTick] = await unichain.test.readContract({
    address: STATE_VIEW,
    abi: STATE_VIEW_ABI,
    functionName: 'getSlot0',
    args: [UNICHAIN_TARGET.poolId],
  })
  const range = unichainRange({ tickLower, tickUpper, ethIndex: 1 })
  if (unichainTick < range.tickUpper) {
    check('Unichain price above the flipped range (USDC only)', false, `tick ${unichainTick}, range ${range.tickLower}..${range.tickUpper}`)
    return
  }
  const pool = new V4Pool(
    nativeOnChain(130),
    USDC_UNICHAIN,
    UNICHAIN_TARGET.fee,
    UNICHAIN_TARGET.tickSpacing,
    '0x0000000000000000000000000000000000000000',
    sqrtPriceX96.toString(),
    0,
    unichainTick,
  )
  await unichain.send({ to: usdcUnichain, data: buildApproveCalldata({ spender: PERMIT2, amount: principal }) })
  await unichain.send({
    to: PERMIT2,
    data: buildPermit2ApproveCalldata({
      token: usdcUnichain,
      spender: V4_POSITION_MANAGER,
      amount: principal,
      expiration: Math.floor(Date.now() / 1000) + 86_400,
    }),
  })
  const newTokenId = await unichain.test.readContract({ address: V4_POSITION_MANAGER, abi: V4_PM_ABI, functionName: 'nextTokenId' })
  const [poolBefore, walletBefore] = [await usdcOf(unichain.test, POOL_MANAGER, usdcUnichain), await usdcOf(unichain.test, OWNER, usdcUnichain)]
  const { receipt: addReceipt } = await unichain.send({
    to: V4_POSITION_MANAGER,
    data: buildUnichainAddCalldata({ target: { kind: 'mint' }, pool, ...range, token: 'USDC', amount: principal, recipient: OWNER, deadline }),
  })
  const expected = singleSidedLiquidity({ amount: principal, side: 'above', ...range })
  const added = await unichain.test.readContract({ address: V4_POSITION_MANAGER, abi: V4_PM_ABI, functionName: 'getPositionLiquidity', args: [newTokenId] })
  check('mint (USDC) succeeds', addReceipt.status === 'success', `#${newTokenId}, ticks ${range.tickLower}..${range.tickUpper}`)
  check('with exactly the computed liquidity', added === expected.liquidity)
  check('the pool takes exactly the USDC that liquidity needs', (await usdcOf(unichain.test, POOL_MANAGER, usdcUnichain)) - poolBefore === expected.amountUsed)
  check('and the wallet pays exactly that', walletBefore - (await usdcOf(unichain.test, OWNER, usdcUnichain)) === expected.amountUsed, `${expected.amountUsed} of ${principal}`)
}

describe('Move to Unichain on forks', () => {
  const forks: ChildProcess[] = []
  beforeAll(async () => {
    // The unit-test setup blocks the network; the forks are local.
    enableNetConnect('127.0.0.1')
    forks.push(await startAnvil(MAINNET_RPC, MAINNET_PORT), await startAnvil(UNICHAIN_RPC, UNICHAIN_PORT))
  })
  afterAll(() => {
    forks.forEach((fork) => fork.kill())
  })

  it('removes, bridges, and adds on Unichain with the exact amounts, for ETH and for USDC', async () => {
    const principal = await testMainnet()
    await testUnichain(principal)
    await testUsdcMove()
    expect(failures()).toBe(0)
  })
})
