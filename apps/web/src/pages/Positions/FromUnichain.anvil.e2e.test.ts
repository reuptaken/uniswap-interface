import { spawn, type ChildProcess } from 'node:child_process'
import { CHAIN_TO_ADDRESSES_MAP } from '@uniswap/sdk-core'
import { Pool as V4Pool } from '@uniswap/v4-sdk'
import { nativeOnChain, USDC_UNICHAIN } from 'uniswap/src/constants/tokens'
import { createTestClient, type Hex, http, parseAbi, parseEther, publicActions, walletActions, zeroAddress } from 'viem'
import { MAINNET_TARGET } from '~/features/Liquidity/FromUnichain/fromUnichain'
import { principalFromLiquidity, singleSidedLiquidity } from '~/features/Liquidity/MovePosition/buildMoveTransaction'
import { buildUnichainAddCalldata } from '~/features/Liquidity/ToUnichain/buildToUnichainTransactions'
import { UNICHAIN_TARGET } from '~/features/Liquidity/ToUnichain/toUnichain'
import { expect, getTest } from '~/playwright/fixtures'
import { serveGetPosition, serveGetWalletPositions } from '~/playwright/fixtures/liquidityService'
import { TEST_WALLET_ADDRESS } from '~/playwright/fixtures/wallets'

/**
 * The whole "Move to Ethereum" page on forks: an ETH-only Unichain v4 position is minted for the test wallet, then the
 * page's Remove, Bridge and Add are clicked. Across can't fill between two separate forks, so the trading API's bridge
 * quote and transaction are mocked (the "deposit" sends the ETH to a stand-in address), and the test credits WETH on
 * the mainnet fork as the fill would (WETH, which the add prefers over ETH).
 *
 * Needs anvil (`brew install foundry`): the mainnet fork comes from the anvil fixture, the Unichain one (port 8547,
 * where the e2e app's Unichain RPC points) is started here.
 */

const UNICHAIN_PORT = 8547
const UNICHAIN_FORK_URL = process.env.ANVIL_FORK_URL_UNICHAIN ?? 'https://mainnet.unichain.org'

const NPM = CHAIN_TO_ADDRESSES_MAP[1].nonfungiblePositionManagerAddress as Hex
const V4_POSITION_MANAGER = CHAIN_TO_ADDRESSES_MAP[130].v4PositionManagerAddress as Hex
const STATE_VIEW = CHAIN_TO_ADDRESSES_MAP[130].v4StateView as Hex
// Stands in for Across' spoke pool: the mocked deposit sends the ETH here.
const ACROSS_STAND_IN: Hex = '0x00000000000000000000000000000000000ac205'
// The mainnet 0.3% pool's tick spacing: the Unichain range is picked on it, so it moves over unchanged.
const SPACING = 60

const NPM_ABI = parseAbi([
  'function positions(uint256) view returns (uint96,address,address,address,uint24,int24,int24,uint128 liquidity,uint256,uint256,uint128,uint128)',
  'function balanceOf(address) view returns (uint256)',
  'function tokenOfOwnerByIndex(address,uint256) view returns (uint256)',
])
const ERC20_ABI = parseAbi(['function balanceOf(address) view returns (uint256)'])
const POOL_ABI = parseAbi(['function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)'])
const STATE_VIEW_ABI = parseAbi([
  'function getSlot0(bytes32) view returns (uint160,int24,uint24,uint24)',
  'function getLiquidity(bytes32) view returns (uint128)',
])
const V4_PM_ABI = parseAbi([
  'function getPositionLiquidity(uint256) view returns (uint128)',
  'function nextTokenId() view returns (uint256)',
])

const test = getTest({ withAnvil: true })

let unichainFork: ChildProcess | undefined
const unichain = createTestClient({ mode: 'anvil', transport: http(`http://127.0.0.1:${UNICHAIN_PORT}`) })
  .extend(publicActions)
  .extend(walletActions)

async function startUnichainFork(): Promise<void> {
  unichainFork = spawn('anvil', ['--fork-url', UNICHAIN_FORK_URL, '--port', String(UNICHAIN_PORT), '--silent'], {
    stdio: 'ignore',
  })
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      await unichain.getChainId()
      return
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }
  throw new Error(`Unichain fork did not start on port ${UNICHAIN_PORT}`)
}

// The trading API's endpoint, wherever the app reaches it (in dev, through the server's entry-gateway proxy).
const tradingApiPath =
  (endpoint: string) =>
  (url: URL): boolean =>
    url.pathname.endsWith(`/entry-gateway/${endpoint}`) || url.pathname.endsWith(`/v1/${endpoint}`)

const deadline = (): bigint => BigInt(Math.floor(Date.now() / 1000) + 3600)

test.describe(
  'Move to Ethereum',
  {
    tag: '@team:apps-lp',
    annotation: [
      { type: 'DD_TAGS[team]', description: 'apps-lp' },
      { type: 'DD_TAGS[test.type]', description: 'web-e2e' },
    ],
  },
  () => {
    test.beforeAll(startUnichainFork)
    test.afterAll(() => {
      unichainFork?.kill()
    })

    test('moves a Unichain ETH position to a new mainnet v3 0.3% position, paid in WETH', async ({ page, anvil }) => {
      test.setTimeout(240_000)

      // A range above the ETH price on Unichain (ETH-only there) whose flip, [-upper, -lower], is below mainnet's
      // price (WETH-only there), on the mainnet pool's spacing.
      const [sqrtPriceX96, unichainTick] = await unichain.readContract({
        address: STATE_VIEW,
        abi: STATE_VIEW_ABI,
        functionName: 'getSlot0',
        args: [UNICHAIN_TARGET.poolId as Hex],
      })
      const [, mainnetTick] = await anvil.readContract({
        address: MAINNET_TARGET.pool,
        abi: POOL_ABI,
        functionName: 'slot0',
      })
      const tickLower = Math.ceil(Math.max(unichainTick, -mainnetTick) / SPACING) * SPACING + 10 * SPACING
      const tickUpper = tickLower + 10 * SPACING

      const pool = new V4Pool(
        nativeOnChain(130),
        USDC_UNICHAIN,
        UNICHAIN_TARGET.fee,
        UNICHAIN_TARGET.tickSpacing,
        zeroAddress,
        sqrtPriceX96.toString(),
        0,
        unichainTick,
      )
      const tokenId = await unichain.readContract({
        address: V4_POSITION_MANAGER,
        abi: V4_PM_ABI,
        functionName: 'nextTokenId',
      })
      await unichain.setBalance({ address: TEST_WALLET_ADDRESS, value: parseEther('10') })
      const mintHash = await unichain.sendTransaction({
        account: TEST_WALLET_ADDRESS,
        chain: null,
        to: V4_POSITION_MANAGER,
        data: buildUnichainAddCalldata({
          target: { kind: 'mint' },
          pool,
          tickLower,
          tickUpper,
          amount: parseEther('1'),
          recipient: TEST_WALLET_ADDRESS,
          deadline: deadline(),
        }),
        value: parseEther('1'),
      })
      await unichain.waitForTransactionReceipt({ hash: mintHash })
      const readSourceLiquidity = (): Promise<bigint> =>
        unichain.readContract({
          address: V4_POSITION_MANAGER,
          abi: V4_PM_ABI,
          functionName: 'getPositionLiquidity',
          args: [tokenId],
        })
      const liquidity = await readSourceLiquidity()
      const principal = principalFromLiquidity({ liquidity, side: 'below', tickLower, tickUpper })
      const poolLiquidity = await unichain.readContract({
        address: STATE_VIEW,
        abi: STATE_VIEW_ABI,
        functionName: 'getLiquidity',
        args: [UNICHAIN_TARGET.poolId as Hex],
      })

      // The source as the liquidity service would report it, from the Unichain fork at each request.
      await serveGetPosition({
        page,
        position: async () => {
          const current = await readSourceLiquidity()
          return {
            version: 'V4',
            chainId: UNICHAIN_TARGET.chainId,
            owner: TEST_WALLET_ADDRESS,
            tokenId: tokenId.toString(),
            poolAddressOrId: UNICHAIN_TARGET.poolId,
            feeTier: UNICHAIN_TARGET.fee,
            tickLower,
            tickUpper,
            liquidity: current.toString(),
            status: current > 0n ? 'POSITION_STATUS_OUT_OF_RANGE' : 'POSITION_STATUS_CLOSED',
            token0Address: zeroAddress,
            token0Metadata: { symbol: 'ETH', name: 'Ethereum', decimals: 18 },
            token1Address: USDC_UNICHAIN.address,
            token1Metadata: { symbol: 'USDC', name: 'USD Coin', decimals: 6 },
            hookAddress: zeroAddress,
            tickSpacing: UNICHAIN_TARGET.tickSpacing,
            currentTick: unichainTick,
            sqrtPriceX96: sqrtPriceX96.toString(),
            poolLiquidity: poolLiquidity.toString(),
            amount0: (current > 0n
              ? principalFromLiquidity({ liquidity: current, side: 'below', tickLower, tickUpper })
              : 0n
            ).toString(),
            amount1: '0',
            token0UncollectedFees: '0',
            token1UncollectedFees: '0',
            totalApr: 0,
          }
        },
      })
      // No mainnet position in the target range until the Add mints one; then that one, from the fork.
      let mainnetPositions: () => Promise<Record<string, unknown>[]> = async () => []
      await serveGetWalletPositions({ page, positions: () => mainnetPositions() })

      // Across via the trading API: a bridge quote for what's asked, and a "deposit" sending it to the stand-in.
      let bridgeAmount = 0n
      await page.route(tradingApiPath('quote'), async (route) => {
        const request = route.request().postDataJSON() as { amount: string }
        bridgeAmount = BigInt(request.amount)
        await route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            requestId: 'e2e',
            routing: 'BRIDGE',
            quote: {
              quoteId: 'e2e-bridge',
              quoteTimestamp: Date.now(),
              swapper: TEST_WALLET_ADDRESS,
              tradeType: 'EXACT_INPUT',
              input: { amount: request.amount, token: zeroAddress },
              output: { amount: request.amount, token: zeroAddress, recipient: TEST_WALLET_ADDRESS },
              tokenInChainId: 130,
              tokenOutChainId: 1,
              estimatedFillTimeMs: 8000,
            },
          }),
        })
      })
      await page.route(tradingApiPath('swap'), async (route) => {
        await route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            requestId: 'e2e',
            swap: {
              to: ACROSS_STAND_IN,
              from: TEST_WALLET_ADDRESS,
              data: '0x',
              value: bridgeAmount.toString(),
              chainId: 130,
            },
          }),
        })
      })

      // Mainnet starts with ETH (the fork's test wallet) but no WETH, and no WETH allowance for the position manager.
      await anvil.setErc20Balance({ address: MAINNET_TARGET.weth, balance: 0n })
      await anvil.setErc20Allowance({ address: MAINNET_TARGET.weth, spender: NPM, amount: 0n })

      // Opened from the position's page, as a modal.
      await page.goto(`/positions/v4/unichain/${tokenId}`)
      await page.getByRole('button', { name: 'To Ethereum', exact: true }).click()
      const move = page.getByRole('dialog')
      await expect(move.getByText('Move to Ethereum', { exact: true })).toBeVisible({ timeout: 30_000 })

      // With all of it already on mainnet (as ETH), the add is offered at once, in full.
      await expect(move.getByText(/^[\d.,]+ ETH as a new position$/)).toBeVisible({ timeout: 60_000 })

      // 1. Remove: the source is emptied on Unichain.
      await move.getByRole('button', { name: 'Remove', exact: true }).click()
      await expect.poll(readSourceLiquidity, { timeout: 60_000 }).toBe(0n)

      // 2. Bridge: exactly the removed ETH goes into the (mocked) Across deposit.
      const depositedBefore = await unichain.getBalance({ address: ACROSS_STAND_IN })
      const bridgeButton = move.getByRole('button', { name: 'Bridge', exact: true })
      await expect(bridgeButton).toBeEnabled({ timeout: 60_000 })
      await bridgeButton.click()
      await expect
        .poll(async () => (await unichain.getBalance({ address: ACROSS_STAND_IN })) - depositedBefore, {
          timeout: 60_000,
        })
        .toBe(principal)

      // The fill's part: WETH arrives on mainnet. The add prefers it over ETH, after an approval.
      await anvil.setErc20Balance({ address: MAINNET_TARGET.weth, balance: principal })
      await move.getByRole('button', { name: 'Refresh' }).click()
      await expect(move.getByText(/^[\d.,]+ WETH as a new position$/)).toBeVisible({ timeout: 30_000 })
      const approveButton = move.getByRole('button', { name: 'Approve WETH', exact: true })
      await expect(approveButton).toBeEnabled({ timeout: 30_000 })
      await approveButton.click()

      // 3. Add: a new mainnet position, the wallet's, with exactly that WETH.
      const ownedBefore = await anvil.readContract({
        address: NPM,
        abi: NPM_ABI,
        functionName: 'balanceOf',
        args: [TEST_WALLET_ADDRESS],
      })
      const addButton = move.getByRole('button', { name: 'Create position', exact: true })
      await expect(addButton).toBeEnabled({ timeout: 60_000 })
      await addButton.click()
      await expect
        .poll(
          () =>
            anvil.readContract({ address: NPM, abi: NPM_ABI, functionName: 'balanceOf', args: [TEST_WALLET_ADDRESS] }),
          { timeout: 60_000 },
        )
        .toBe(ownedBefore + 1n)
      const newTokenId = await anvil.readContract({
        address: NPM,
        abi: NPM_ABI,
        functionName: 'tokenOfOwnerByIndex',
        args: [TEST_WALLET_ADDRESS, ownedBefore],
      })
      const range = { tickLower: -tickUpper, tickUpper: -tickLower }
      const expected = singleSidedLiquidity({ amount: principal, side: 'above', ...range })
      const minted = await anvil.readContract({
        address: NPM,
        abi: NPM_ABI,
        functionName: 'positions',
        args: [newTokenId],
      })
      expect(minted[5]).toBe(range.tickLower)
      expect(minted[6]).toBe(range.tickUpper)
      expect(minted[7]).toBe(expected.liquidity)
      const wethLeft = await anvil.readContract({
        address: MAINNET_TARGET.weth,
        abi: ERC20_ABI,
        functionName: 'balanceOf',
        args: [TEST_WALLET_ADDRESS],
      })
      expect(principal - wethLeft).toBe(expected.amountUsed)

      // Listed now, and checked on-chain: it already holds the moved amount, so nothing is left to add to it.
      mainnetPositions = async () => [
        {
          version: 'V3',
          chainId: 1,
          owner: TEST_WALLET_ADDRESS,
          tokenId: newTokenId.toString(),
          poolAddressOrId: MAINNET_TARGET.pool,
          feeTier: MAINNET_TARGET.fee,
          ...range,
          liquidity: expected.liquidity.toString(),
          status: 'POSITION_STATUS_OUT_OF_RANGE',
          token0Address: MAINNET_TARGET.usdc,
          token0Metadata: { symbol: 'USDC', name: 'USD Coin', decimals: 6 },
          token1Address: MAINNET_TARGET.weth,
          token1Metadata: { symbol: 'WETH', name: 'Wrapped Ether', decimals: 18 },
          tickSpacing: SPACING,
          amount0: '0',
          amount1: expected.amountUsed.toString(),
        },
      ]
      await move.getByRole('button', { name: 'Refresh' }).click()
      await expect(move.getByText(new RegExp(`^#${newTokenId} holds [\\d.,]+ ETH$`))).toBeVisible({ timeout: 30_000 })
      await expect(move.getByText('New position', { exact: true })).toBeVisible()
    })
  },
)
