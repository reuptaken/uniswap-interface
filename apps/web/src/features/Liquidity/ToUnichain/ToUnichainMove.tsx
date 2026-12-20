import { useQueryClient } from '@tanstack/react-query'
import { ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { type Hex, UniverseChainId } from '@universe/chains'
import { Flex, Text, TouchableArea } from '@universe/mycelium'
import { useState } from 'react'
import { ZERO_ADDRESS } from 'uniswap/src/constants/misc'
import { nativeOnChain, USDC_UNICHAIN } from 'uniswap/src/constants/tokens'
import { useLocalizationContext } from 'uniswap/src/features/language/LocalizationContext'
import { useGetPositionInfo } from 'uniswap/src/features/positions/hooks/useGetPositionInfo'
import { buildCurrencyId, buildNativeCurrencyId } from 'uniswap/src/utils/currencyId'
import { NumberType } from 'utilities/src/format/types'
import { formatUnits } from '~/chains'
import { ACROSS_APPROVAL_QUERY, useAcrossBridge } from '~/features/Liquidity/FromUnichain/useAcrossBridge'
import { movePriceView, tickToViewPrice } from '~/features/Liquidity/MovePosition/moveRange'
import { type MoveTargetPool, MoveRoute } from '~/features/Liquidity/MovePosition/MoveRoute'
import { NO_TX, type TxRequest } from '~/features/Liquidity/MovePosition/txRequests'
import { useAddTarget } from '~/features/Liquidity/MovePosition/useAddTarget'
import { chainAddresses } from '~/features/Liquidity/MovePosition/useMovePlan'
import { useSimilarTargetPositions } from '~/features/Liquidity/MovePosition/useMoveTargetPositions'
import { superbridgeUrl, UNICHAIN_TARGET, unichainSide } from '~/features/Liquidity/ToUnichain/toUnichain'
import {
  AddTargetAccessory,
  addStepOrder,
  addTargetDetail,
  bridgeDetail,
  MoveAmount,
  removeDetail,
  MoveHeader,
  SimilarPositionsWarning,
  ToUnichainStep,
  ToUnichainTxButton,
} from '~/features/Liquidity/ToUnichain/ToUnichainParts'
import { useToUnichainStore } from '~/features/Liquidity/ToUnichain/toUnichainStore'
import { useDirectLiquidityTx } from '~/features/Liquidity/ToUnichain/useDirectLiquidityTx'
import { decimalsOf, useToUnichainPlan } from '~/features/Liquidity/ToUnichain/useToUnichainPlan'
import { useToUnichainRequests } from '~/features/Liquidity/ToUnichain/useToUnichainRequests'
import { useUnichainAddRequests } from '~/features/Liquidity/ToUnichain/useUnichainAddRequests'
import { useUnichainFunds } from '~/features/Liquidity/ToUnichain/useUnichainFunds'
import { useAccount } from '~/hooks/useAccount'

const MOVE_TARGET: MoveTargetPool = {
  chainId: UNICHAIN_TARGET.chainId,
  poolId: UNICHAIN_TARGET.poolId,
  version: 'v4',
  fee: UNICHAIN_TARGET.fee,
  tickSpacing: UNICHAIN_TARGET.tickSpacing,
  currencyIds: [
    buildNativeCurrencyId(UNICHAIN_TARGET.chainId),
    buildCurrencyId(UNICHAIN_TARGET.chainId, UNICHAIN_TARGET.usdc),
  ],
}

/** The Unichain range as prices, low → high, in USDC per ETH. */
function unichainRangeText({
  range,
  format,
}: {
  range: { tickLower: number; tickUpper: number }
  format: (price: number) => string
}): string {
  const { view } = movePriceView({
    targetTick: range.tickLower,
    currency0: nativeOnChain(UNICHAIN_TARGET.chainId),
    currency1: USDC_UNICHAIN,
  })
  const [low, high] = [tickToViewPrice(range.tickLower, view), tickToViewPrice(range.tickUpper, view)].sort(
    (a, b) => a - b,
  )
  return `${format(low)} → ${format(high)} USDC`
}

/**
 * Moves a mainnet ETH/USDC position's liquidity (its ETH or its USDC, without fees) to Unichain's v4 ETH/USDC 0.05%
 * pool: remove (this app's transaction), bridge (ETH: the native bridge, followed on Superbridge; USDC: Across, via the
 * trading API), add (this app's transaction, into the user's position with the same range when there is one).
 */
export interface MoveProps {
  version: ProtocolVersion
  tokenId: string | undefined
  /** In a modal: closes it. */
  onClose?: () => void
  /** On a page: the position's page. */
  backTo?: string
}

export function ToUnichainMove({
  version,
  tokenId,
  simulatedAmountWei,
  onClose,
  backTo,
}: MoveProps & { simulatedAmountWei?: bigint }): JSX.Element {
  const simulating = simulatedAmountWei !== undefined
  const account = useAccount()
  const address = account.address as Hex | undefined
  const [added, setAdded] = useState(false)
  const [mintNew, setMintNew] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const { formatNumberOrString } = useLocalizationContext()
  const queryClient = useQueryClient()

  const { positionInfo, refetch } = useGetPositionInfo({
    owner: address ?? ZERO_ADDRESS,
    protocolVersion: version,
    tokenId,
    chainId: UniverseChainId.Mainnet,
  })
  const plan = useToUnichainPlan({ position: positionInfo, account: address, simulatedAmountWei })
  const { token } = plan
  const funds = useUnichainFunds({ account: address, token })
  const across = useAcrossBridge({
    token,
    amount: plan.amount,
    account: address,
    enabled: token === 'USDC' && !plan.bridged && !simulating,
    from: 'mainnet',
  })
  const addTarget = useAddTarget({
    chainId: UNICHAIN_TARGET.chainId,
    version: 'v4',
    positionManager: chainAddresses(UNICHAIN_TARGET.chainId)?.v4PositionManagerAddress as Hex | undefined,
    existingId: plan.existing?.tokenId,
    amount: plan.amount,
    side: unichainSide(token ?? 'ETH'),
    range: plan.range,
    mintNew,
  })
  const similarPositions = useSimilarTargetPositions({
    owner: address,
    chainId: UNICHAIN_TARGET.chainId,
    version: ProtocolVersion.V4,
    poolId: UNICHAIN_TARGET.poolId,
    // ETH is the Unichain pool's token0, USDC its token1.
    tokenIndex: token === undefined ? undefined : token === 'ETH' ? 0 : 1,
    amount: plan.amount,
    range: plan.range,
  })
  const { remove, bridgeApproval, bridge } = useToUnichainRequests({
    position: positionInfo,
    plan,
    account: address,
    funds,
    across,
  })
  const { tokenApproval, permit2Approval, add } = useUnichainAddRequests({
    plan,
    account: address,
    funds,
    addTarget,
  })
  const markBridged = useToUnichainStore((state) => state.markBridged)
  // A simulation sends nothing: every transaction stays unbuilt, its button disabled.
  const unlessSimulating = (tx: TxRequest): TxRequest => (simulating ? NO_TX : tx)
  const removeTx = useDirectLiquidityTx({
    chainId: UniverseChainId.Mainnet,
    ...unlessSimulating(remove),
    onSuccess: refetch,
  })
  const refreshFunds = (): void => {
    void funds.refetch()
  }
  const bridgeApprovalTx = useDirectLiquidityTx({
    chainId: UniverseChainId.Mainnet,
    ...unlessSimulating(bridgeApproval),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: [ACROSS_APPROVAL_QUERY] }),
  })
  const bridgeTx = useDirectLiquidityTx({
    chainId: UniverseChainId.Mainnet,
    ...unlessSimulating(bridge),
    onSuccess: () => {
      if (plan.moveKey) {
        markBridged(plan.moveKey)
      }
      refreshFunds()
    },
  })
  const tokenApprovalTx = useDirectLiquidityTx({
    chainId: UNICHAIN_TARGET.chainId,
    ...unlessSimulating(tokenApproval),
    onSuccess: refreshFunds,
  })
  const permit2ApprovalTx = useDirectLiquidityTx({
    chainId: UNICHAIN_TARGET.chainId,
    ...unlessSimulating(permit2Approval),
    onSuccess: refreshFunds,
  })
  const addTx = useDirectLiquidityTx({
    chainId: UNICHAIN_TARGET.chainId,
    ...unlessSimulating(add),
    onSuccess: () => {
      setAdded(true)
      refreshFunds()
      void addTarget.refetch()
    },
  })

  // Balances and positions here poll slowly; this reloads every read on the page at once.
  const onRefresh = (): void => {
    setRefreshing(true)
    refetch()
    void Promise.all([queryClient.invalidateQueries(), funds.refetch(), addTarget.refetch()]).finally(() =>
      setRefreshing(false),
    )
  }

  const format = (value: number | string): string => formatNumberOrString({ value, type: NumberType.TokenNonTx })
  const rangeText = plan.range ? unichainRangeText({ range: plan.range, format }) : undefined
  const symbol = token ?? 'ETH'
  const txs = [removeTx, bridgeApprovalTx, bridgeTx, tokenApprovalTx, permit2ApprovalTx, addTx]
  const error =
    txs.map((tx) => tx.error).find(Boolean) ?? (token === 'USDC' && !plan.bridged ? across.error : undefined)

  // With the full amount already on Unichain the add can go first; the bridge then just tops the wallet up again.
  const { done: addDone, first: addFirst } = addStepOrder({
    addTarget,
    added,
    bridged: plan.bridged,
    addAmount: add.amount,
  })
  // Already about this much in a Unichain position (other than a filled add target, which the Add line names).
  const similar = similarPositions.filter(
    (similarOne) => !(addTarget.filled && similarOne.tokenId === plan.existing?.tokenId),
  )
  const bridgeStep = (index: number): JSX.Element =>
    token === 'USDC' ? (
      <ToUnichainStep
        index={index}
        title="Bridge · Across"
        detail={bridgeDetail({
          fromChain: 'Ethereum',
          token,
          amount: plan.amount,
          balance: funds.mainnetUsdc,
          outputAmount: across.outputAmount,
          fillSeconds: across.fillSeconds,
          format,
        })}
        done={plan.bridged}
      >
        {bridgeApproval.buildRequest ? (
          <ToUnichainTxButton label="Approve USDC" tx={bridgeApprovalTx} />
        ) : (
          <ToUnichainTxButton label="Bridge" tx={bridgeTx} />
        )}
      </ToUnichainStep>
    ) : (
      <ToUnichainStep
        index={index}
        title="Bridge · Native"
        detail={
          funds.unichainEth !== undefined ? `Unichain: ${format(formatUnits(funds.unichainEth, 18))} ETH` : undefined
        }
        done={plan.bridged}
        accessory={
          // To follow the deposit there: Superbridge lists native-bridge deposits by address.
          <TouchableArea
            onPress={() => window.open(superbridgeUrl(plan.amountText ?? '0'), '_blank', 'noopener,noreferrer')}
          >
            <Text variant="body3" color="$accent1">
              Superbridge
            </Text>
          </TouchableArea>
        }
      >
        <ToUnichainTxButton label="Bridge" tx={bridgeTx} />
      </ToUnichainStep>
    )
  const addStep = (index: number): JSX.Element => (
    <ToUnichainStep
      index={index}
      title="Add"
      detail={addTargetDetail({
        isLoading: plan.isLoading,
        addTarget,
        addAmount: add.amount,
        symbol,
        decimals: decimalsOf(symbol),
        chainName: 'Unichain',
        format,
      })}
      done={addDone}
      accessory={
        <AddTargetAccessory
          addTarget={addTarget}
          existingId={plan.existing?.tokenId}
          positionPath={`/positions/v4/unichain/${plan.existing?.tokenId}`}
          mintNew={mintNew}
          onToggleMintNew={() => setMintNew((value) => !value)}
        />
      }
    >
      {tokenApproval.buildRequest ? (
        <ToUnichainTxButton label="Approve USDC" tx={tokenApprovalTx} />
      ) : permit2Approval.buildRequest ? (
        <ToUnichainTxButton label="Permit USDC" tx={permit2ApprovalTx} />
      ) : (
        <ToUnichainTxButton label={addTarget.intoId ? `Add to #${addTarget.intoId}` : 'Create position'} tx={addTx} />
      )}
    </ToUnichainStep>
  )

  return (
    <Flex width="100%" gap="$gap20">
      <MoveHeader
        title="Move to Unichain"
        simulating={simulating}
        refreshing={refreshing}
        onRefresh={onRefresh}
        onClose={onClose}
        backTo={positionInfo ? backTo : undefined}
      />
      {positionInfo && <MoveRoute positionInfo={positionInfo} target={MOVE_TARGET} />}

      {plan.amountText === undefined ? (
        <Text color="$neutral2">{positionInfo ? 'Nothing to move.' : 'Loading…'}</Text>
      ) : (
        <>
          <MoveAmount amountText={plan.amountText} symbol={symbol} />
          {rangeText && (
            <Text variant="body3" color="$neutral2">
              Unichain range: {rangeText}
              {plan.rangeChanged ? ' (fitted to tick spacing)' : ''}
            </Text>
          )}

          <ToUnichainStep
            index={1}
            title="Remove"
            detail={removeDetail({
              amountText: plan.amountText,
              symbol,
              fees: plan.removePending ? [positionInfo?.fee0Amount, positionInfo?.fee1Amount] : undefined,
              format,
            })}
            done={!plan.removePending}
          >
            <ToUnichainTxButton label="Remove" tx={removeTx} />
          </ToUnichainStep>

          {addFirst ? (
            <>
              {addStep(2)}
              {bridgeStep(3)}
            </>
          ) : (
            <>
              {bridgeStep(2)}
              {addStep(3)}
            </>
          )}

          {!addDone && (
            <SimilarPositionsWarning
              similar={similar}
              symbol={symbol}
              decimals={decimalsOf(symbol)}
              positionPath={(id) => `/positions/v4/unichain/${id}`}
              format={format}
            />
          )}
          {plan.unichainPriceWrongSide && (
            <Text variant="body3" color="$statusCritical">
              ETH price on Unichain must be {symbol === 'ETH' ? 'below' : 'above'} the range.
            </Text>
          )}
          {error && (
            <Text variant="body3" color="$statusCritical">
              {error}
            </Text>
          )}
        </>
      )}
    </Flex>
  )
}
