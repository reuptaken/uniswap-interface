import { useQueryClient } from '@tanstack/react-query'
import { ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { type Hex, UniverseChainId } from '@universe/chains'
import { Flex, Text } from '@universe/mycelium'
import { useState } from 'react'
import { ZERO_ADDRESS } from 'uniswap/src/constants/misc'
import { USDC_MAINNET, WRAPPED_NATIVE_CURRENCY } from 'uniswap/src/constants/tokens'
import { useLocalizationContext } from 'uniswap/src/features/language/LocalizationContext'
import { useGetPositionInfo } from 'uniswap/src/features/positions/hooks/useGetPositionInfo'
import { useUSDCPrice } from 'uniswap/src/features/transactions/hooks/useUSDCPrice'
import { buildCurrencyId } from 'uniswap/src/utils/currencyId'
import { NumberType } from 'utilities/src/format/types'
import { formatUnits } from '~/chains'
import {
  type AddToken,
  MAINNET_TARGET,
  mainnetSide,
  type MovedToken,
} from '~/features/Liquidity/FromUnichain/fromUnichain'
import { useFromUnichainStore } from '~/features/Liquidity/FromUnichain/fromUnichainStore'
import { ACROSS_APPROVAL_QUERY, useAcrossBridge } from '~/features/Liquidity/FromUnichain/useAcrossBridge'
import { useFromUnichainPlan } from '~/features/Liquidity/FromUnichain/useFromUnichainPlan'
import { useFromUnichainRequests } from '~/features/Liquidity/FromUnichain/useFromUnichainRequests'
import { useMoveBalances } from '~/features/Liquidity/FromUnichain/useMoveBalances'
import { movePriceView, tickToViewPrice } from '~/features/Liquidity/MovePosition/moveRange'
import { type MoveTargetPool, MoveRoute } from '~/features/Liquidity/MovePosition/MoveRoute'
import { useAddTarget } from '~/features/Liquidity/MovePosition/useAddTarget'
import { chainAddresses } from '~/features/Liquidity/MovePosition/useMovePlan'
import { useSimilarTargetPositions } from '~/features/Liquidity/MovePosition/useMoveTargetPositions'
import type { MoveProps } from '~/features/Liquidity/ToUnichain/ToUnichainMove'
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
import { useDirectLiquidityTx } from '~/features/Liquidity/ToUnichain/useDirectLiquidityTx'
import { useAccount } from '~/hooks/useAccount'

const MOVE_TARGET: MoveTargetPool = {
  chainId: MAINNET_TARGET.chainId,
  poolId: MAINNET_TARGET.pool,
  version: 'v3',
  fee: MAINNET_TARGET.fee,
  tickSpacing: MAINNET_TARGET.tickSpacing,
  currencyIds: [
    buildCurrencyId(MAINNET_TARGET.chainId, MAINNET_TARGET.usdc),
    buildCurrencyId(MAINNET_TARGET.chainId, MAINNET_TARGET.weth),
  ],
}

const decimalsOf = (token: AddToken): number => (token === 'USDC' ? 6 : 18)

/** The mainnet range as prices, low → high, in USDC per ETH. */
function mainnetRangeText({
  range,
  format,
}: {
  range: { tickLower: number; tickUpper: number }
  format: (price: number) => string
}): string {
  const weth = WRAPPED_NATIVE_CURRENCY[UniverseChainId.Mainnet]
  const { view } = movePriceView({
    targetTick: range.tickLower,
    currency0: USDC_MAINNET,
    currency1: weth ?? { decimals: 18 },
  })
  const [low, high] = [tickToViewPrice(range.tickLower, view), tickToViewPrice(range.tickUpper, view)].sort(
    (a, b) => a - b,
  )
  return `${format(low)} → ${format(high)} USDC`
}

/**
 * Moves a Unichain ETH/USDC 0.05% position's liquidity (ETH or USDC, without fees) back to mainnet's v3 USDC/WETH 0.3%
 * pool: remove (Unichain), bridge (Across, via the trading API), add (into the user's position with the same range when
 * there is one). The add doesn't wait for the bridge: it takes what the wallet on mainnet has, up to the full amount.
 */
export function FromUnichainMove({ tokenId, onClose, backTo }: Omit<MoveProps, 'version'>): JSX.Element {
  const account = useAccount()
  const address = account.address as Hex | undefined
  const [added, setAdded] = useState(false)
  const [mintNew, setMintNew] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const { formatNumberOrString } = useLocalizationContext()
  const queryClient = useQueryClient()
  const markBridged = useFromUnichainStore((state) => state.markBridged)

  const { positionInfo, refetch } = useGetPositionInfo({
    owner: address ?? ZERO_ADDRESS,
    protocolVersion: ProtocolVersion.V4,
    tokenId,
    chainId: UniverseChainId.Unichain,
  })
  const plan = useFromUnichainPlan({ position: positionInfo, account: address })
  const balances = useMoveBalances({ account: address, token: plan.token })
  const bridge = useAcrossBridge({ token: plan.token, amount: plan.amount, account: address, enabled: !plan.bridged })
  const { price: wethPrice } = useUSDCPrice(
    plan.token === 'ETH' ? WRAPPED_NATIVE_CURRENCY[UniverseChainId.Mainnet] : undefined,
  )
  const addTarget = useAddTarget({
    chainId: MAINNET_TARGET.chainId,
    version: 'v3',
    positionManager: chainAddresses(MAINNET_TARGET.chainId)?.nonfungiblePositionManagerAddress as Hex | undefined,
    existingId: plan.existing?.tokenId,
    amount: plan.amount,
    side: plan.token ? mainnetSide(plan.token) : 'above',
    range: plan.range,
    mintNew,
  })
  const similarPositions = useSimilarTargetPositions({
    owner: address,
    chainId: MAINNET_TARGET.chainId,
    version: ProtocolVersion.V3,
    poolId: MAINNET_TARGET.pool,
    // USDC is the mainnet pool's token0, WETH its token1.
    tokenIndex: plan.token === undefined ? undefined : plan.token === 'ETH' ? 1 : 0,
    amount: plan.amount,
    range: plan.range,
  })
  const requests = useFromUnichainRequests({
    position: positionInfo,
    plan,
    account: address,
    balances,
    bridge,
    addTarget,
  })

  const refreshBalances = (): void => {
    void balances.refetch()
    void addTarget.refetch()
  }
  const removeTx = useDirectLiquidityTx({
    chainId: UniverseChainId.Unichain,
    ...requests.remove,
    onSuccess: () => {
      refetch()
      refreshBalances()
    },
  })
  const bridgeApprovalTx = useDirectLiquidityTx({
    chainId: UniverseChainId.Unichain,
    ...requests.bridgeApproval,
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: [ACROSS_APPROVAL_QUERY] }),
  })
  const bridgeTx = useDirectLiquidityTx({
    chainId: UniverseChainId.Unichain,
    ...requests.bridge,
    onSuccess: () => {
      if (plan.moveKey) {
        markBridged(plan.moveKey)
      }
      refreshBalances()
    },
  })
  const addApprovalTx = useDirectLiquidityTx({
    chainId: UniverseChainId.Mainnet,
    ...requests.addApproval,
    onSuccess: refreshBalances,
  })
  const addTx = useDirectLiquidityTx({
    chainId: UniverseChainId.Mainnet,
    ...requests.add,
    onSuccess: () => {
      setAdded(true)
      refreshBalances()
    },
  })

  // Balances and positions here poll slowly; this reloads every read on the page at once.
  const onRefresh = (): void => {
    setRefreshing(true)
    refetch()
    void Promise.all([queryClient.invalidateQueries(), balances.refetch(), addTarget.refetch()]).finally(() =>
      setRefreshing(false),
    )
  }
  const format = (value: number | string): string => formatNumberOrString({ value, type: NumberType.TokenNonTx })
  const { token, amount } = plan
  const errors = [removeTx, bridgeApprovalTx, bridgeTx, addApprovalTx, addTx].map((tx) => tx.error)
  const error = errors.find(Boolean) ?? (plan.bridged ? undefined : bridge.error)

  // Already about this much in a mainnet position (other than a filled add target, which the Add line names).
  const similar = similarPositions.filter(
    (similarOne) => !(addTarget.filled && similarOne.tokenId === plan.existing?.tokenId),
  )
  // With the full amount already on mainnet the add can go first; the bridge then just tops the wallet up again.
  const { done: addDone, first: addFirst } = addStepOrder({
    addTarget,
    added,
    bridged: plan.bridged,
    addAmount: requests.add.amount,
  })
  const bridgeStep = ({ index, moved }: { index: number; moved: MovedToken }): JSX.Element => (
    <ToUnichainStep
      index={index}
      title="Bridge · Across"
      detail={bridgeDetail({
        fromChain: 'Unichain',
        token: moved,
        amount: plan.amount,
        balance: balances.unichain,
        outputAmount: bridge.outputAmount,
        fillSeconds: bridge.fillSeconds,
        ethPrice: wethPrice ? Number(wethPrice.toSignificant(8)) : undefined,
        format,
      })}
      done={plan.bridged}
    >
      {requests.bridgeApproval.buildRequest ? (
        <ToUnichainTxButton label="Approve USDC" tx={bridgeApprovalTx} />
      ) : (
        <ToUnichainTxButton label="Bridge" tx={bridgeTx} />
      )}
    </ToUnichainStep>
  )
  const addStep = ({ index, moved }: { index: number; moved: MovedToken }): JSX.Element => (
    <ToUnichainStep
      index={index}
      title="Add"
      detail={addTargetDetail({
        isLoading: plan.isLoading,
        addTarget,
        addAmount: requests.add.amount,
        symbol: requests.add.token ?? moved,
        decimals: decimalsOf(moved),
        chainName: 'Ethereum',
        format,
      })}
      done={addDone}
      accessory={
        <AddTargetAccessory
          addTarget={addTarget}
          existingId={plan.existing?.tokenId}
          positionPath={`/positions/v3/ethereum/${plan.existing?.tokenId}`}
          mintNew={mintNew}
          onToggleMintNew={() => setMintNew((value) => !value)}
        />
      }
    >
      {requests.addApproval.buildRequest ? (
        <ToUnichainTxButton label={`Approve ${requests.add.token ?? moved}`} tx={addApprovalTx} />
      ) : (
        <ToUnichainTxButton label={addTarget.intoId ? `Add to #${addTarget.intoId}` : 'Create position'} tx={addTx} />
      )}
    </ToUnichainStep>
  )

  return (
    <Flex width="100%" gap="$gap20">
      <MoveHeader
        title="Move to Ethereum"
        refreshing={refreshing}
        onRefresh={onRefresh}
        onClose={onClose}
        backTo={positionInfo ? backTo : undefined}
      />
      {positionInfo && <MoveRoute positionInfo={positionInfo} target={MOVE_TARGET} />}

      {!token || amount === undefined ? (
        <Text color="$neutral2">{positionInfo ? 'Nothing to move.' : 'Loading…'}</Text>
      ) : (
        <>
          <MoveAmount amountText={formatUnits(amount, decimalsOf(token))} symbol={token} />
          {plan.range && (
            <Text variant="body3" color="$neutral2">
              Ethereum range: {mainnetRangeText({ range: plan.range, format })}
              {plan.rangeChanged ? ' (fitted to tick spacing)' : ''}
            </Text>
          )}

          <ToUnichainStep
            index={1}
            title="Remove"
            detail={removeDetail({
              amountText: formatUnits(amount, decimalsOf(token)),
              symbol: token,
              fees: plan.removePending ? [positionInfo?.fee0Amount, positionInfo?.fee1Amount] : undefined,
              format,
            })}
            done={!plan.removePending}
          >
            <ToUnichainTxButton label="Remove" tx={removeTx} />
          </ToUnichainStep>

          {addFirst ? (
            <>
              {addStep({ index: 2, moved: token })}
              {bridgeStep({ index: 3, moved: token })}
            </>
          ) : (
            <>
              {bridgeStep({ index: 2, moved: token })}
              {addStep({ index: 3, moved: token })}
            </>
          )}

          {!addDone && (
            <SimilarPositionsWarning
              similar={similar}
              symbol={token === 'ETH' ? 'ETH' : 'USDC'}
              decimals={decimalsOf(token)}
              positionPath={(id) => `/positions/v3/ethereum/${id}`}
              format={format}
            />
          )}
          {plan.mainnetPriceWrongSide && (
            <Text variant="body3" color="$statusCritical">
              ETH price on Ethereum must be {token === 'ETH' ? 'below' : 'above'} the range.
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
