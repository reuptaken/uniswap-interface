import { PositionStatus, ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { CurrencyAmount } from '@uniswap/sdk-core'
import { UniverseChainId } from '@universe/chains'
import { nativeOnChain, USDC_UNICHAIN } from 'uniswap/src/constants/tokens'
import type { PositionInfo } from 'uniswap/src/features/positions/types'
import { describe, expect, it } from 'vitest'
import { historyRecord } from '~/features/Liquidity/FromUnichain/useFromUnichainPlan'
import { UNICHAIN_TARGET } from '~/features/Liquidity/ToUnichain/toUnichain'

// An emptied Unichain v4 ETH/USDC 0.05% position: ETH is token0, USDC token1.
const emptied = {
  chainId: UniverseChainId.Unichain,
  version: ProtocolVersion.V4,
  status: PositionStatus.CLOSED,
  poolId: UNICHAIN_TARGET.poolId,
  tokenId: '2491472',
  liquidity: '0',
  tickLower: -202140,
  tickUpper: -201840,
  currency0Amount: CurrencyAmount.fromRawAmount(nativeOnChain(UniverseChainId.Unichain), '0'),
  currency1Amount: CurrencyAmount.fromRawAmount(USDC_UNICHAIN, '0'),
} as unknown as PositionInfo

describe('historyRecord', () => {
  it('takes the token and amount its last removals returned, with its range', () => {
    expect(historyRecord(emptied, [{ deposited: [7n, 0n] }, { withdrawn: [7n, 0n] }])).toMatchObject({
      token: 'ETH',
      amount: '7',
      tickLower: -202140,
      tickUpper: -201840,
    })
    expect(historyRecord(emptied, [{ deposited: [0n, 9n] }, { withdrawn: [0n, 9n] }])).toMatchObject({
      token: 'USDC',
      amount: '9',
    })
  })

  it('has none for a removal of both tokens', () => {
    expect(historyRecord(emptied, [{ deposited: [1n, 1n] }, { withdrawn: [1n, 1n] }])).toBeUndefined()
  })
})
