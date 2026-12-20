import { UNICHAIN_GAS_RESERVE_WEI, unichainAddAmount } from '~/features/Liquidity/ToUnichain/useToUnichainRequests'
import { unichainAddFunding } from '~/features/Liquidity/ToUnichain/useUnichainAddRequests'

const ONE_ETH = 10n ** 18n

describe('unichainAddAmount', () => {
  it('adds the full moved amount when the wallet has it with gas to spare', () => {
    expect(unichainAddAmount({ amountWei: ONE_ETH, unichainBalance: 2n * ONE_ETH })).toBe(ONE_ETH)
    expect(unichainAddAmount({ amountWei: ONE_ETH, unichainBalance: ONE_ETH + UNICHAIN_GAS_RESERVE_WEI })).toBe(ONE_ETH)
  })

  it('adds what the wallet has, keeping gas, when that is less', () => {
    expect(unichainAddAmount({ amountWei: ONE_ETH, unichainBalance: ONE_ETH })).toBe(ONE_ETH - UNICHAIN_GAS_RESERVE_WEI)
    expect(unichainAddAmount({ amountWei: ONE_ETH, unichainBalance: ONE_ETH / 2n })).toBe(
      ONE_ETH / 2n - UNICHAIN_GAS_RESERVE_WEI,
    )
  })

  it('adds nothing without ETH beyond gas, or without the amounts', () => {
    expect(unichainAddAmount({ amountWei: ONE_ETH, unichainBalance: UNICHAIN_GAS_RESERVE_WEI })).toBeUndefined()
    expect(unichainAddAmount({ amountWei: ONE_ETH, unichainBalance: 0n })).toBeUndefined()
    expect(unichainAddAmount({ amountWei: ONE_ETH, unichainBalance: undefined })).toBeUndefined()
    expect(unichainAddAmount({ amountWei: undefined, unichainBalance: ONE_ETH })).toBeUndefined()
  })
})

describe('unichainAddFunding', () => {
  const funds = (
    unichainEth: bigint,
    unichainUsdc?: bigint,
  ): { unichainEth: bigint; unichainUsdc: bigint | undefined } => ({
    unichainEth,
    unichainUsdc,
  })

  it('puts in all of what the target needs when the wallet on Unichain has it, else what is there', () => {
    expect(unichainAddFunding({ token: 'USDC', amount: 5_000_000n, funds: funds(0n, 9_000_000n) })).toBe(5_000_000n)
    expect(unichainAddFunding({ token: 'USDC', amount: 5_000_000n, funds: funds(0n, 3_000_000n) })).toBe(3_000_000n)
    // ETH keeps gas back.
    expect(unichainAddFunding({ token: 'ETH', amount: 10n ** 18n, funds: funds(10n ** 18n) })).toBe(
      10n ** 18n - UNICHAIN_GAS_RESERVE_WEI,
    )
  })

  it('has nothing to put in without funds, or with nothing left to add', () => {
    expect(unichainAddFunding({ token: 'USDC', amount: 5_000_000n, funds: funds(10n ** 18n, 0n) })).toBeUndefined()
    expect(unichainAddFunding({ token: 'USDC', amount: 0n, funds: funds(0n, 9n) })).toBeUndefined()
    expect(unichainAddFunding({ token: undefined, amount: 1n, funds: funds(1n, 1n) })).toBeUndefined()
  })
})
