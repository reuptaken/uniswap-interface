import type { Row } from '@tanstack/react-table'
import { PositionStatus } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { Flex } from '@universe/mycelium'
import type { PositionInfo } from 'uniswap/src/features/positions/types'

/** Outlines in-range positions in green (border only) so they stand out in the list. */
export function renderInRangeRow<T extends { position?: PositionInfo }>(
  row: Row<T>,
  content: JSX.Element,
): JSX.Element {
  if (row.original.position?.status !== PositionStatus.IN_RANGE) {
    return content
  }
  return (
    <Flex position="relative">
      {content}
      {/* An overlay, not a border on the row: the row keeps its fixed height, and clicks pass through. */}
      <Flex
        position="absolute"
        inset={0}
        pointerEvents="none"
        borderWidth="$spacing1"
        borderColor="$statusSuccess"
        borderRadius="$rounded12"
      />
    </Flex>
  )
}
