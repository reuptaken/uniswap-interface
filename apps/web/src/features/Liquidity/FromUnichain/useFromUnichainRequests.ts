import { type Hex, toHex, UniverseChainId } from '@universe/chains'
import { useMemo } from 'react'
import { nativeOnChain, USDC_UNICHAIN } from 'uniswap/src/constants/tokens'
import type { PositionInfo } from 'uniswap/src/features/positions/types'
import type { ValidatedTransactionRequest } from 'uniswap/src/features/transactions/types/transactionRequests'
import {
  buildApproveCalldata,
  buildMainnetV3AddCalldata,
} from '~/features/Liquidity/FromUnichain/buildFromUnichainTransactions'
import { type AddToken, MAINNET_TARGET, type MovedToken } from '~/features/Liquidity/FromUnichain/fromUnichain'
import type { AcrossBridge } from '~/features/Liquidity/FromUnichain/useAcrossBridge'
import type { FromUnichainPlan } from '~/features/Liquidity/FromUnichain/useFromUnichainPlan'
import type { MoveBalances } from '~/features/Liquidity/FromUnichain/useMoveBalances'
import { NO_TX, plainTx, type TxRequest, txAmounts } from '~/features/Liquidity/MovePosition/txRequests'
import { type AddTarget, moveTarget } from '~/features/Liquidity/MovePosition/useAddTarget'
import { chainAddresses } from '~/features/Liquidity/MovePosition/useMovePlan'
import { buildV4RemoveCalldata } from '~/features/Liquidity/ToUnichain/buildToUnichainTransactions'
import { UNICHAIN_GAS_RESERVE_WEI } from '~/features/Liquidity/ToUnichain/useToUnichainRequests'

export type { TxRequest }
const NONE = NO_TX

/** ETH kept on mainnet for the add's own gas when the wallet holds less than the full amount. */
export const MAINNET_GAS_RESERVE_WEI = 3_000_000_000_000_000n // 0.003 ETH

const sameAddress = (a: string, b: string): boolean => a.localeCompare(b, 'en', { sensitivity: 'accent' }) === 0

export interface AddFunding {
  token: AddToken
  amount: bigint
}

const upTo = (spendable: bigint, amount: bigint): bigint | undefined =>
  spendable <= 0n ? undefined : spendable >= amount ? amount : spendable

/**
 * What the add puts in: the full moved amount when the wallet on mainnet has it, else what the wallet has. Whatever the
 * bridge's state: what's already there can go in at once. An ETH move goes in as WETH when the wallet's WETH covers at
 * least as much as its ETH would (ETH keeps a gas reserve back).
 */
export function mainnetAddFunding({
  token,
  amount,
  balance,
  weth,
}: {
  token: MovedToken | undefined
  amount: bigint | undefined
  balance: bigint | undefined
  weth?: bigint
}): AddFunding | undefined {
  if (!token || amount === undefined) {
    return undefined
  }
  if (token === 'USDC') {
    const usdc = balance === undefined ? undefined : upTo(balance, amount)
    return usdc === undefined ? undefined : { token, amount: usdc }
  }
  const fromWeth = weth === undefined ? undefined : upTo(weth, amount)
  const fromEth = balance === undefined ? undefined : upTo(balance - MAINNET_GAS_RESERVE_WEI, amount)
  if (fromWeth !== undefined && (fromEth === undefined || fromWeth >= fromEth)) {
    return { token: 'WETH', amount: fromWeth }
  }
  return fromEth === undefined ? undefined : { token: 'ETH', amount: fromEth }
}

/** Remove (Unichain), bridge and its approval (Unichain), add and its approval (mainnet): each undefined until it can go. */
export function useFromUnichainRequests({
  position,
  plan,
  account,
  balances,
  bridge,
  addTarget,
}: {
  position: PositionInfo | undefined
  plan: FromUnichainPlan
  account: Hex | undefined
  balances: MoveBalances
  bridge: AcrossBridge
  /** Where the add goes, and how much it still needs (see useAddTarget). */
  addTarget: AddTarget
}): {
  remove: TxRequest
  bridgeApproval: TxRequest
  bridge: TxRequest
  addApproval: TxRequest
  add: TxRequest & { amount: bigint | undefined; token: AddToken | undefined }
} {
  const { token, amount, removePending, bridged, range, mainnetPriceWrongSide, isLoading } = plan

  const remove = useMemo((): TxRequest => {
    const positionManager = chainAddresses(UniverseChainId.Unichain)?.v4PositionManagerAddress as Hex | undefined
    const isOwner = Boolean(account && position?.owner && sameAddress(position.owner, account))
    if (
      !position?.tokenId ||
      !account ||
      !isOwner ||
      !removePending ||
      !token ||
      amount === undefined ||
      !positionManager
    ) {
      return NONE
    }
    const tokenId = BigInt(position.tokenId)
    const liquidity = BigInt(position.liquidity ?? '0')
    const buildRequest = (deadline: bigint): ValidatedTransactionRequest => ({
      to: positionManager,
      chainId: UniverseChainId.Unichain,
      from: account,
      value: '0x0',
      data: buildV4RemoveCalldata({
        tokenId,
        liquidity,
        movedIndex: token === 'ETH' ? 0 : 1,
        principal: amount,
        recipient: account,
        deadline,
        currency0: nativeOnChain(UniverseChainId.Unichain),
        currency1: USDC_UNICHAIN,
      }),
    })
    return { buildRequest, amounts: txAmounts({ token, amount, chainId: UniverseChainId.Unichain }) }
  }, [position, account, removePending, token, amount])

  // The bridge takes the full moved amount once the wallet on Unichain holds it (ETH: with gas to spare).
  const unichainNeeds = amount === undefined ? undefined : token === 'ETH' ? amount + UNICHAIN_GAS_RESERVE_WEI : amount
  const canBridge =
    Boolean(account && token) &&
    !bridged &&
    unichainNeeds !== undefined &&
    balances.unichain !== undefined &&
    balances.unichain >= unichainNeeds
  const bridgeApproval = useMemo(
    (): TxRequest =>
      account && token && amount !== undefined && canBridge && bridge.approval
        ? plainTx({
            tx: bridge.approval,
            chainId: UniverseChainId.Unichain,
            account,
            amounts: txAmounts({ token, amount, chainId: UniverseChainId.Unichain }),
          })
        : NONE,
    [account, token, amount, canBridge, bridge.approval],
  )
  const bridgeRequest = useMemo(
    (): TxRequest =>
      account && token && amount !== undefined && canBridge && bridge.tx && !bridge.approval
        ? plainTx({
            tx: bridge.tx,
            chainId: UniverseChainId.Unichain,
            account,
            amounts: txAmounts({ token, amount, chainId: UniverseChainId.Unichain }),
          })
        : NONE,
    [account, token, amount, canBridge, bridge.tx, bridge.approval],
  )

  const { intoId } = addTarget
  const funding = addTarget.filled
    ? undefined
    : mainnetAddFunding({ token, amount: addTarget.amount, balance: balances.mainnet, weth: balances.mainnetWeth })
  const addToken = funding?.token
  const addAmount = funding?.amount
  const npm = chainAddresses(UniverseChainId.Mainnet)?.nonfungiblePositionManagerAddress as Hex | undefined
  const needsApproval =
    addToken !== undefined &&
    addToken !== 'ETH' &&
    addAmount !== undefined &&
    (balances.mainnetAllowance ?? 0n) < addAmount
  const addReady = Boolean(
    account && token && npm && addAmount !== undefined && range && !mainnetPriceWrongSide && !isLoading,
  )

  const addApproval = useMemo((): TxRequest => {
    if (!addReady || !needsApproval || !account || !npm) {
      return NONE
    }
    const data = buildApproveCalldata({ spender: npm, amount: addAmount })
    return plainTx({
      tx: { to: addToken === 'USDC' ? MAINNET_TARGET.usdc : MAINNET_TARGET.weth, data, value: 0n },
      chainId: UniverseChainId.Mainnet,
      account,
      amounts: txAmounts({ token: addToken, amount: addAmount, chainId: UniverseChainId.Mainnet }),
    })
  }, [addReady, needsApproval, account, npm, addToken, addAmount])

  const add = useMemo((): TxRequest & { amount: bigint | undefined; token: AddToken | undefined } => {
    if (!addReady || needsApproval || !account || !npm || !addToken || addAmount === undefined || !range) {
      return { ...NONE, amount: addAmount, token: addToken }
    }
    const target = moveTarget(intoId)
    const buildRequest = (deadline: bigint): ValidatedTransactionRequest => ({
      to: npm,
      chainId: UniverseChainId.Mainnet,
      from: account,
      value: addToken === 'ETH' ? toHex(addAmount) : '0x0',
      data: buildMainnetV3AddCalldata({
        target,
        ...range,
        token: addToken,
        amount: addAmount,
        recipient: account,
        deadline,
      }),
    })
    return {
      buildRequest,
      amounts: txAmounts({ token: addToken, amount: addAmount, chainId: UniverseChainId.Mainnet }),
      amount: addAmount,
      token: addToken,
    }
  }, [addReady, needsApproval, account, npm, addToken, addAmount, range, intoId])

  return { remove, bridgeApproval, bridge: bridgeRequest, addApproval, add }
}
