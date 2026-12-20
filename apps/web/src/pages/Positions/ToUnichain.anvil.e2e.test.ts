import { spawn, type ChildProcess } from 'node:child_process'
import { CHAIN_TO_ADDRESSES_MAP } from '@uniswap/sdk-core'
import { mainnet } from '@universe/chains'
import { USDC_UNICHAIN } from 'uniswap/src/constants/tokens'
import {
  createTestClient,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  http,
  keccak256,
  pad,
  parseAbi,
  parseEther,
  parseEventLogs,
  publicActions,
  toHex,
} from 'viem'
import { principalFromLiquidity, singleSidedLiquidity } from '~/features/Liquidity/MovePosition/buildMoveTransaction'
import { UNICHAIN_TARGET, unichainRange } from '~/features/Liquidity/ToUnichain/toUnichain'
import { expect, getTest } from '~/playwright/fixtures'
import { serveGetPosition, serveGetWalletPositions } from '~/playwright/fixtures/liquidityService'
import { TEST_WALLET_ADDRESS } from '~/playwright/fixtures/wallets'

/**
 * The whole "Move to Unichain" page on forks: a WETH-only mainnet position is minted for the test wallet, then the
 * page's Remove, Bridge and Add are clicked. The bridge's relay can't run between two separate forks, so the test
 * credits the bridged ETH on the Unichain fork (as the relay would) before Add.
 *
 * Needs anvil (`brew install foundry`): the mainnet fork comes from the anvil fixture, the Unichain one (port 8547,
 * where the e2e app's Unichain RPC points) is started here.
 */

const UNICHAIN_PORT = 8547
const UNICHAIN_FORK_URL = process.env.ANVIL_FORK_URL_UNICHAIN ?? 'https://mainnet.unichain.org'

const NPM = CHAIN_TO_ADDRESSES_MAP[1].nonfungiblePositionManagerAddress as Hex
const WETH: Hex = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'
const USDC: Hex = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
const USDC_WETH_005: Hex = '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640'
// Unichain's deposits are held behind its OptimismPortal (in the ETHLockbox on newer OP Stack versions).
const BRIDGE_HOLDERS: Hex[] = [
  '0x0bd48f6B86a26D3a217d0Fa6FfE2B491B956A7a2',
  '0x28CaC9a54B762422239Bac2698ce7aFc72280624',
]
const V4_POSITION_MANAGER = CHAIN_TO_ADDRESSES_MAP[130].v4PositionManagerAddress as Hex
const STATE_VIEW = CHAIN_TO_ADDRESSES_MAP[130].v4StateView as Hex
// Enough for the Add's gas on Unichain; the page waits until the wallet holds the bridged amount besides.
const UNICHAIN_GAS_ETH = parseEther('0.01')

const NPM_ABI = parseAbi([
  'function mint((address token0,address token1,uint24 fee,int24 tickLower,int24 tickUpper,uint256 amount0Desired,uint256 amount1Desired,uint256 amount0Min,uint256 amount1Min,address recipient,uint256 deadline)) payable returns (uint256 tokenId,uint128 liquidity,uint256 amount0,uint256 amount1)',
  'function positions(uint256) view returns (uint96,address,address,address,uint24,int24,int24,uint128 liquidity,uint256,uint256,uint128,uint128)',
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
])
const POOL_ABI = parseAbi([
  'function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)',
  'function liquidity() view returns (uint128)',
])
const STATE_VIEW_ABI = parseAbi(['function getSlot0(bytes32) view returns (uint160,int24,uint24,uint24)'])
const V4_PM_ABI = parseAbi([
  'function getPositionLiquidity(uint256) view returns (uint128)',
  'function nextTokenId() view returns (uint256)',
  'function ownerOf(uint256) view returns (address)',
])

// Stands in for Across' spoke pool on mainnet: the mocked USDC deposit sends the USDC here.
const ACROSS_STAND_IN: Hex = '0x00000000000000000000000000000000000ac205'
// Unichain's USDC is Circle's FiatToken: balances in the mapping at storage slot 9.
const USDC_BALANCES_SLOT = 9n

// The trading API's endpoint, wherever the app reaches it (in dev, through the server's entry-gateway proxy).
const tradingApiPath =
  (endpoint: string) =>
  (url: URL): boolean =>
    url.pathname.endsWith(`/entry-gateway/${endpoint}`) || url.pathname.endsWith(`/v1/${endpoint}`)

const test = getTest({ withAnvil: true })

let unichainFork: ChildProcess | undefined
const unichain = createTestClient({ mode: 'anvil', transport: http(`http://127.0.0.1:${UNICHAIN_PORT}`) }).extend(
  publicActions,
)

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

test.describe(
  'Move to Unichain',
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

    test('moves a mainnet position to a new Unichain position', async ({ page, anvil }) => {
      test.setTimeout(240_000)

      // A range above the ETH price on both chains: WETH-only on mainnet (USDC/WETH, ETH is token1), and, flipped
      // onto Unichain's ETH/USDC, ETH-only there too, as the page requires.
      const [sqrtPriceX96, mainnetTick] = await anvil.readContract({
        address: USDC_WETH_005,
        abi: POOL_ABI,
        functionName: 'slot0',
      })
      const [, unichainTick] = await unichain.readContract({
        address: STATE_VIEW,
        abi: STATE_VIEW_ABI,
        functionName: 'getSlot0',
        args: [UNICHAIN_TARGET.poolId as Hex],
      })
      const tickUpper = Math.min(Math.floor(mainnetTick / 10), Math.floor(-unichainTick / 10)) * 10 - 100
      const tickLower = tickUpper - 300

      await anvil.setErc20Balance({ address: WETH, balance: parseEther('1') })
      await anvil.setErc20Allowance({ address: WETH, spender: NPM })
      const mintHash = await anvil.writeContract({
        address: NPM,
        abi: NPM_ABI,
        functionName: 'mint',
        args: [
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
            recipient: TEST_WALLET_ADDRESS,
            deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
          },
        ],
        account: TEST_WALLET_ADDRESS,
        chain: mainnet,
      })
      const mintReceipt = await anvil.waitForTransactionReceipt({ hash: mintHash })
      const [minted] = parseEventLogs({ abi: NPM_ABI, logs: mintReceipt.logs, eventName: 'Transfer' })
      const tokenId = minted.args.tokenId
      const readLiquidity = async (): Promise<bigint> =>
        (await anvil.readContract({ address: NPM, abi: NPM_ABI, functionName: 'positions', args: [tokenId] }))[7]
      const liquidity = await readLiquidity()
      const principal = principalFromLiquidity({ liquidity, side: 'above', tickLower, tickUpper })

      // The position as the liquidity service would report it, from the fork's state at each request.
      const poolLiquidity = await anvil.readContract({
        address: USDC_WETH_005,
        abi: POOL_ABI,
        functionName: 'liquidity',
      })
      await serveGetPosition({
        page,
        position: async () => {
          const current = await readLiquidity()
          return {
            version: 'V3',
            chainId: 1,
            owner: TEST_WALLET_ADDRESS,
            tokenId: tokenId.toString(),
            poolAddressOrId: USDC_WETH_005,
            feeTier: 500,
            tickLower,
            tickUpper,
            liquidity: current.toString(),
            status: current > 0n ? 'POSITION_STATUS_OPEN' : 'POSITION_STATUS_CLOSED',
            token0Address: USDC,
            token0Metadata: { symbol: 'USDC', name: 'USD Coin', decimals: 6 },
            token1Address: WETH,
            token1Metadata: { symbol: 'WETH', name: 'Wrapped Ether', decimals: 18 },
            tickSpacing: 10,
            currentTick: mainnetTick,
            sqrtPriceX96: sqrtPriceX96.toString(),
            poolLiquidity: poolLiquidity.toString(),
            amount0: '0',
            amount1: (current > 0n
              ? principalFromLiquidity({ liquidity: current, side: 'above', tickLower, tickUpper })
              : 0n
            ).toString(),
            token0UncollectedFees: '0',
            token1UncollectedFees: '0',
            totalApr: 0,
          }
        },
      })
      // No existing Unichain position for the test wallet until the Add mints one; then that one, from the fork.
      let unichainPositions: () => Promise<Record<string, unknown>[]> = async () => []
      await serveGetWalletPositions({ page, positions: () => unichainPositions() })
      // Only a little ETH on Unichain until the bridged ETH "arrives".
      await unichain.setBalance({ address: TEST_WALLET_ADDRESS, value: UNICHAIN_GAS_ETH })

      await page.goto(`/positions/v3/ethereum/${tokenId}/unichain`)

      // 1. Remove: the position is emptied on mainnet.
      await page.getByRole('button', { name: 'Remove', exact: true }).click()
      await expect.poll(readLiquidity, { timeout: 60_000 }).toBe(0n)

      // 2. Bridge: exactly the removed ETH is deposited for Unichain.
      const heldBefore = await Promise.all(BRIDGE_HOLDERS.map((address) => anvil.getBalance({ address })))
      const bridgeButton = page.getByRole('button', { name: 'Bridge', exact: true })
      await expect(bridgeButton).toBeEnabled({ timeout: 60_000 })
      await bridgeButton.click()
      const bridged = async (): Promise<bigint> => {
        const held = await Promise.all(BRIDGE_HOLDERS.map((address) => anvil.getBalance({ address })))
        return held.reduce((sum, balance, index) => sum + balance - heldBefore[index], 0n)
      }
      await expect.poll(bridged, { timeout: 60_000 }).toBe(principal)

      // Before the ETH arrives the add offers what the wallet holds on Unichain, less than the full amount.
      await expect(page.getByText(/ of .* ETH as a new position$/)).toBeVisible()
      // The relay's part: the bridged ETH arrives on Unichain. Refresh shows it without waiting for the poll.
      await unichain.setBalance({ address: TEST_WALLET_ADDRESS, value: UNICHAIN_GAS_ETH + principal })
      await page.getByRole('button', { name: 'Refresh' }).click()
      await expect(page.getByText(/^[\d.,]+ ETH as a new position$/)).toBeVisible({ timeout: 30_000 })

      // 3. Add: a new Unichain position, the wallet's, with all of that ETH.
      const newTokenId = await unichain.readContract({
        address: V4_POSITION_MANAGER,
        abi: V4_PM_ABI,
        functionName: 'nextTokenId',
      })
      const addButton = page.getByRole('button', { name: 'Create position', exact: true })
      await expect(addButton).toBeEnabled({ timeout: 60_000 })
      await addButton.click()
      const range = unichainRange({ tickLower, tickUpper, ethIndex: 1 })
      const expected = singleSidedLiquidity({ amount: principal, side: 'below', ...range })
      await expect
        .poll(
          () =>
            unichain.readContract({
              address: V4_POSITION_MANAGER,
              abi: V4_PM_ABI,
              functionName: 'getPositionLiquidity',
              args: [newTokenId],
            }),
          { timeout: 60_000 },
        )
        .toBe(expected.liquidity)
      const owner = await unichain.readContract({
        address: V4_POSITION_MANAGER,
        abi: V4_PM_ABI,
        functionName: 'ownerOf',
        args: [newTokenId],
      })
      expect(owner.toLowerCase()).toBe(TEST_WALLET_ADDRESS.toLowerCase())

      // Listed now, and checked on-chain: it already holds the moved ETH, so nothing is left to add to it.
      unichainPositions = async () => [
        {
          version: 'V4',
          chainId: UNICHAIN_TARGET.chainId,
          owner: TEST_WALLET_ADDRESS,
          tokenId: newTokenId.toString(),
          poolAddressOrId: UNICHAIN_TARGET.poolId,
          feeTier: UNICHAIN_TARGET.fee,
          ...range,
          liquidity: expected.liquidity.toString(),
          status: 'POSITION_STATUS_OUT_OF_RANGE',
          token0Address: '0x0000000000000000000000000000000000000000',
          token0Metadata: { symbol: 'ETH', name: 'Ethereum', decimals: 18 },
          token1Address: USDC_UNICHAIN.address,
          token1Metadata: { symbol: 'USDC', name: 'USD Coin', decimals: 6 },
          hookAddress: '0x0000000000000000000000000000000000000000',
          tickSpacing: UNICHAIN_TARGET.tickSpacing,
          amount0: principal.toString(),
          amount1: '0',
        },
      ]
      await page.getByRole('button', { name: 'Refresh' }).click()
      await expect(page.getByText(new RegExp(`^#${newTokenId} holds [\\d.,]+ ETH$`))).toBeVisible({ timeout: 30_000 })
      // Minting another instead stays possible, and back.
      await page.getByText('New position', { exact: true }).click()
      await expect(page.getByText(/as a new position/)).toBeVisible()
      await page.getByText(`Use #${newTokenId}`, { exact: true }).click()
      await expect(page.getByText(new RegExp(`^#${newTokenId} holds`))).toBeVisible()
    })

    test('moves a USDC-only mainnet position to a new Unichain position, bridged by Across', async ({
      page,
      anvil,
    }) => {
      test.setTimeout(240_000)

      // A range below the ETH price on both chains: USDC-only on mainnet (USDC is token0 there: the range above the
      // tick), and, flipped onto Unichain's ETH/USDC, USDC-only there too (the price above it).
      const [sqrtPriceX96, mainnetTick] = await anvil.readContract({
        address: USDC_WETH_005,
        abi: POOL_ABI,
        functionName: 'slot0',
      })
      const [, unichainTick] = await unichain.readContract({
        address: STATE_VIEW,
        abi: STATE_VIEW_ABI,
        functionName: 'getSlot0',
        args: [UNICHAIN_TARGET.poolId as Hex],
      })
      const tickLower = Math.ceil(Math.max(mainnetTick, -unichainTick) / 10) * 10 + 100
      const tickUpper = tickLower + 300
      const funded = 5_000_000_000n // 5,000 USDC

      await anvil.setErc20Balance({ address: USDC, balance: funded })
      await anvil.setErc20Allowance({ address: USDC, spender: NPM })
      const mintHash = await anvil.writeContract({
        address: NPM,
        abi: NPM_ABI,
        functionName: 'mint',
        args: [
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
            recipient: TEST_WALLET_ADDRESS,
            deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
          },
        ],
        account: TEST_WALLET_ADDRESS,
        chain: mainnet,
      })
      const mintReceipt = await anvil.waitForTransactionReceipt({ hash: mintHash })
      const [minted] = parseEventLogs({ abi: NPM_ABI, logs: mintReceipt.logs, eventName: 'Transfer' })
      const tokenId = minted.args.tokenId
      const readLiquidity = async (): Promise<bigint> =>
        (await anvil.readContract({ address: NPM, abi: NPM_ABI, functionName: 'positions', args: [tokenId] }))[7]
      const liquidity = await readLiquidity()
      const principal = principalFromLiquidity({ liquidity, side: 'below', tickLower, tickUpper })
      const poolLiquidity = await anvil.readContract({
        address: USDC_WETH_005,
        abi: POOL_ABI,
        functionName: 'liquidity',
      })

      await serveGetPosition({
        page,
        position: async () => {
          const current = await readLiquidity()
          return {
            version: 'V3',
            chainId: 1,
            owner: TEST_WALLET_ADDRESS,
            tokenId: tokenId.toString(),
            poolAddressOrId: USDC_WETH_005,
            feeTier: 500,
            tickLower,
            tickUpper,
            liquidity: current.toString(),
            status: current > 0n ? 'POSITION_STATUS_OPEN' : 'POSITION_STATUS_CLOSED',
            token0Address: USDC,
            token0Metadata: { symbol: 'USDC', name: 'USD Coin', decimals: 6 },
            token1Address: WETH,
            token1Metadata: { symbol: 'WETH', name: 'Wrapped Ether', decimals: 18 },
            tickSpacing: 10,
            currentTick: mainnetTick,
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
      await serveGetWalletPositions({ page, positions: async () => [] })

      // Across via the trading API: an approval for the stand-in until the fork's allowance covers the amount, a bridge
      // quote for what's asked, and a "deposit" sending the USDC to the stand-in.
      let bridgeAmount = 0n
      const allowance = (): Promise<bigint> =>
        anvil.readContract({
          address: USDC,
          abi: erc20Abi,
          functionName: 'allowance',
          args: [TEST_WALLET_ADDRESS, ACROSS_STAND_IN],
        })
      await page.route(tradingApiPath('check_approval'), async (route) => {
        const { amount } = route.request().postDataJSON() as { amount: string }
        const approval =
          (await allowance()) < BigInt(amount)
            ? {
                to: USDC,
                from: TEST_WALLET_ADDRESS,
                data: encodeFunctionData({
                  abi: erc20Abi,
                  functionName: 'approve',
                  args: [ACROSS_STAND_IN, BigInt(amount)],
                }),
                value: '0',
                chainId: 1,
              }
            : null
        await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ requestId: 'e2e', approval }) })
      })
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
              input: { amount: request.amount, token: USDC },
              output: { amount: request.amount, token: USDC_UNICHAIN.address, recipient: TEST_WALLET_ADDRESS },
              tokenInChainId: 1,
              tokenOutChainId: 130,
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
              to: USDC,
              from: TEST_WALLET_ADDRESS,
              data: encodeFunctionData({
                abi: erc20Abi,
                functionName: 'transfer',
                args: [ACROSS_STAND_IN, bridgeAmount],
              }),
              value: '0',
              chainId: 1,
            },
          }),
        })
      })
      // On Unichain: ETH for gas, no USDC until the fill.
      const usdcSlot = keccak256(
        encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [TEST_WALLET_ADDRESS, USDC_BALANCES_SLOT]),
      )
      const setUnichainUsdc = (amount: bigint): Promise<void> =>
        unichain.setStorageAt({ address: USDC_UNICHAIN.address as Hex, index: usdcSlot, value: pad(toHex(amount)) })
      await unichain.setBalance({ address: TEST_WALLET_ADDRESS, value: UNICHAIN_GAS_ETH })
      await setUnichainUsdc(0n)

      await page.goto(`/positions/v3/ethereum/${tokenId}/unichain`)

      // 1. Remove: the position is emptied on mainnet, its USDC to the wallet.
      await page.getByRole('button', { name: 'Remove', exact: true }).click()
      await expect.poll(readLiquidity, { timeout: 60_000 }).toBe(0n)

      // 2. Bridge: Across' approval, then exactly the removed USDC into the (mocked) deposit.
      const usdcOf = (address: Hex): Promise<bigint> =>
        anvil.readContract({ address: USDC, abi: erc20Abi, functionName: 'balanceOf', args: [address] })
      const depositedBefore = await usdcOf(ACROSS_STAND_IN)
      const approveBridge = page.getByRole('button', { name: 'Approve USDC', exact: true })
      await expect(approveBridge).toBeEnabled({ timeout: 60_000 })
      await approveBridge.click()
      await expect.poll(allowance, { timeout: 60_000 }).toBe(principal)
      const bridgeButton = page.getByRole('button', { name: 'Bridge', exact: true })
      await expect(bridgeButton).toBeEnabled({ timeout: 60_000 })
      await bridgeButton.click()
      await expect
        .poll(async () => (await usdcOf(ACROSS_STAND_IN)) - depositedBefore, { timeout: 60_000 })
        .toBe(principal)

      // The fill's part: the USDC arrives on Unichain. The add needs Permit2's two approvals first.
      await setUnichainUsdc(principal)
      await page.getByRole('button', { name: 'Refresh' }).click()
      await expect(page.getByText(/^[\d.,]+ USDC as a new position$/)).toBeVisible({ timeout: 30_000 })
      const approveAdd = page.getByRole('button', { name: 'Approve USDC', exact: true })
      await expect(approveAdd).toBeEnabled({ timeout: 60_000 })
      await approveAdd.click()
      const permit = page.getByRole('button', { name: 'Permit USDC', exact: true })
      await expect(permit).toBeEnabled({ timeout: 60_000 })
      await permit.click()

      // 3. Add: a new Unichain position, the wallet's, with exactly that USDC.
      const newTokenId = await unichain.readContract({
        address: V4_POSITION_MANAGER,
        abi: V4_PM_ABI,
        functionName: 'nextTokenId',
      })
      const addButton = page.getByRole('button', { name: 'Create position', exact: true })
      await expect(addButton).toBeEnabled({ timeout: 60_000 })
      await addButton.click()
      const range = unichainRange({ tickLower, tickUpper, ethIndex: 1 })
      const expected = singleSidedLiquidity({ amount: principal, side: 'above', ...range })
      await expect
        .poll(
          () =>
            unichain.readContract({
              address: V4_POSITION_MANAGER,
              abi: V4_PM_ABI,
              functionName: 'getPositionLiquidity',
              args: [newTokenId],
            }),
          { timeout: 60_000 },
        )
        .toBe(expected.liquidity)
      const owner = await unichain.readContract({
        address: V4_POSITION_MANAGER,
        abi: V4_PM_ABI,
        functionName: 'ownerOf',
        args: [newTokenId],
      })
      expect(owner.toLowerCase()).toBe(TEST_WALLET_ADDRESS.toLowerCase())
    })
  },
)
