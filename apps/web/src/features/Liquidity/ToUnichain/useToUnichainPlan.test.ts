import { PositionStatus, ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { CurrencyAmount } from '@uniswap/sdk-core'
import { UniverseChainId } from '@universe/chains'
import { nativeOnChain, USDC_MAINNET, WRAPPED_NATIVE_CURRENCY } from 'uniswap/src/constants/tokens'
import type { PositionInfo } from 'uniswap/src/features/positions/types'
import { describe, expect, it } from 'vitest'
import { historyRecord } from '~/features/Liquidity/ToUnichain/useToUnichainPlan'

const WETH = WRAPPED_NATIVE_CURRENCY[UniverseChainId.Mainnet]!

// An emptied mainnet v3 USDC/WETH position: USDC is token0, WETH (ETH) token1.
function emptied(overrides: Partial<PositionInfo> = {}): PositionInfo {
  return {
    chainId: UniverseChainId.Mainnet,
    version: ProtocolVersion.V3,
    status: PositionStatus.CLOSED,
    tokenId: '1416622',
    liquidity: '0',
    tickLower: 203940,
    tickUpper: 204240,
    currency0Amount: CurrencyAmount.fromRawAmount(USDC_MAINNET, '0'),
    currency1Amount: CurrencyAmount.fromRawAmount(WETH, '0'),
    ...overrides,
  } as unknown as PositionInfo
}

const mint = (a0: bigint, a1: bigint) => ({ deposited: [a0, a1] as const })
const remove = (a0: bigint, a1: bigint) => ({ withdrawn: [a0, a1] as const })

describe('historyRecord', () => {
  it('takes the token and amount its last removals returned, with its range', () => {
    expect(historyRecord(emptied(), [mint(0n, 3n * 10n ** 18n), remove(0n, 3n * 10n ** 18n)])).toMatchObject({
      token: 'ETH',
      amountWei: (3n * 10n ** 18n).toString(),
      ethIndex: 1,
      tickLower: 203940,
      tickUpper: 204240,
    })
    expect(historyRecord(emptied(), [mint(5_000_000n, 0n), remove(5_000_000n, 0n)])).toMatchObject({
      token: 'USDC',
      amountWei: '5000000',
    })
  })

  it('has none for a removal of both tokens, a position still holding liquidity, or a v4 one paying out WETH', () => {
    expect(historyRecord(emptied(), [mint(5n, 5n), remove(5n, 5n)])).toBeUndefined()
    expect(historyRecord(emptied({ liquidity: '10' }), [mint(0n, 5n), remove(0n, 5n)])).toBeUndefined()
    expect(historyRecord(emptied({ version: ProtocolVersion.V4 }), [mint(0n, 5n), remove(0n, 5n)])).toBeUndefined()
    const nativeV4 = emptied({
      version: ProtocolVersion.V4,
      currency0Amount: CurrencyAmount.fromRawAmount(nativeOnChain(UniverseChainId.Mainnet), '0'),
      currency1Amount: CurrencyAmount.fromRawAmount(USDC_MAINNET, '0'),
    })
    expect(historyRecord(nativeV4, [mint(5n, 0n), remove(5n, 0n)])).toMatchObject({ token: 'ETH', ethIndex: 0 })
  })
})
