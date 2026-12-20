import { useQuery } from '@tanstack/react-query'
import type { Currency, CurrencyAmount } from '@uniswap/sdk-core'
import type { Hex } from '@universe/chains'
import { useState } from 'react'
import {
  isValidLiquidityTxContext,
  LiquidityTransactionType,
  type MigratePositionTxAndGasInfo,
} from 'uniswap/src/features/transactions/liquidity/types'
import type { TransactionStep } from 'uniswap/src/features/transactions/steps/types'
import type { ValidatedTransactionRequest } from 'uniswap/src/features/transactions/types/transactionRequests'
import { useWallet } from 'uniswap/src/features/wallet/hooks/useWallet'
import { isSignerMnemonicAccountDetails } from 'uniswap/src/features/wallet/types/AccountDetails'
import { usePublicClient } from 'wagmi'
import { useIsLiquiditySagaRunning } from '~/features/Liquidity/hooks/useIsLiquiditySagaRunning'
import { useAccount } from '~/hooks/useAccount'
import { useSelectChain } from '~/hooks/useSelectChain'
import { useAppDispatch } from '~/state/hooks'
import { liquiditySaga } from '~/state/sagas/liquidity/liquiditySaga'

const nowSeconds = (): bigint => BigInt(Math.floor(Date.now() / 1000))
// The signed transaction's deadline; the estimate uses a later one so it doesn't refetch while the page is open.
const DEADLINE_SECONDS = 30n * 60n
const GAS_MARGIN_PERCENT = 120n

export interface DirectLiquidityTx {
  /** Simulated without a revert: safe to sign. */
  ready: boolean
  estimating: boolean
  /** Why the simulation reverted, as the node says it. */
  error: string | undefined
  /** Waiting for the wallet. */
  confirming: boolean
  /** Another liquidity transaction is in flight. */
  busy: boolean
  send: () => void
}

/**
 * One transaction this app builds itself (calldata from `buildRequest`), simulated first and then sent through the
 * liquidity saga, which switches the wallet's chain when needed and records it in the activity history.
 */
export function useDirectLiquidityTx({
  chainId,
  buildRequest,
  amounts,
  onSuccess,
}: {
  chainId: number
  /** Undefined until everything it needs is known (or while it shouldn't be sent). */
  buildRequest: ((deadline: bigint) => ValidatedTransactionRequest) | undefined
  /** For the activity entry: what moves, per token. */
  amounts: { currency0Amount: CurrencyAmount<Currency>; currency1Amount: CurrencyAmount<Currency> } | undefined
  onSuccess?: () => void
}): DirectLiquidityTx {
  const [currentStep, setCurrentStep] = useState<{ step: TransactionStep; accepted: boolean }>()
  const [estimateDeadline] = useState(() => nowSeconds() + 2n * DEADLINE_SECONDS)
  const account = useWallet().evmAccount
  const connectedAccount = useAccount()
  const selectChain = useSelectChain()
  const dispatch = useAppDispatch()
  const busy = useIsLiquiditySagaRunning()
  const client = usePublicClient({ chainId })

  const estimateRequest = buildRequest?.(estimateDeadline)
  const estimate = useQuery({
    queryKey: [
      'directLiquidityTxEstimate',
      chainId,
      estimateRequest?.to,
      estimateRequest?.data,
      estimateRequest?.value,
    ],
    enabled: Boolean(client && estimateRequest && account),
    retry: false,
    queryFn: async (): Promise<bigint> => {
      if (!client || !estimateRequest || !account) {
        throw new Error('Nothing to estimate')
      }
      // The raw RPC: estimateGas on wagmi's multichain client type is too large for the compiler. A revert rejects.
      const gas = await client.request({
        method: 'eth_estimateGas',
        params: [
          {
            from: account.address as Hex,
            to: estimateRequest.to as Hex,
            data: estimateRequest.data as Hex,
            value: estimateRequest.value as Hex | undefined,
          },
        ],
      })
      return BigInt(gas)
    },
  })
  const error = estimate.error
    ? ((estimate.error as { details?: string; shortMessage?: string }).details ??
      (estimate.error as { shortMessage?: string }).shortMessage ??
      estimate.error.message)
    : undefined

  const send = (): void => {
    if (!account || !isSignerMnemonicAccountDetails(account) || !buildRequest || !amounts || !estimate.data) {
      return
    }
    const txRequest = buildRequest(nowSeconds() + DEADLINE_SECONDS)
    const txContext: MigratePositionTxAndGasInfo = {
      type: LiquidityTransactionType.Migrate,
      unsigned: false,
      canBatchTransactions: false,
      delegatedAddress: null,
      migratePositionRequestArgs: undefined,
      action: {
        type: LiquidityTransactionType.Migrate,
        currency0Amount: amounts.currency0Amount,
        currency1Amount: amounts.currency1Amount,
        liquidityToken: undefined,
      },
      approvePositionTokenRequest: undefined,
      approveToken0Request: undefined,
      approveToken1Request: undefined,
      permit: undefined,
      token0PermitTransaction: undefined,
      token1PermitTransaction: undefined,
      positionTokenPermitTransaction: undefined,
      revokeToken0Request: undefined,
      revokeToken1Request: undefined,
      txRequest: { ...txRequest, gasLimit: ((estimate.data * GAS_MARGIN_PERCENT) / 100n).toString() },
    }
    if (!isValidLiquidityTxContext(txContext)) {
      return
    }
    dispatch(
      liquiditySaga.actions.trigger({
        selectChain,
        startChainId: connectedAccount.chainId,
        account,
        liquidityTxContext: txContext,
        setCurrentStep,
        setSteps: () => undefined,
        onSuccess: () => {
          setCurrentStep(undefined)
          onSuccess?.()
        },
        onFailure: () => setCurrentStep(undefined),
        analytics: undefined,
        // Each is its own call, simulated first and sent by a click: a move's remove, bridge, approvals and add can
        // share a chain and amounts, which the saga's duplicate check would otherwise take for one transaction.
        allowDuplicativeTx: true,
      }),
    )
  }

  return {
    ready: estimate.isSuccess,
    estimating: estimate.isFetching,
    error,
    confirming: Boolean(currentStep),
    busy,
    send,
  }
}
