import { useMemo } from 'react'
import { ArrowRight } from 'ui/src/components/icons/ArrowRight'
import type { MenuOptionItem } from 'uniswap/src/components/menus/ContextMenu'
import type { PositionInfo } from 'uniswap/src/features/positions/types'
import { ModalName } from 'uniswap/src/features/telemetry/constants'
import { canMoveEmptiedFromUnichain, canMoveFromUnichain } from '~/features/Liquidity/FromUnichain/fromUnichain'
import { setOpenModal } from '~/state/application/reducer'
import { useAppDispatch } from '~/state/hooks'

/**
 * "To Ethereum" for a Unichain ETH/USDC 0.05% position out of range on either side, or an emptied one whose bridge and
 * add may still be to do (removed here or by hand), opening the move's modal.
 */
export function useFromUnichainOption(position: PositionInfo | undefined): MenuOptionItem | undefined {
  const dispatch = useAppDispatch()
  return useMemo(() => {
    if (!position?.tokenId || !(canMoveFromUnichain(position) || canMoveEmptiedFromUnichain(position))) {
      return undefined
    }
    return {
      label: 'To Ethereum',
      Icon: ArrowRight,
      onPress: () => dispatch(setOpenModal({ name: ModalName.MoveCrossChain, initialState: position })),
    }
  }, [position, dispatch])
}
