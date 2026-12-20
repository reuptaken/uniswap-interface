import { useQuery } from '@tanstack/react-query'
import { CurrencyAmount } from '@uniswap/sdk-core'
import type { Hex } from '@universe/chains'
import { Button, Flex, ModalCloseIcon, SpinningLoader, Text } from '@universe/mycelium'
import { useMemo, useState } from 'react'
import { Modal } from 'uniswap/src/components/modals/Modal'
import { useLocalizationContext } from 'uniswap/src/features/language/LocalizationContext'
import { ModalName } from 'uniswap/src/features/telemetry/constants'
import {
  isValidLiquidityTxContext,
  LiquidityTransactionType,
  type MigratePositionTxAndGasInfo,
} from 'uniswap/src/features/transactions/liquidity/types'
import type { TransactionStep } from 'uniswap/src/features/transactions/steps/types'
import { useWallet } from 'uniswap/src/features/wallet/hooks/useWallet'
import { isSignerMnemonicAccountDetails } from 'uniswap/src/features/wallet/types/AccountDetails'
import { NumberType } from 'utilities/src/format/types'
import { usePublicClient } from 'wagmi'
import { useIsLiquiditySagaRunning } from '~/features/Liquidity/hooks/useIsLiquiditySagaRunning'
import { LiquidityPositionInfo } from '~/features/Liquidity/LiquidityPositionInfo'
import { MoveOptionRow, MoveRangeSummary, MoveSection } from '~/features/Liquidity/MovePosition/MoveLiquidityParts'
import { movePriceView, tickToViewPrice } from '~/features/Liquidity/MovePosition/moveRange'
import { MoveRangeInput } from '~/features/Liquidity/MovePosition/MoveRangeInput'
import { isMovablePosition, type MovablePosition, useMovePlan } from '~/features/Liquidity/MovePosition/useMovePlan'
import { useAccount } from '~/hooks/useAccount'
import { useDocumentScrollLock } from '~/hooks/useDocumentScrollLock'
import { useModalInitialState } from '~/hooks/useModalInitialState'
import { useModalState } from '~/hooks/useModalState'
import { useSelectChain } from '~/hooks/useSelectChain'
import { useAppDispatch } from '~/state/hooks'
import { liquiditySaga } from '~/state/sagas/liquidity/liquiditySaga'

const nowSeconds = (): bigint => BigInt(Math.floor(Date.now() / 1000))
// The signed transaction's deadline; the estimate uses a later one so it doesn't refetch while the modal is open.
const DEADLINE_SECONDS = 30n * 60n
const GAS_MARGIN_PERCENT = 120n

export function MoveLiquidityModal(): JSX.Element | null {
  const positionInfo = useModalInitialState(ModalName.MoveLiquidity)
  const { isOpen, closeModal } = useModalState(ModalName.MoveLiquidity)
  useDocumentScrollLock(isOpen)
  return (
    <Modal
      name={ModalName.MoveLiquidity}
      onClose={closeModal}
      isDismissible
      disableRemoveScroll
      gap="$gap24"
      padding="$padding16"
    >
      {/* As the add / remove liquidity modals' header, without their slippage settings: a move has none. */}
      <Flex row alignItems="center" gap="$spacing4" width="100%">
        <ModalCloseIcon testId="MoveLiquidityModal-close" onClose={closeModal} />
        <Text variant="body2" flexGrow={1} textAlign="center" pr={24}>
          Move liquidity
        </Text>
      </Flex>
      {isMovablePosition(positionInfo) && positionInfo.tokenId ? (
        <MoveLiquidityContent position={positionInfo} closeModal={closeModal} />
      ) : (
        <Text color="$neutral2">Only v3 and v4 positions can be moved.</Text>
      )}
    </Modal>
  )
}

// oxlint-disable-next-line complexity -- a form: each line is one guarded piece of display
function MoveLiquidityContent({ position, closeModal }: { position: MovablePosition; closeModal: () => void }) {
  const [targetPoolId, setTargetPoolId] = useState<string>()
  const [targetTokenId, setTargetTokenId] = useState<string | 'new'>()
  const [customRange, setCustomRange] = useState<{ tickLower: number; tickUpper: number }>()
  const [currentStep, setCurrentStep] = useState<{ step: TransactionStep; accepted: boolean }>()
  const [estimateDeadline] = useState(() => nowSeconds() + 2n * DEADLINE_SECONDS)
  const { formatCurrencyAmount, convertFiatAmountFormatted, formatNumberOrString } = useLocalizationContext()
  const account = useWallet().evmAccount
  const connectedAccount = useAccount()
  const selectChain = useSelectChain()
  const dispatch = useAppDispatch()
  const isSagaRunning = useIsLiquiditySagaRunning()
  const client = usePublicClient({ chainId: position.chainId })

  const plan = useMovePlan({
    position,
    account: account?.address as Hex | undefined,
    targetPoolId,
    targetTokenId,
    customRange,
  })
  const { buildRequest } = plan
  const estimateRequest = useMemo(() => buildRequest?.(estimateDeadline), [buildRequest, estimateDeadline])
  // V3 can't be simulated before its approval lands: the mint would fail to pull the token.
  const canEstimate = Boolean(client && estimateRequest && account && !plan.approvalRequest)
  const estimate = useQuery({
    queryKey: ['moveEstimate', position.chainId, estimateRequest?.to, estimateRequest?.data, account?.address],
    enabled: canEstimate,
    retry: false,
    queryFn: async (): Promise<bigint> => {
      if (!client || !estimateRequest || !account) {
        throw new Error('Nothing to estimate')
      }
      // The raw RPC: estimateGas on wagmi's multichain client type is too large for the compiler. A revert rejects.
      const gas = await client.request({
        method: 'eth_estimateGas',
        params: [{ from: account.address as Hex, to: estimateRequest.to as Hex, data: estimateRequest.data as Hex }],
      })
      return BigInt(gas)
    },
  })
  const estimateError = estimate.error
    ? ((estimate.error as { details?: string; shortMessage?: string }).details ??
      (estimate.error as { shortMessage?: string }).shortMessage ??
      estimate.error.message)
    : undefined

  const [currency0, currency1] = [position.currency0Amount.currency, position.currency1Amount.currency]
  const fees = [position.fee0Amount, position.fee1Amount].filter((fee) => fee?.greaterThan(0))
  const ready = Boolean(plan.buildRequest) && !plan.problem && (plan.approvalRequest ? true : estimate.isSuccess)

  const onConfirm = () => {
    if (!account || !isSignerMnemonicAccountDetails(account) || !plan.buildRequest) {
      return
    }
    const txRequest = plan.buildRequest(nowSeconds() + DEADLINE_SECONDS)
    const zero0 = CurrencyAmount.fromRawAmount(currency0, 0)
    const zero1 = CurrencyAmount.fromRawAmount(currency1, 0)
    const moved = CurrencyAmount.fromRawAmount(plan.side === 'below' ? currency0 : currency1, plan.principal.quotient)
    const txContext: MigratePositionTxAndGasInfo = {
      type: LiquidityTransactionType.Migrate,
      unsigned: false,
      canBatchTransactions: false,
      delegatedAddress: null,
      migratePositionRequestArgs: undefined,
      action: {
        type: LiquidityTransactionType.Migrate,
        currency0Amount: plan.side === 'below' ? moved : zero0,
        currency1Amount: plan.side === 'below' ? zero1 : moved,
        liquidityToken: plan.principal.currency.isToken ? plan.principal.currency : undefined,
      },
      // V3's one-time allowance for the moved token; v4 needs none.
      approvePositionTokenRequest: plan.approvalRequest,
      approveToken0Request: undefined,
      approveToken1Request: undefined,
      permit: undefined,
      token0PermitTransaction: undefined,
      token1PermitTransaction: undefined,
      positionTokenPermitTransaction: undefined,
      revokeToken0Request: undefined,
      revokeToken1Request: undefined,
      txRequest: {
        ...txRequest,
        gasLimit: estimate.data ? ((estimate.data * GAS_MARGIN_PERCENT) / 100n).toString() : undefined,
      },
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
        onSuccess: closeModal,
        onFailure: () => setCurrentStep(undefined),
        analytics: undefined,
      }),
    )
  }

  const { selectedPool, range, target } = plan
  // A pool's price in its row, small, in the quote token only ("1,390.50 USDC"), read the same way round for all.
  const poolPriceNote = (tick: number | undefined): string | undefined => {
    const anchorTick = plan.targetTick ?? Object.values(plan.targetPoolTicks).at(0)
    if (tick === undefined || anchorTick === undefined) {
      return undefined
    }
    const { view, quote } = movePriceView({ targetTick: anchorTick, currency0, currency1 })
    const price = formatNumberOrString({ value: tickToViewPrice(tick, view), type: NumberType.TokenNonTx })
    return `${price} ${quote.symbol}`
  }
  const priceView =
    plan.targetTick !== undefined ? movePriceView({ targetTick: plan.targetTick, currency0, currency1 }) : undefined
  return (
    <Flex gap="$gap24">
      <Flex width="100%" row justifyContent="flex-start">
        <LiquidityPositionInfo positionInfo={position} />
      </Flex>

      <Flex backgroundColor="$surface2" borderRadius="$rounded12" p="$padding16" gap="$gap4">
        <Text variant="body3" color="$neutral2">
          Moves
        </Text>
        <Text variant="heading3" color="$neutral1">
          {formatCurrencyAmount({ value: plan.principal })} {plan.principal.currency.symbol}
        </Text>
      </Flex>

      <MoveSection title="To pool">
        {plan.targetPools.map((pool) => (
          <MoveOptionRow
            key={pool.poolId}
            selected={pool.poolId === selectedPool?.poolId}
            onPress={() => {
              setTargetPoolId(pool.poolId)
              setTargetTokenId(undefined)
              // Another pool has its own tick spacing and price: start again from its default range.
              setCustomRange(undefined)
            }}
            label={`${pool.tier.formattedFee} fee`}
            note={poolPriceNote(plan.targetPoolTicks[pool.poolId])}
            detail={`TVL ${convertFiatAmountFormatted(pool.tier.totalLiquidityUsd, NumberType.FiatTokenStats)}`}
          />
        ))}
        {plan.isLoading && plan.targetPools.length === 0 && <Text color="$neutral3">Loading pools…</Text>}
      </MoveSection>

      {range && selectedPool && priceView && plan.targetTickSpacing !== undefined && plan.targetTick !== undefined && (
        <MoveSection title="Range">
          <MoveRangeInput
            key={selectedPool.poolId}
            range={range}
            tickSpacing={plan.targetTickSpacing}
            targetTick={plan.targetTick}
            targetFee={selectedPool.tier.formattedFee}
            side={plan.side}
            currency0={currency0}
            currency1={currency1}
            issue={plan.rangeIssue}
            onChange={(next) => {
              setCustomRange(next)
              setTargetTokenId(undefined)
            }}
          />
          {position.tickLower !== undefined && position.tickUpper !== undefined && (
            <MoveRangeSummary
              source={{ tickLower: position.tickLower, tickUpper: position.tickUpper }}
              range={range}
              byUser={customRange !== undefined}
              onRevert={
                // Only where the source range fits the target spacing: then the default is exactly the source's.
                position.tickLower % plan.targetTickSpacing === 0 && position.tickUpper % plan.targetTickSpacing === 0
                  ? () => {
                      setCustomRange(undefined)
                      setTargetTokenId(undefined)
                    }
                  : undefined
              }
              targetFee={selectedPool.tier.formattedFee}
              view={priceView.view}
              unit={priceView.unit}
            />
          )}
        </MoveSection>
      )}

      {range && (
        <MoveSection title="Into">
          {plan.targetPositionsLoading ? (
            // Until the lookup ends, "New position" would look chosen and then jump to a found one.
            <Flex row alignItems="center" gap="$gap8" px="$spacing12" py="$spacing8">
              <SpinningLoader size={16} color="$neutral2" />
              <Text variant="body3" color="$neutral2">
                Searching…
              </Text>
            </Flex>
          ) : (
            <>
              {plan.targetPositions.map(({ tokenId, empty }) => (
                <MoveOptionRow
                  key={tokenId}
                  selected={target?.kind === 'increase' && target.tokenId.toString() === tokenId}
                  onPress={() => setTargetTokenId(tokenId)}
                  label={`#${tokenId}`}
                  detail={empty ? 'empty' : undefined}
                />
              ))}
              <MoveOptionRow
                selected={target?.kind === 'mint'}
                onPress={() => setTargetTokenId('new')}
                label="New position"
              />
            </>
          )}
        </MoveSection>
      )}

      {fees.length > 0 && (
        <Text variant="body3" color="$neutral2">
          Collects fees:{' '}
          {fees.map((fee) => `${formatCurrencyAmount({ value: fee })} ${fee?.currency.symbol}`).join(' + ')}
        </Text>
      )}
      {plan.approvalRequest && (
        <Text variant="body3" color="$neutral2">
          Needs a one-time {plan.principal.currency.symbol} approval first.
        </Text>
      )}
      {(plan.problem || estimateError) && (
        <Text variant="body3" color="$statusCritical">
          {plan.problem ?? `The move would fail: ${estimateError}`}
        </Text>
      )}

      <Flex row>
        <Button
          size="large"
          variant="branded"
          disabled={!ready || Boolean(currentStep) || isSagaRunning}
          loading={plan.isLoading || estimate.isFetching || Boolean(currentStep)}
          onPress={onConfirm}
        >
          {currentStep ? 'Confirm in wallet' : plan.approvalRequest ? 'Approve and move' : 'Move'}
        </Button>
      </Flex>
    </Flex>
  )
}

export default MoveLiquidityModal
