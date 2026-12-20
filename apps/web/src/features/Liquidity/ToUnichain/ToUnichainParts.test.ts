import { CurrencyAmount } from '@uniswap/sdk-core'
import { nativeOnChain, USDC_MAINNET } from 'uniswap/src/constants/tokens'
import { addTargetDetail, bridgeDetail, removeDetail } from '~/features/Liquidity/ToUnichain/ToUnichainParts'

describe('bridgeDetail', () => {
  const base = {
    fromChain: 'Ethereum',
    token: 'USDC' as const,
    amount: 50_000_000_000n,
    outputAmount: 49_994_960_000n,
    fillSeconds: 33,
    format: (value: string): string => value,
  }

  it('shows how much of the amount is there while the wallet is short of it, not an arrival it cannot make', () => {
    expect(bridgeDetail({ ...base, balance: 7_518_660_000n })).toBe(
      '7518.66 of 50000 USDC on Ethereum · fee ≈ 5.04 USDC',
    )
  })

  it('shows what arrives, and when, once the wallet holds the amount', () => {
    expect(bridgeDetail({ ...base, balance: 50_000_000_000n })).toBe(
      'Arrives ≈ 49994.96 USDC in ~33 s · fee ≈ 5.04 USDC',
    )
    expect(bridgeDetail({ ...base, balance: 60_000_000_000n, fillSeconds: undefined })).toBe(
      'Arrives ≈ 49994.96 USDC · fee ≈ 5.04 USDC',
    )
  })

  it('puts an ETH fee in USDC too', () => {
    expect(
      bridgeDetail({
        ...base,
        fromChain: 'Unichain',
        token: 'ETH',
        amount: 31_398_002_806_621_654_587n,
        balance: 40n * 10n ** 18n,
        outputAmount: 31_292_486_509_929_455_154n,
        fillSeconds: 10,
        ethPrice: 1400,
      }),
    ).toBe('Arrives ≈ 31.292486509929455154 ETH in ~10 s · fee ≈ 0.105516296692199433 ETH ≈ 147.72 USDC')
  })

  it('has nothing to say without a quote', () => {
    expect(bridgeDetail({ ...base, balance: undefined, outputAmount: undefined })).toBeUndefined()
  })
})

describe('removeDetail', () => {
  const format = (value: string): string => Number(value).toFixed(2)
  const usdc = (raw: string): CurrencyAmount<typeof USDC_MAINNET> => CurrencyAmount.fromRawAmount(USDC_MAINNET, raw)
  const eth = (raw: string) => CurrencyAmount.fromRawAmount(nativeOnChain(1), raw)

  it('shows the amount out and the fees going to the wallet', () => {
    expect(
      removeDetail({
        amountText: '49999.999999',
        symbol: 'USDC',
        fees: [usdc('12345678'), eth('4100000000000000')],
        format,
      }),
    ).toBe('50000.00 USDC out · fees 12.35 USDC + 0.00 ETH to wallet')
  })

  it('leaves out fees there are none of', () => {
    expect(removeDetail({ amountText: '1', symbol: 'ETH', fees: [usdc('0'), eth('5000000000000000')], format })).toBe(
      '1.00 ETH out · fees 0.01 ETH to wallet',
    )
    expect(removeDetail({ amountText: '1', symbol: 'ETH', fees: [undefined, usdc('0')], format })).toBe(
      '1.00 ETH out · no fees',
    )
    // Removed already: just the amount.
    expect(removeDetail({ amountText: '1', symbol: 'ETH', fees: undefined, format })).toBe('1.00 ETH out')
    // None read at all: unknown, not none.
    expect(removeDetail({ amountText: '1', symbol: 'ETH', fees: [undefined, undefined], format })).toBe(
      '1.00 ETH out · fees to wallet',
    )
  })
})

describe('addTargetDetail', () => {
  const target = {
    intoId: undefined,
    amount: 5n,
    heldAmount: undefined,
    filled: false,
    canMintNew: false,
    refetch: async () => undefined,
  }
  const base = {
    isLoading: false,
    symbol: 'USDC',
    decimals: 0,
    chainName: 'Unichain',
    format: (value: string) => value,
  }

  it('says where the add goes first, then that there is nothing to put in yet', () => {
    expect(addTargetDetail({ ...base, addTarget: target, addAmount: undefined })).toBe(
      'as a new position · No USDC on Unichain',
    )
    expect(addTargetDetail({ ...base, addTarget: { ...target, intoId: '7' }, addAmount: undefined })).toBe(
      'into #7 · No USDC on Unichain',
    )
  })

  it('shows what goes in, and of how much', () => {
    expect(addTargetDetail({ ...base, addTarget: target, addAmount: 5n })).toBe('5 USDC as a new position')
    expect(addTargetDetail({ ...base, addTarget: target, addAmount: 3n })).toBe('3 of 5 USDC as a new position')
  })
})
