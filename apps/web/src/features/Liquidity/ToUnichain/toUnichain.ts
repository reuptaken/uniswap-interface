import { PositionStatus, ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { UniverseChainId } from '@universe/chains'
import { USDC_MAINNET, USDC_UNICHAIN, WRAPPED_NATIVE_CURRENCY } from 'uniswap/src/constants/tokens'
import type { PositionInfo } from 'uniswap/src/features/positions/types'
import type { MoveSide } from '~/features/Liquidity/MovePosition/buildMoveTransaction'

/** Where mainnet ETH/USDC liquidity goes: Unichain's v4 ETH/USDC 0.05% pool (no hook). ETH is its token0. */
export const UNICHAIN_TARGET = {
  chainId: UniverseChainId.Unichain,
  poolId: '0x3258f413c7a88cda2fa8709a589d221a80f6574f63df5a5b6774485d8acc39d9',
  usdc: USDC_UNICHAIN.address,
  fee: 500,
  tickSpacing: 10,
  /**
   * Unichain's L1StandardBridge (proxy) on Ethereum: the native bridge, the one Superbridge uses. As listed by the
   * Superchain Registry (mainnet/unichain.toml) and Unichain's contract-addresses docs.
   */
  l1StandardBridge: '0x81014F44b0a345033bB2b3B21C7a1A308B35fEeA',
} as const

/** The one token an out-of-range ETH/USDC position holds, which is what moves. */
export type MovedToken = 'ETH' | 'USDC'

/** Where the price sits against a Unichain ETH/USDC range holding only `token`: ETH is token0, USDC token1. */
export function unichainSide(token: MovedToken): MoveSide {
  return token === 'ETH' ? 'below' : 'above'
}

export interface TickRange {
  tickLower: number
  tickUpper: number
}

const sameAddress = (a: string, b: string): boolean => a.localeCompare(b, 'en', { sensitivity: 'accent' }) === 0

/** Which of a mainnet position's tokens is ETH (WETH on v3, ETH or WETH on v4), when its pair is ETH/USDC. */
export function ethTokenIndex(position: PositionInfo): 0 | 1 | undefined {
  const weth = WRAPPED_NATIVE_CURRENCY[UniverseChainId.Mainnet]
  const isEth = (index: 0 | 1): boolean => {
    const currency = (index === 0 ? position.currency0Amount : position.currency1Amount).currency
    return currency.isNative || (weth !== undefined && sameAddress(currency.address, weth.address))
  }
  const isUsdc = (index: 0 | 1): boolean => {
    const currency = (index === 0 ? position.currency0Amount : position.currency1Amount).currency
    return currency.isToken && sameAddress(currency.address, USDC_MAINNET.address)
  }
  if (isEth(0) && isUsdc(1)) {
    return 0
  }
  if (isUsdc(0) && isEth(1)) {
    return 1
  }
  return undefined
}

/** The one token a mainnet ETH/USDC position holds, out of range: what its remove returns (fees aside). */
export function movedTokenToUnichain(position: PositionInfo): MovedToken | undefined {
  const ethIndex = ethTokenIndex(position)
  if (ethIndex === undefined) {
    return undefined
  }
  const [ethAmount, usdcAmount] =
    ethIndex === 0
      ? [position.currency0Amount, position.currency1Amount]
      : [position.currency1Amount, position.currency0Amount]
  if (ethAmount.greaterThan(0) && usdcAmount.equalTo(0)) {
    // V4 pays out the pool's own currency: only a native-ETH pool gives the ETH the bridge takes.
    return position.version !== ProtocolVersion.V4 || ethAmount.currency.isNative ? 'ETH' : undefined
  }
  return usdcAmount.greaterThan(0) && ethAmount.equalTo(0) ? 'USDC' : undefined
}

/** Which of the position's tokens is the moved one. */
export function movedTokenIndex({ token, ethIndex }: { token: MovedToken; ethIndex: 0 | 1 }): 0 | 1 {
  return token === 'ETH' ? ethIndex : ethIndex === 0 ? 1 : 0
}

/** Where the price sits against the source's range while it holds only the token at `index`. */
export function sourceSide(index: 0 | 1): MoveSide {
  return index === 0 ? 'below' : 'above'
}

/**
 * A mainnet ETH/USDC position (v3, or v4 without a permissioned manager) out of range, holding only ETH (native on v4)
 * or only USDC: that token is what gets bridged. Not when empty.
 */
export function canMoveToUnichain(position: PositionInfo | undefined): boolean {
  return Boolean(
    position &&
    position.chainId === UniverseChainId.Mainnet &&
    (position.version === ProtocolVersion.V3 ||
      (position.version === ProtocolVersion.V4 && !position.isPermissioned)) &&
    position.status === PositionStatus.OUT_OF_RANGE &&
    BigInt(position.liquidity ?? '0') > 0n &&
    movedTokenToUnichain(position),
  )
}

/**
 * An emptied mainnet ETH/USDC position (v3, or v4 without hooks): its move may still be to finish, the bridge and add, as
 * after a remove done here or by hand. What it held comes from its history (see removedSinceLastDeposit).
 */
export function canMoveEmptiedToUnichain(position: PositionInfo | undefined): boolean {
  return Boolean(
    position &&
    position.chainId === UniverseChainId.Mainnet &&
    (position.version === ProtocolVersion.V3 ||
      (position.version === ProtocolVersion.V4 && !position.isPermissioned)) &&
    BigInt(position.liquidity ?? '0') === 0n &&
    ethTokenIndex(position) !== undefined,
  )
}

/**
 * The same prices on Unichain, where ETH is token0. Ticks price token1 in token0, so when the source has ETH as token1
 * (v3's USDC/WETH) they flip: [L, U] → [-U, -L]. Both chains' USDC has 6 decimals, ETH 18, so nothing else shifts.
 */
export function unichainRange({ tickLower, tickUpper, ethIndex }: TickRange & { ethIndex: 0 | 1 }): TickRange {
  return ethIndex === 0 ? { tickLower, tickUpper } : { tickLower: -tickUpper, tickUpper: -tickLower }
}

/** The page that walks through remove → bridge → add for one mainnet position. */
export function toUnichainPath(position: Pick<PositionInfo, 'version' | 'tokenId'>): string {
  const version = position.version === ProtocolVersion.V4 ? 'v4' : 'v3'
  return `/positions/${version}/ethereum/${position.tokenId}/unichain`
}

/** Superbridge's Ethereum → Unichain ETH bridge (the native one), with the amount in ETH. */
export function superbridgeUrl(amountEth: string): string {
  const params = new URLSearchParams({
    fromChainId: String(UniverseChainId.Mainnet),
    toChainId: String(UniverseChainId.Unichain),
    fromTokenAddress: '0x0000000000000000000000000000000000000000',
    toTokenAddress: '0x0000000000000000000000000000000000000000',
    amount: amountEth,
  })
  return `https://superbridge.app/?${params.toString()}`
}
