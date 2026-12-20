import { PositionStatus, ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import type { PositionInfo } from 'uniswap/src/features/positions/types'

/** Where a move can happen: v3 or non-permissioned v4, out of range (one token), and not empty. */
export function canMovePosition(position: PositionInfo | undefined): boolean {
  return (
    (position?.version === ProtocolVersion.V3 ||
      (position?.version === ProtocolVersion.V4 && !position.isPermissioned)) &&
    position.status === PositionStatus.OUT_OF_RANGE &&
    BigInt(position.liquidity ?? '0') > 0n
  )
}
