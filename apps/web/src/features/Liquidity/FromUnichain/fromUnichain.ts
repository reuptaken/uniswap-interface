import { PositionStatus, ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { type Hex, UniverseChainId } from '@universe/chains'
import { USDC_MAINNET } from 'uniswap/src/constants/tokens'
import type { PositionInfo } from 'uniswap/src/features/positions/types'
import type { MoveSide } from '~/features/Liquidity/MovePosition/buildMoveTransaction'
import {
  type MovedToken,
  type TickRange,
  UNICHAIN_TARGET,
  unichainSide,
} from '~/features/Liquidity/ToUnichain/toUnichain'

/** Where Unichain ETH/USDC liquidity goes back to: mainnet's v3 USDC/WETH 0.3% pool. USDC is its token0, WETH token1. */
export const MAINNET_TARGET = {
  chainId: UniverseChainId.Mainnet,
  pool: '0x8ad599c3A0ff1De082011EFDDc58f1908eb6e6D8' as Hex,
  fee: 3000,
  tickSpacing: 60,
  usdc: USDC_MAINNET.address as Hex,
  weth: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2' as Hex,
} as const

export type { MovedToken }
export { unichainSide }
/** What the mainnet add pays with: a moved ETH amount can go in as ETH or as WETH already in the wallet. */
export type AddToken = MovedToken | 'WETH'

/**
 * Which token a Unichain ETH/USDC position holds alone: ETH (token0) while the price is below its range, USDC (token1)
 * above it. Undefined when it holds both or neither.
 */
export function movedToken(position: PositionInfo): MovedToken | undefined {
  const [eth, usdc] = [position.currency0Amount, position.currency1Amount]
  if (eth.greaterThan(0) && usdc.equalTo(0)) {
    return 'ETH'
  }
  if (usdc.greaterThan(0) && eth.equalTo(0)) {
    return 'USDC'
  }
  return undefined
}

/** A Unichain v4 ETH/USDC 0.05% position out of range on either side, holding liquidity. */
export function canMoveFromUnichain(position: PositionInfo | undefined): boolean {
  return Boolean(
    position &&
    position.chainId === UniverseChainId.Unichain &&
    position.version === ProtocolVersion.V4 &&
    !position.isPermissioned &&
    position.poolId.localeCompare(UNICHAIN_TARGET.poolId, 'en', { sensitivity: 'accent' }) === 0 &&
    position.status === PositionStatus.OUT_OF_RANGE &&
    BigInt(position.liquidity ?? '0') > 0n &&
    movedToken(position) !== undefined,
  )
}

/**
 * An emptied Unichain v4 ETH/USDC 0.05% position: its move may still be to finish, the bridge and add, as after a remove
 * done here or by hand. What it held comes from its history (see removedSinceLastDeposit).
 */
export function canMoveEmptiedFromUnichain(position: PositionInfo | undefined): boolean {
  return Boolean(
    position &&
    position.chainId === UniverseChainId.Unichain &&
    position.version === ProtocolVersion.V4 &&
    !position.isPermissioned &&
    position.poolId.localeCompare(UNICHAIN_TARGET.poolId, 'en', { sensitivity: 'accent' }) === 0 &&
    BigInt(position.liquidity ?? '0') === 0n,
  )
}

/** The side of its range mainnet's USDC/WETH price is on for the moved token (ETH is token1 there; see unichainSide). */
export function mainnetSide(token: AddToken): MoveSide {
  return token === 'USDC' ? 'below' : 'above'
}

/** The same prices on mainnet: ETH is token0 on Unichain and token1 there, so the ticks flip, [L, U] → [-U, -L]. */
export function mainnetRange({ tickLower, tickUpper }: TickRange): TickRange {
  return { tickLower: -tickUpper, tickUpper: -tickLower }
}

/** The page that walks through remove → bridge → add for one Unichain position. */
export function fromUnichainPath(tokenId: string): string {
  return `/positions/v4/unichain/${tokenId}/ethereum`
}
