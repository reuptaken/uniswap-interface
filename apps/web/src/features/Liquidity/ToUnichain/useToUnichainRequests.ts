import { ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { CurrencyAmount } from '@uniswap/sdk-core'
import { type Hex, toHex, UniverseChainId } from '@universe/chains'
import { useMemo } from 'react'
import type { PositionInfo } from 'uniswap/src/features/positions/types'
import type { ValidatedTransactionRequest } from 'uniswap/src/features/transactions/types/transactionRequests'
import type { AcrossBridge } from '~/features/Liquidity/FromUnichain/useAcrossBridge'
import { NO_TX, plainTx, type TxRequest, txAmounts } from '~/features/Liquidity/MovePosition/txRequests'
import { chainAddresses } from '~/features/Liquidity/MovePosition/useMovePlan'
import {
  buildBridgeDepositCalldata,
  buildV3RemoveCalldata,
  buildV3RemoveToEthCalldata,
  buildV4RemoveCalldata,
} from '~/features/Liquidity/ToUnichain/buildToUnichainTransactions'
import { ethTokenIndex, movedTokenIndex, UNICHAIN_TARGET } from '~/features/Liquidity/ToUnichain/toUnichain'
import type { ToUnichainPlan } from '~/features/Liquidity/ToUnichain/useToUnichainPlan'
import type { UnichainFunds } from '~/features/Liquidity/ToUnichain/useUnichainFunds'

const sameAddress = (a: string, b: string): boolean => a.localeCompare(b, 'en', { sensitivity: 'accent' }) === 0

/** ETH kept on Unichain for the add's own gas when the wallet holds less than the full amount. */
export const UNICHAIN_GAS_RESERVE_WEI = 100_000_000_000_000n // 0.0001 ETH

/**
 * What an ETH add puts in: the full moved amount when the wallet on Unichain has it (with gas to spare), else what the
 * wallet has besides gas. Whatever the remove and bridge steps' state: ETH already there can go in at once.
 */
export function unichainAddAmount({
  amountWei,
  unichainBalance,
}: {
  amountWei: bigint | undefined
  unichainBalance: bigint | undefined
}): bigint | undefined {
  if (amountWei === undefined || unichainBalance === undefined) {
    return undefined
  }
  const spendable = unichainBalance - UNICHAIN_GAS_RESERVE_WEI
  if (spendable <= 0n) {
    return undefined
  }
  return spendable >= amountWei ? amountWei : spendable
}

/** The remove (mainnet), and the bridge with its approval (mainnet): each undefined until it can be sent. */
export function useToUnichainRequests({
  position,
  plan,
  account,
  funds,
  across,
}: {
  position: PositionInfo | undefined
  plan: ToUnichainPlan
  account: Hex | undefined
  funds: UnichainFunds
  /** USDC's bridge (Across, from the trading API); ETH takes the native bridge. */
  across: AcrossBridge
}): { remove: TxRequest; bridgeApproval: TxRequest; bridge: TxRequest } {
  const { token, amount, removePending, bridged } = plan

  const remove = useMemo((): TxRequest => {
    const ethIndex = position ? ethTokenIndex(position) : undefined
    const isOwner = Boolean(account && position?.owner && sameAddress(position.owner, account))
    if (
      !position?.tokenId ||
      !account ||
      !isOwner ||
      !removePending ||
      !token ||
      amount === undefined ||
      ethIndex === undefined
    ) {
      return NO_TX
    }
    const isV4 = position.version === ProtocolVersion.V4
    const addresses = chainAddresses(UniverseChainId.Mainnet)
    const positionManager = (
      isV4 ? addresses?.v4PositionManagerAddress : addresses?.nonfungiblePositionManagerAddress
    ) as Hex | undefined
    if (!positionManager) {
      return NO_TX
    }
    const [currency0, currency1] = [position.currency0Amount.currency, position.currency1Amount.currency]
    const movedIndex = movedTokenIndex({ token, ethIndex })
    const common = {
      tokenId: BigInt(position.tokenId),
      liquidity: BigInt(position.liquidity ?? '0'),
      movedIndex,
      principal: amount,
      recipient: account,
    }
    // V3's WETH is unwrapped for the native bridge; USDC, and v4's currencies, come out as they are.
    const buildV3 = token === 'ETH' ? buildV3RemoveToEthCalldata : buildV3RemoveCalldata
    const buildRequest = (deadline: bigint): ValidatedTransactionRequest => ({
      to: positionManager,
      chainId: UniverseChainId.Mainnet,
      from: account,
      value: '0x0',
      data: isV4
        ? buildV4RemoveCalldata({ ...common, deadline, currency0, currency1 })
        : buildV3({ ...common, deadline }),
    })
    const moved = CurrencyAmount.fromRawAmount(movedIndex === 0 ? currency0 : currency1, amount.toString())
    const none = CurrencyAmount.fromRawAmount(movedIndex === 0 ? currency1 : currency0, 0)
    const amounts =
      movedIndex === 0
        ? { currency0Amount: moved, currency1Amount: none }
        : { currency0Amount: none, currency1Amount: moved }
    return { buildRequest, amounts }
  }, [position, account, removePending, token, amount])

  // After the remove, once. ETH: exactly the moved ETH into Unichain's native bridge, to the same address there.
  const ethBridge = useMemo((): TxRequest => {
    if (!account || token !== 'ETH' || removePending || bridged || amount === undefined || amount === 0n) {
      return NO_TX
    }
    const buildRequest = (): ValidatedTransactionRequest => ({
      to: UNICHAIN_TARGET.l1StandardBridge,
      chainId: UniverseChainId.Mainnet,
      from: account,
      value: toHex(amount),
      data: buildBridgeDepositCalldata(),
    })
    return { buildRequest, amounts: txAmounts({ token: 'ETH', amount, chainId: UniverseChainId.Mainnet }) }
  }, [account, token, removePending, bridged, amount])

  // USDC: Across' deposit (after its approval) once the wallet on mainnet holds the moved USDC.
  const canBridgeUsdc =
    Boolean(account) &&
    token === 'USDC' &&
    !removePending &&
    !bridged &&
    amount !== undefined &&
    funds.mainnetUsdc !== undefined &&
    funds.mainnetUsdc >= amount
  const usdc = useMemo((): { approval: TxRequest; bridge: TxRequest } => {
    const asTx = (tx: AcrossBridge['tx']): TxRequest =>
      account && amount !== undefined && canBridgeUsdc && tx
        ? plainTx({
            tx,
            chainId: UniverseChainId.Mainnet,
            account,
            amounts: txAmounts({ token: 'USDC', amount, chainId: UniverseChainId.Mainnet }),
          })
        : NO_TX
    return { approval: asTx(across.approval), bridge: across.approval ? NO_TX : asTx(across.tx) }
  }, [account, amount, canBridgeUsdc, across.approval, across.tx])

  return { remove, bridgeApproval: usdc.approval, bridge: token === 'USDC' ? usdc.bridge : ethBridge }
}
