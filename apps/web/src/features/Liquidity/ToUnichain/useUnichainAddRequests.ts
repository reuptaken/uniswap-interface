import { Pool as V4Pool } from '@uniswap/v4-sdk'
import { type Hex, toHex } from '@universe/chains'
import { useMemo } from 'react'
import { ZERO_ADDRESS } from 'uniswap/src/constants/misc'
import { nativeOnChain, USDC_UNICHAIN } from 'uniswap/src/constants/tokens'
import type { ValidatedTransactionRequest } from 'uniswap/src/features/transactions/types/transactionRequests'
import { buildApproveCalldata } from '~/features/Liquidity/FromUnichain/buildFromUnichainTransactions'
import { NO_TX, plainTx, type TxRequest, txAmounts } from '~/features/Liquidity/MovePosition/txRequests'
import { type AddTarget, moveTarget } from '~/features/Liquidity/MovePosition/useAddTarget'
import { chainAddresses } from '~/features/Liquidity/MovePosition/useMovePlan'
import {
  buildPermit2ApproveCalldata,
  buildUnichainAddCalldata,
} from '~/features/Liquidity/ToUnichain/buildToUnichainTransactions'
import { type MovedToken, UNICHAIN_TARGET } from '~/features/Liquidity/ToUnichain/toUnichain'
import type { ToUnichainPlan } from '~/features/Liquidity/ToUnichain/useToUnichainPlan'
import { unichainAddAmount } from '~/features/Liquidity/ToUnichain/useToUnichainRequests'
import { UNICHAIN_PERMIT2, type UnichainFunds } from '~/features/Liquidity/ToUnichain/useUnichainFunds'

// How long Permit2's allowance for the position manager lasts: enough to send the add, not a standing one.
const PERMIT2_ALLOWANCE_SECONDS = 24 * 60 * 60
// An allowance expiring sooner than this is renewed first: the add must land before it runs out.
const PERMIT2_EXPIRY_MARGIN_SECONDS = 10 * 60

/**
 * What the add puts in, of what the target still needs: all of it when the wallet on Unichain has it, else what's there
 * (ETH: keeping gas back). Undefined with nothing there, or nothing left to add.
 */
export function unichainAddFunding({
  token,
  amount,
  funds,
}: {
  token: MovedToken | undefined
  amount: bigint | undefined
  funds: Pick<UnichainFunds, 'unichainEth' | 'unichainUsdc'>
}): bigint | undefined {
  if (!token || amount === undefined || amount === 0n) {
    return undefined
  }
  if (token === 'ETH') {
    return unichainAddAmount({ amountWei: amount, unichainBalance: funds.unichainEth })
  }
  const usdc = funds.unichainUsdc
  return usdc === undefined || usdc <= 0n ? undefined : usdc >= amount ? amount : usdc
}

/**
 * The add on Unichain and, for USDC, the two approvals before it (the token to Permit2, then Permit2's own allowance for
 * the position manager), each exactly the amount: each undefined until it can be sent, the add until both are done.
 */
export function useUnichainAddRequests({
  plan,
  account,
  funds,
  addTarget,
}: {
  plan: ToUnichainPlan
  account: Hex | undefined
  funds: UnichainFunds
  /** Where the add goes, and how much it still needs (see useAddTarget). */
  addTarget: AddTarget
}): {
  tokenApproval: TxRequest
  permit2Approval: TxRequest
  /** `amount`: what the add puts in (see unichainAddFunding); undefined when there's nothing to put in. */
  add: TxRequest & { amount: bigint | undefined }
} {
  const { token, range, unichainSlot0, unichainPriceWrongSide, isLoading } = plan
  const { intoId } = addTarget
  const addAmount = addTarget.filled ? undefined : unichainAddFunding({ token, amount: addTarget.amount, funds })
  const positionManager = chainAddresses(UNICHAIN_TARGET.chainId)?.v4PositionManagerAddress as Hex | undefined
  const ready = Boolean(account && positionManager && addAmount && range && unichainSlot0 && !unichainPriceWrongSide)
  const usdcAmount = token === 'USDC' && ready ? addAmount : undefined

  const nowSeconds = Math.floor(Date.now() / 1000)
  const needsTokenApproval = usdcAmount !== undefined && (funds.permit2TokenAllowance ?? 0n) < usdcAmount
  const permit2 = funds.permit2Allowance
  const needsPermit2Approval =
    usdcAmount !== undefined &&
    (!permit2 || permit2.amount < usdcAmount || permit2.expiration < nowSeconds + PERMIT2_EXPIRY_MARGIN_SECONDS)

  const approvals = useMemo((): { tokenApproval: TxRequest; permit2Approval: TxRequest } => {
    if (!account || !positionManager || usdcAmount === undefined) {
      return { tokenApproval: NO_TX, permit2Approval: NO_TX }
    }
    const amounts = txAmounts({ token: 'USDC', amount: usdcAmount, chainId: UNICHAIN_TARGET.chainId })
    const usdc = USDC_UNICHAIN.address as Hex
    // One at a time: the token's approval to Permit2 first, then Permit2's to the position manager.
    if (needsTokenApproval) {
      const data = buildApproveCalldata({ spender: UNICHAIN_PERMIT2, amount: usdcAmount })
      return {
        tokenApproval: plainTx({
          tx: { to: usdc, data, value: 0n },
          chainId: UNICHAIN_TARGET.chainId,
          account,
          amounts,
        }),
        permit2Approval: NO_TX,
      }
    }
    if (!needsPermit2Approval) {
      return { tokenApproval: NO_TX, permit2Approval: NO_TX }
    }
    const data = buildPermit2ApproveCalldata({
      token: usdc,
      spender: positionManager,
      amount: usdcAmount,
      expiration: Math.floor(Date.now() / 1000) + PERMIT2_ALLOWANCE_SECONDS,
    })
    return {
      tokenApproval: NO_TX,
      permit2Approval: plainTx({
        tx: { to: UNICHAIN_PERMIT2, data, value: 0n },
        chainId: UNICHAIN_TARGET.chainId,
        account,
        amounts,
      }),
    }
  }, [account, positionManager, usdcAmount, needsTokenApproval, needsPermit2Approval])

  const add = useMemo((): TxRequest & { amount: bigint | undefined } => {
    const approvalsPending = needsTokenApproval || needsPermit2Approval
    if (
      !ready ||
      approvalsPending ||
      isLoading ||
      !account ||
      !positionManager ||
      !token ||
      !addAmount ||
      !range ||
      !unichainSlot0
    ) {
      return { ...NO_TX, amount: addAmount }
    }
    const pool = new V4Pool(
      nativeOnChain(UNICHAIN_TARGET.chainId),
      USDC_UNICHAIN,
      UNICHAIN_TARGET.fee,
      UNICHAIN_TARGET.tickSpacing,
      ZERO_ADDRESS,
      unichainSlot0.sqrtPriceX96.toString(),
      0,
      unichainSlot0.tick,
    )
    const target = moveTarget(intoId)
    const buildRequest = (deadline: bigint): ValidatedTransactionRequest => ({
      to: positionManager,
      chainId: UNICHAIN_TARGET.chainId,
      from: account,
      value: token === 'ETH' ? toHex(addAmount) : '0x0',
      data: buildUnichainAddCalldata({
        target,
        pool,
        ...range,
        token,
        amount: addAmount,
        recipient: account,
        deadline,
      }),
    })
    return {
      buildRequest,
      amounts: txAmounts({ token, amount: addAmount, chainId: UNICHAIN_TARGET.chainId }),
      amount: addAmount,
    }
  }, [
    ready,
    needsTokenApproval,
    needsPermit2Approval,
    isLoading,
    account,
    positionManager,
    token,
    addAmount,
    range,
    unichainSlot0,
    intoId,
  ])

  return { ...approvals, add }
}
