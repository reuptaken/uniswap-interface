import { useMemo } from 'react'
import { ArrowRight } from 'ui/src/components/icons/ArrowRight'
import type { MenuOptionItem } from 'uniswap/src/components/menus/ContextMenu'
import type { PositionInfo } from 'uniswap/src/features/positions/types'
import { ModalName } from 'uniswap/src/features/telemetry/constants'
import { canMoveEmptiedToUnichain, canMoveToUnichain } from '~/features/Liquidity/ToUnichain/toUnichain'
import { setOpenModal } from '~/state/application/reducer'
import { useAppDispatch } from '~/state/hooks'

/**
 * "To Unichain" for a mainnet ETH/USDC position out of range (one token held), or an emptied one whose bridge and add
 * may still be to do (removed here or by hand), opening the move's modal.
 */
export function useToUnichainOption(position: PositionInfo | undefined): MenuOptionItem | undefined {
  const dispatch = useAppDispatch()
  return useMemo(() => {
    if (!position?.tokenId || !(canMoveToUnichain(position) || canMoveEmptiedToUnichain(position))) {
      return undefined
    }
    return {
      label: 'To Unichain',
      Icon: ArrowRight,
      onPress: () => dispatch(setOpenModal({ name: ModalName.MoveCrossChain, initialState: position })),
    }
  }, [position, dispatch])
}
