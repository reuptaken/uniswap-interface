import { type Currency, CurrencyAmount } from '@uniswap/sdk-core'
import { type Hex, toHex, UniverseChainId } from '@universe/chains'
import { nativeOnChain, USDC_MAINNET, USDC_UNICHAIN, WRAPPED_NATIVE_CURRENCY } from 'uniswap/src/constants/tokens'
import type { ValidatedTransactionRequest } from 'uniswap/src/features/transactions/types/transactionRequests'

/**
 * The cross-chain move pages' transactions as useDirectLiquidityTx takes them: a request built with a deadline, and the
 * amounts the activity entry shows. Undefined until the transaction can go.
 */

export type BuildRequest = (deadline: bigint) => ValidatedTransactionRequest
export type TxAmounts = { currency0Amount: CurrencyAmount<Currency>; currency1Amount: CurrencyAmount<Currency> }
export interface TxRequest {
  buildRequest: BuildRequest | undefined
  amounts: TxAmounts | undefined
}
export const NO_TX: TxRequest = { buildRequest: undefined, amounts: undefined }

/** A transaction as the trading API (or an approval) gives it. */
export interface PlainTx {
  to: Hex
  data: Hex
  value: bigint
}

/** ETH (or WETH) or USDC on `chainId`, as the transaction saga takes it: both sides of the ETH/USDC pair on one chain. */
export function txAmounts({
  token,
  amount,
  chainId,
}: {
  token: 'ETH' | 'WETH' | 'USDC'
  amount: bigint
  chainId: UniverseChainId
}): TxAmounts {
  const usdc = chainId === UniverseChainId.Unichain ? USDC_UNICHAIN : USDC_MAINNET
  const eth = nativeOnChain(chainId)
  const ethSide = token === 'WETH' ? (WRAPPED_NATIVE_CURRENCY[chainId] ?? eth) : eth
  return token !== 'USDC'
    ? {
        currency0Amount: CurrencyAmount.fromRawAmount(ethSide, amount.toString()),
        currency1Amount: CurrencyAmount.fromRawAmount(usdc, 0),
      }
    : {
        currency0Amount: CurrencyAmount.fromRawAmount(eth, 0),
        currency1Amount: CurrencyAmount.fromRawAmount(usdc, amount.toString()),
      }
}

/** A ready-made transaction (from the trading API, or an approval) as a TxRequest. */
export function plainTx({
  tx,
  chainId,
  account,
  amounts,
}: {
  tx: PlainTx
  chainId: UniverseChainId
  account: Hex
  amounts: TxAmounts
}): TxRequest {
  return {
    buildRequest: () => ({ to: tx.to, chainId, from: account, value: toHex(tx.value), data: tx.data }),
    amounts,
  }
}
