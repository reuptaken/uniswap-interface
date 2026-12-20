import { useQuery } from '@tanstack/react-query'
import { TradingApi } from '@universe/api'
import type { Hex } from '@universe/chains'
import { USDC_MAINNET, USDC_UNICHAIN } from 'uniswap/src/constants/tokens'
import { TradingApiClient } from 'uniswap/src/data/apiClients/tradingApi/TradingApiClient'
import type { MovedToken } from '~/features/Liquidity/FromUnichain/fromUnichain'

// Bridge quotes go stale: Across' fee and fill deadline move with its relayers' prices.
const QUOTE_REFRESH_MS = 30_000
const NATIVE_FOR_API = '0x0000000000000000000000000000000000000000'
/** The approval check's query key: invalidate it after the approval is sent. */
export const ACROSS_APPROVAL_QUERY = 'acrossBridgeApproval'

export interface BridgeTx {
  to: Hex
  data: Hex
  value: bigint
}

export interface AcrossBridge {
  /** The deposit on Unichain, from the trading API (Across). */
  tx: BridgeTx | undefined
  /** USDC only: the approval the deposit needs first; undefined when there's none to do. */
  approval: BridgeTx | undefined
  /** What arrives on mainnet, after Across' fee. */
  outputAmount: bigint | undefined
  /** How long Across expects the fill to take, in seconds. */
  fillSeconds: number | undefined
  error: string | undefined
  isLoading: boolean
}

const toTx = (request: TradingApi.TransactionRequest): BridgeTx => ({
  to: request.to as Hex,
  data: request.data as Hex,
  value: BigInt(request.value || '0'),
})

/** One way across: the chain the token leaves (and the API's id for it) and the USDC address on each side. */
const DIRECTIONS = {
  // Unichain → mainnet.
  unichain: {
    chainIn: TradingApi.ChainId._130,
    chainOut: TradingApi.ChainId._1,
    usdcIn: USDC_UNICHAIN.address,
    usdcOut: USDC_MAINNET.address,
  },
  // Mainnet → Unichain.
  mainnet: {
    chainIn: TradingApi.ChainId._1,
    chainOut: TradingApi.ChainId._130,
    usdcIn: USDC_MAINNET.address,
    usdcOut: USDC_UNICHAIN.address,
  },
} as const

/** What a direct Across quote gives: the deposit itself, what arrives and how fast. */
interface AcrossDirect {
  tx: BridgeTx
  outputAmount: bigint
  fillSeconds: number | undefined
}

/** A route from the trading API (its quote, turned into a transaction by a second call) or straight from Across. */
type BridgeRoute = { quote: TradingApi.BridgeQuote; direct?: undefined } | { quote?: undefined; direct: AcrossDirect }

const ACROSS_SWAP_API = 'https://app.across.to/api/swap/approval'

/** Native ETH to native ETH, straight from Across' API: its deposit transaction and expected output. */
export async function fetchAcrossDirect({
  from,
  amount,
  account,
}: {
  from: keyof typeof DIRECTIONS
  amount: bigint
  account: Hex
}): Promise<AcrossDirect> {
  const { chainIn, chainOut } = DIRECTIONS[from]
  const params = new URLSearchParams({
    tradeType: 'exactInput',
    amount: amount.toString(),
    inputToken: NATIVE_FOR_API,
    outputToken: NATIVE_FOR_API,
    originChainId: String(chainIn),
    destinationChainId: String(chainOut),
    depositor: account,
  })
  const response = await fetch(`${ACROSS_SWAP_API}?${params.toString()}`)
  const body = (await response.json()) as {
    swapTx?: { to: string; data: string; value?: string }
    expectedOutputAmount?: string
    expectedFillTime?: number
    message?: string
  }
  if (!response.ok || !body.swapTx || !body.expectedOutputAmount) {
    throw new Error(body.message ?? 'No ETH bridge route')
  }
  return {
    tx: {
      to: body.swapTx.to as Hex,
      data: body.swapTx.data as Hex,
      value: BigInt(body.swapTx.value ?? '0'),
    },
    outputAmount: BigInt(body.expectedOutputAmount),
    fillSeconds: body.expectedFillTime,
  }
}

/** "Response status: 404" says nothing; the API's no-route answer is the one worth naming. */
function bridgeErrorMessage(error: Error): string {
  return /\b404\b/.test(error.message) ? 'No bridge route' : error.message
}

/**
 * Between Unichain and mainnet (`from` is the side the token leaves) for the moved token (ETH or USDC, to the same
 * token and address there), the way the app's own cross-chain swaps do it: the trading API's bridge quote (Across), then
 * its transaction. Quotes refresh every 30 s.
 */
export function useAcrossBridge({
  token,
  amount,
  account,
  enabled,
  from = 'unichain',
}: {
  token: MovedToken | undefined
  amount: bigint | undefined
  account: Hex | undefined
  enabled: boolean
  from?: keyof typeof DIRECTIONS
}): AcrossBridge {
  const ready = enabled && Boolean(token && account && amount && amount > 0n)
  const { chainIn, chainOut, usdcIn, usdcOut } = DIRECTIONS[from]
  const tokenIn = token === 'USDC' ? usdcIn : NATIVE_FOR_API
  const tokenOut = token === 'USDC' ? usdcOut : NATIVE_FOR_API

  const quoteQuery = useQuery({
    queryKey: ['acrossBridgeQuote', from, token, amount?.toString(), account],
    enabled: ready,
    refetchInterval: QUOTE_REFRESH_MS,
    queryFn: async (): Promise<BridgeRoute> => {
      if (!account || amount === undefined) {
        throw new Error('Nothing to bridge')
      }
      try {
        const response = await TradingApiClient.fetchQuote({
          type: TradingApi.TradeType.EXACT_INPUT,
          amount: amount.toString(),
          tokenInChainId: chainIn,
          tokenOutChainId: chainOut,
          tokenIn,
          tokenOut,
          swapper: account,
        })
        if (response.routing !== TradingApi.Routing.BRIDGE) {
          throw new Error('No bridge route for this amount')
        }
        return { quote: response.quote }
      } catch (tradingApiError) {
        // The trading API sometimes has no ETH route (out of Unichain, for one) while Across itself takes it.
        if (token !== 'ETH') {
          throw tradingApiError
        }
        return { direct: await fetchAcrossDirect({ from, amount, account }) }
      }
    },
  })
  const quote = quoteQuery.data?.quote
  const direct = quoteQuery.data?.direct

  const swapQuery = useQuery({
    queryKey: ['acrossBridgeSwap', from, quote?.quoteId, quote?.quoteTimestamp],
    enabled: Boolean(quote),
    queryFn: async (): Promise<BridgeTx> => {
      if (!quote) {
        throw new Error('No bridge quote')
      }
      const { swap } = await TradingApiClient.fetchSwap({ quote })
      return toTx(swap)
    },
  })

  const approvalQuery = useQuery({
    queryKey: [ACROSS_APPROVAL_QUERY, from, amount?.toString(), account],
    enabled: ready && token === 'USDC',
    queryFn: async (): Promise<BridgeTx | null> => {
      if (!account || amount === undefined) {
        throw new Error('Nothing to approve')
      }
      const response = await TradingApiClient.fetchCheckApproval({
        walletAddress: account,
        token: usdcIn,
        amount: amount.toString(),
        chainId: chainIn,
        tokenOut: usdcOut,
        tokenOutChainId: chainOut,
      })
      // No approval in the response: the allowance already covers it. (Typed as always there; it isn't.)
      const approval = response.approval as TradingApi.TransactionRequest | null | undefined
      return approval ? toTx(approval) : null
    },
  })

  const error = quoteQuery.error ?? swapQuery.error ?? approvalQuery.error
  if (direct) {
    return {
      ...direct,
      approval: undefined,
      error: approvalQuery.error?.message,
      isLoading: false,
    }
  }
  const output = quote?.output?.amount
  return {
    tx: swapQuery.data,
    approval: approvalQuery.data ?? undefined,
    outputAmount: output ? BigInt(output) : undefined,
    fillSeconds: quote?.estimatedFillTimeMs !== undefined ? Math.round(quote.estimatedFillTimeMs / 1000) : undefined,
    error: error ? bridgeErrorMessage(error) : undefined,
    isLoading: quoteQuery.isLoading || swapQuery.isLoading || (token === 'USDC' && approvalQuery.isLoading),
  }
}
