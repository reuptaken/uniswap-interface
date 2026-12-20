import { TickMath } from '@uniswap/v3-sdk'
import { Pool as V4Pool } from '@uniswap/v4-sdk'
import { UniverseChainId } from '@universe/chains'
import { ZERO_ADDRESS } from 'uniswap/src/constants/misc'
import { nativeOnChain, USDC_MAINNET, USDC_UNICHAIN } from 'uniswap/src/constants/tokens'
import { decodeAbiParameters, decodeFunctionData, type Hex } from 'viem'
import { describe, expect, it } from 'vitest'
import { V3_POSITION_MANAGER_ABI } from '~/features/Liquidity/MovePosition/buildMoveTransaction'
import {
  buildBridgeDepositCalldata,
  buildPermit2ApproveCalldata,
  buildUnichainAddCalldata,
  buildV3RemoveCalldata,
  buildV3RemoveToEthCalldata,
  buildV4RemoveCalldata,
} from '~/features/Liquidity/ToUnichain/buildToUnichainTransactions'

const WALLET: Hex = '0x00000000000000000000000000000000000000AA'
const PRINCIPAL = 3n * 10n ** 18n
const REMOVE = {
  tokenId: 1416402n,
  liquidity: 123_456_789n,
  principal: PRINCIPAL,
  recipient: WALLET,
  deadline: 1_800_000_000n,
}

const STEP_ABI = [
  ...V3_POSITION_MANAGER_ABI,
  {
    type: 'function',
    name: 'unwrapWETH9',
    stateMutability: 'payable',
    inputs: [
      { name: 'amountMinimum', type: 'uint256' },
      { name: 'recipient', type: 'address' },
    ],
    outputs: [],
  },
] as const

const MODIFY_LIQUIDITIES_ABI = [
  {
    type: 'function',
    name: 'modifyLiquidities',
    stateMutability: 'payable',
    inputs: [
      { name: 'unlockData', type: 'bytes' },
      { name: 'deadline', type: 'uint256' },
    ],
    outputs: [],
  },
] as const

function v4Actions(data: Hex): string {
  const { args } = decodeFunctionData({ abi: MODIFY_LIQUIDITIES_ABI, data })
  const [actions] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], args[0])
  return actions
}

describe('buildV3RemoveToEthCalldata', () => {
  const data = buildV3RemoveToEthCalldata({ ...REMOVE, movedIndex: 1 })
  const { args } = decodeFunctionData({ abi: V3_POSITION_MANAGER_ABI, data })
  const steps = (args[0] as Hex[]).map((call) => decodeFunctionData({ abi: STEP_ABI, data: call }))

  it('collects the fees to the wallet first, then takes the liquidity out and unwraps its WETH to ETH', () => {
    expect(steps.map((step) => step.functionName)).toEqual(['collect', 'decreaseLiquidity', 'collect', 'unwrapWETH9'])
    // Fees as they are (WETH stays WETH), to the wallet.
    expect(steps[0].args[0]).toMatchObject({ tokenId: REMOVE.tokenId, recipient: WALLET })
    // The principal stays in the position manager (zero recipient), to be unwrapped.
    expect(steps[2].args[0]).toMatchObject({ recipient: ZERO_ADDRESS })
    expect(steps[3].args[1]).toBe(WALLET)
  })

  it('removes all the liquidity, and only ever the ETH it expects (rounding aside)', () => {
    expect(steps[1].args[0]).toMatchObject({ liquidity: REMOVE.liquidity, amount0Min: 0n })
    const { amount1Min } = steps[1].args[0] as { amount1Min: bigint }
    expect(amount1Min).toBeLessThan(PRINCIPAL)
    expect(amount1Min).toBeGreaterThan((PRINCIPAL * 9_998n) / 10_000n)
    expect(steps[3].args[0]).toBe(amount1Min)
  })
})

describe('buildV3RemoveCalldata', () => {
  const usdc = 5_000_000_000n
  const data = buildV3RemoveCalldata({ ...REMOVE, principal: usdc, movedIndex: 0 })
  const { args } = decodeFunctionData({ abi: V3_POSITION_MANAGER_ABI, data })
  const steps = (args[0] as Hex[]).map((call) => decodeFunctionData({ abi: STEP_ABI, data: call }))

  it('takes all the liquidity out, then everything owed (fees included) to the wallet, USDC as it is', () => {
    expect(steps.map((step) => step.functionName)).toEqual(['decreaseLiquidity', 'collect'])
    expect(steps[0].args[0]).toMatchObject({ liquidity: REMOVE.liquidity, amount1Min: 0n })
    const { amount0Min } = steps[0].args[0] as { amount0Min: bigint }
    expect(amount0Min).toBeLessThan(usdc)
    expect(amount0Min).toBeGreaterThan((usdc * 9_998n) / 10_000n)
    expect(steps[1].args[0]).toMatchObject({ tokenId: REMOVE.tokenId, recipient: WALLET })
  })
})

describe('buildV4RemoveCalldata', () => {
  it('decreases everything and takes both tokens to the wallet', () => {
    const data = buildV4RemoveCalldata({
      ...REMOVE,
      movedIndex: 0,
      currency0: nativeOnChain(UniverseChainId.Mainnet),
      currency1: USDC_MAINNET,
    })
    // DECREASE_LIQUIDITY (0x01), TAKE_PAIR (0x11).
    expect(v4Actions(data)).toBe('0x0111')
  })
})

describe('buildUnichainAddCalldata', () => {
  // The price below the range, so only ETH (token0) goes in.
  const pool = new V4Pool(
    nativeOnChain(UniverseChainId.Unichain),
    USDC_UNICHAIN,
    500,
    10,
    ZERO_ADDRESS,
    TickMath.getSqrtRatioAtTick(-203863).toString(),
    0,
    -203863,
  )
  const add = { pool, tickLower: -202140, tickUpper: -201840, amount: PRINCIPAL, recipient: WALLET, deadline: 1n }

  it('adds to an existing position, settles either way round, and sweeps unused ETH back', () => {
    const data = buildUnichainAddCalldata({ ...add, target: { kind: 'increase', tokenId: 2491472n } })
    // INCREASE_LIQUIDITY (0x00), CLOSE_CURRENCY (0x12) ×2, SWEEP (0x14).
    expect(v4Actions(data)).toBe('0x00121214')
  })

  it('mints when there is none with this range', () => {
    const data = buildUnichainAddCalldata({ ...add, target: { kind: 'mint' } })
    // MINT_POSITION (0x02), CLOSE_CURRENCY (0x12) ×2, SWEEP (0x14).
    expect(v4Actions(data)).toBe('0x02121214')
  })

  it('adds USDC (token1) pulled through Permit2, with nothing to sweep back', () => {
    const usdc = { ...add, token: 'USDC' as const, amount: 5_000_000_000n, tickLower: -205000, tickUpper: -204700 }
    // MINT_POSITION (0x02), CLOSE_CURRENCY (0x12) ×2.
    expect(v4Actions(buildUnichainAddCalldata({ ...usdc, target: { kind: 'mint' } }))).toBe('0x021212')
    // INCREASE_LIQUIDITY (0x00), CLOSE_CURRENCY (0x12) ×2.
    expect(v4Actions(buildUnichainAddCalldata({ ...usdc, target: { kind: 'increase', tokenId: 7n } }))).toBe('0x001212')
  })
})

describe('buildPermit2ApproveCalldata', () => {
  it("sets Permit2's own allowance: token, spender, exact amount, expiry", () => {
    const abi = [
      {
        type: 'function',
        name: 'approve',
        stateMutability: 'nonpayable',
        inputs: [
          { name: 'token', type: 'address' },
          { name: 'spender', type: 'address' },
          { name: 'amount', type: 'uint160' },
          { name: 'expiration', type: 'uint48' },
        ],
        outputs: [],
      },
    ] as const
    const data = buildPermit2ApproveCalldata({
      token: USDC_UNICHAIN.address as Hex,
      spender: WALLET,
      amount: 5n,
      expiration: 9,
    })
    const { functionName, args } = decodeFunctionData({ abi, data })
    expect(functionName).toBe('approve')
    expect(args).toEqual([USDC_UNICHAIN.address, WALLET, 5n, 9])
  })
})

describe('buildBridgeDepositCalldata', () => {
  it("calls the native bridge's depositETH: the value goes to the same address on Unichain", () => {
    const abi = [
      {
        type: 'function',
        name: 'depositETH',
        stateMutability: 'payable',
        inputs: [
          { name: '_minGasLimit', type: 'uint32' },
          { name: '_extraData', type: 'bytes' },
        ],
        outputs: [],
      },
    ] as const
    const { functionName, args } = decodeFunctionData({ abi, data: buildBridgeDepositCalldata() })
    expect(functionName).toBe('depositETH')
    expect(args).toEqual([200_000, '0x'])
  })
})
