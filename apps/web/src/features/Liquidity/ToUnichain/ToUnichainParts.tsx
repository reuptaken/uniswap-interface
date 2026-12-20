import type { Currency, CurrencyAmount } from '@uniswap/sdk-core'
import { Button, Flex, ModalCloseIcon, Text, TouchableArea } from '@universe/mycelium'
import { type ReactNode, useState } from 'react'
import { Link } from 'react-router'
import { Check } from 'ui/src/components/icons/Check'
import { CopySheets } from 'ui/src/components/icons/CopySheets'
import { RotateRight } from 'ui/src/components/icons/RotateRight'
import { formatUnits } from '~/chains'
import type { AddTarget } from '~/features/Liquidity/MovePosition/useAddTarget'
import type { DirectLiquidityTx } from '~/features/Liquidity/ToUnichain/useDirectLiquidityTx'

/** One step of the move: its number and name, what it does, and its button (or a "Done" mark). */
export function ToUnichainStep({
  index,
  title,
  detail,
  done,
  accessory,
  children,
}: {
  index: number
  title: string
  detail?: ReactNode
  done?: boolean
  /** Beside the detail, kept when done (e.g. a link to follow the step elsewhere). */
  accessory?: ReactNode
  /** The step's action; hidden once done. */
  children?: ReactNode
}): JSX.Element {
  return (
    <Flex
      row
      alignItems="center"
      justifyContent="space-between"
      gap="$gap16"
      p="$spacing16"
      borderRadius="$rounded16"
      borderWidth="$spacing1"
      borderColor={done ? '$statusSuccess' : '$surface3'}
    >
      <Flex row alignItems="center" gap="$gap12" shrink>
        <Text variant="subheading1" color={done ? '$statusSuccess' : '$neutral2'}>
          {done ? '✓' : index}
        </Text>
        <Flex gap="$spacing2" shrink>
          <Text variant="subheading1">{title}</Text>
          <Flex row alignItems="center" gap="$gap8">
            {detail !== undefined && (
              <Text variant="body3" color="$neutral2">
                {detail}
              </Text>
            )}
            {accessory}
          </Flex>
        </Flex>
      </Flex>
      {done ? (
        <Text variant="body3" color="$statusSuccess">
          Done
        </Text>
      ) : (
        children
      )}
    </Flex>
  )
}

/** A step's button: brief label, spinner while estimating or waiting for the wallet. */
export function ToUnichainStepButton({
  label,
  onPress,
  disabled,
  loading,
}: {
  label: string
  onPress: () => void
  disabled?: boolean
  loading?: boolean
}): JSX.Element {
  return (
    <Flex row flexShrink={0}>
      <Button size="small" variant="branded" onPress={onPress} disabled={disabled} loading={loading}>
        {label}
      </Button>
    </Flex>
  )
}

/** A step's transaction button: its label, or "Confirm in wallet" while the wallet asks; enabled once simulated. */
export function ToUnichainTxButton({ label, tx }: { label: string; tx: DirectLiquidityTx }): JSX.Element {
  return (
    <ToUnichainStepButton
      label={tx.confirming ? 'Confirm in wallet' : label}
      onPress={tx.send}
      disabled={!tx.ready || tx.confirming || tx.busy}
      loading={tx.estimating || tx.confirming}
    />
  )
}

/** The add step's line: how much goes in, and whether into an existing position (what it still lacks) or a new one. */
export function addTargetDetail({
  isLoading,
  addTarget,
  addAmount,
  symbol,
  decimals,
  chainName,
  format,
}: {
  isLoading: boolean
  addTarget: AddTarget
  /** What the wallet can put in now (see the requests' add amount); undefined: nothing there. */
  addAmount: bigint | undefined
  symbol: string
  decimals: number
  chainName: string
  format: (value: string) => string
}): string {
  const show = (value: bigint): string => format(formatUnits(value, decimals))
  const { intoId, amount, heldAmount, filled } = addTarget
  if (filled && heldAmount !== undefined) {
    return `#${intoId} holds ${show(heldAmount)} ${symbol}`
  }
  if (isLoading || amount === undefined) {
    return 'Searching…'
  }
  const into = intoId ? `into #${intoId}` : 'as a new position'
  if (addAmount === undefined) {
    return `${into} · No ${symbol} on ${chainName}`
  }
  const value = addAmount < amount ? `${show(addAmount)} of ${show(amount)}` : show(addAmount)
  return `${value} ${symbol} ${into}`
}

/** Beside the add's line: a link to the target position, and the switch between it and a new position. */
export function AddTargetAccessory({
  addTarget,
  existingId,
  positionPath,
  mintNew,
  onToggleMintNew,
}: {
  addTarget: AddTarget
  existingId: string | undefined
  /** The existing position's page. */
  positionPath: string
  mintNew: boolean
  onToggleMintNew: () => void
}): JSX.Element | null {
  if (!existingId) {
    return null
  }
  return (
    <Flex row alignItems="center" gap="$gap8">
      {addTarget.intoId && (
        <Link to={positionPath} target="_blank">
          <Text variant="body3" color="$accent1">
            #{existingId}
          </Text>
        </Link>
      )}
      {(addTarget.canMintNew || mintNew) && (
        <TouchableArea onPress={onToggleMintNew}>
          <Text variant="body3" color="$accent1">
            {mintNew ? `Use #${existingId}` : 'New position'}
          </Text>
        </TouchableArea>
      )}
    </Flex>
  )
}

/**
 * The add step's state: done once the target holds the moved amount (a new position, not yet listed, by the add's own
 * success); first after the remove, ahead of the bridge, while the wallet can already put in all the target still lacks.
 */
export function addStepOrder({
  addTarget,
  added,
  bridged,
  addAmount,
}: {
  addTarget: AddTarget
  added: boolean
  bridged: boolean
  addAmount: bigint | undefined
}): { done: boolean; first: boolean } {
  const done = addTarget.filled || (added && !addTarget.intoId)
  const fullyFunded = addAmount !== undefined && addAmount === addTarget.amount
  return { done, first: !bridged && (done || fullyFunded) }
}

/**
 * The bridge step's line. Short of the amount in the wallet where it leaves (the remove not done yet, or the funds
 * gone): how much is there of what's needed, as the bridge can't go yet. Otherwise: what arrives, and when.
 */
export function bridgeDetail({
  fromChain,
  token,
  amount,
  balance,
  outputAmount,
  fillSeconds,
  ethPrice,
  format,
}: {
  /** Where the token leaves. */
  fromChain: string
  token: 'ETH' | 'USDC'
  /** What the bridge sends. */
  amount: bigint | undefined
  /** The wallet's token where it leaves. */
  balance: bigint | undefined
  outputAmount: bigint | undefined
  fillSeconds: number | undefined
  /** USDC per ETH, to put an ETH fee in USDC too. */
  ethPrice?: number
  format: (value: string) => string
}): string | undefined {
  const decimals = token === 'ETH' ? 18 : 6
  const show = (value: bigint): string => format(formatUnits(value, decimals))
  const fee = bridgeFeeText({ token, amount, outputAmount, ethPrice, format })
  const withFee = (text: string): string => (fee ? `${text} · ${fee}` : text)
  if (amount !== undefined && balance !== undefined && balance < amount) {
    return withFee(`${show(balance)} of ${show(amount)} ${token} on ${fromChain}`)
  }
  if (outputAmount === undefined) {
    return undefined
  }
  return withFee(`Arrives ≈ ${show(outputAmount)} ${token}${fillSeconds !== undefined ? ` in ~${fillSeconds} s` : ''}`)
}

/** What the bridge keeps (sent minus what arrives), and for ETH its USDC worth: "fee ≈ 0.106 ETH ≈ 148.35 USDC". */
function bridgeFeeText({
  token,
  amount,
  outputAmount,
  ethPrice,
  format,
}: {
  token: 'ETH' | 'USDC'
  amount: bigint | undefined
  outputAmount: bigint | undefined
  ethPrice: number | undefined
  format: (value: string) => string
}): string | undefined {
  if (amount === undefined || outputAmount === undefined || outputAmount > amount) {
    return undefined
  }
  const fee = formatUnits(amount - outputAmount, token === 'ETH' ? 18 : 6)
  const inUsdc =
    token === 'ETH' && ethPrice !== undefined ? ` ≈ ${format((Number(fee) * ethPrice).toFixed(2))} USDC` : ''
  return `fee ≈ ${format(fee)} ${token}${inUsdc}`
}

/**
 * A move's title with its refresh button. In a modal (`onClose`): a close button, the title centered, as the other
 * liquidity modals; on a page (`backTo`): the title large, with a link back to the position.
 */
export function MoveHeader({
  title,
  simulating = false,
  refreshing,
  onRefresh,
  onClose,
  backTo,
}: {
  title: string
  simulating?: boolean
  refreshing: boolean
  onRefresh: () => void
  onClose?: () => void
  backTo?: string
}): JSX.Element {
  const refresh = (
    <TouchableArea onPress={onRefresh} disabled={refreshing} aria-label="Refresh">
      <RotateRight size="$icon.16" color={refreshing ? '$neutral3' : '$neutral2'} />
    </TouchableArea>
  )
  const suffix = (variant: 'body2' | 'heading3'): JSX.Element | null =>
    simulating ? (
      <Text variant={variant} color="$statusWarning">
        {' '}
        (simulation)
      </Text>
    ) : null

  if (onClose) {
    return (
      <Flex row alignItems="center" gap="$spacing4" width="100%">
        <ModalCloseIcon testId="MoveCrossChainModal-close" onClose={onClose} />
        <Text variant="body2" flexGrow={1} textAlign="center">
          {title}
          {suffix('body2')}
        </Text>
        {refresh}
      </Flex>
    )
  }
  return (
    <Flex row alignItems="center" justifyContent="space-between">
      <Text variant="heading3">
        {title}
        {suffix('heading3')}
      </Text>
      <Flex row alignItems="center" gap="$gap12">
        {refresh}
        {backTo && (
          <Link to={backTo}>
            <Text variant="body3" color="$neutral2">
              Back to position
            </Text>
          </Link>
        )}
      </Flex>
    </Flex>
  )
}

const COPIED_MS = 1500

/** The amount being moved, with a button copying it (as a plain number, to paste into a bridge or a wallet). */
export function MoveAmount({ amountText, symbol }: { amountText: string; symbol: string }): JSX.Element {
  const [copied, setCopied] = useState(false)
  const onCopy = (): void => {
    void navigator.clipboard.writeText(amountText)
    setCopied(true)
    setTimeout(() => setCopied(false), COPIED_MS)
  }
  return (
    <Flex row alignItems="center" gap="$gap8">
      <Text variant="subheading1">
        {amountText} {symbol}
      </Text>
      <TouchableArea onPress={onCopy} aria-label="Copy amount">
        {copied ? <Check size="$icon.16" color="$statusSuccess" /> : <CopySheets size="$icon.16" color="$neutral2" />}
      </TouchableArea>
    </Flex>
  )
}

/**
 * The remove step's line: the moved amount, and the fees the remove collects to the wallet (those with any), at
 * display precision.
 */
export function removeDetail({
  amountText,
  symbol,
  fees,
  format,
}: {
  amountText: string
  symbol: string
  /** The position's uncollected fees; undefined once removed (they went out with it, no longer shown). */
  fees: (CurrencyAmount<Currency> | undefined)[] | undefined
  format: (value: string) => string
}): string {
  if (!fees) {
    return `${format(amountText)} ${symbol} out`
  }
  const held = fees.filter((fee): fee is CurrencyAmount<Currency> => !!fee && fee.greaterThan(0))
  const feeText = held.map((fee) => `${format(fee.toExact())} ${fee.currency.symbol ?? ''}`.trim()).join(' + ')
  // Unknown fees (none read for the position) aren't "no fees".
  const feePart = feeText ? `fees ${feeText} to wallet` : fees.some(Boolean) ? 'no fees' : 'fees to wallet'
  return `${format(amountText)} ${symbol} out · ${feePart}`
}

/**
 * Positions in the target pool already holding about the moved amount: it may have been moved already (by hand, or
 * from another browser), so adding it again would double it. A warning, not a block: it can be a coincidence.
 */
export function SimilarPositionsWarning({
  similar,
  symbol,
  decimals,
  positionPath,
  format,
}: {
  similar: { tokenId: string; held: bigint }[]
  symbol: string
  decimals: number
  positionPath: (tokenId: string) => string
  format: (value: string) => string
}): JSX.Element | null {
  if (similar.length === 0) {
    return null
  }
  return (
    <Flex row flexWrap="wrap" gap="$gap4" alignItems="center">
      {similar.map(({ tokenId, held }, index) => (
        <Flex row key={tokenId} gap="$gap4" alignItems="center">
          <Link to={positionPath(tokenId)} target="_blank">
            <Text variant="body3" color="$statusWarning" textDecorationLine="underline">
              #{tokenId}
            </Text>
          </Link>
          <Text variant="body3" color="$statusWarning">
            holds {format(formatUnits(held, decimals))} {symbol}
            {index < similar.length - 1 ? ',' : ''}
          </Text>
        </Flex>
      ))}
      <Text variant="body3" color="$statusWarning">
        — moved already?
      </Text>
    </Flex>
  )
}
