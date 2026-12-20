import { UniverseChainId } from '@universe/chains'
import { Modal } from 'uniswap/src/components/modals/Modal'
import { ModalName } from 'uniswap/src/features/telemetry/constants'
import { FromUnichainMove } from '~/features/Liquidity/FromUnichain/FromUnichainMove'
import { ToUnichainMove } from '~/features/Liquidity/ToUnichain/ToUnichainMove'
import { useDocumentScrollLock } from '~/hooks/useDocumentScrollLock'
import { useModalInitialState } from '~/hooks/useModalInitialState'
import { useModalState } from '~/hooks/useModalState'

// Wide enough for the source → target row on one line.
const MAX_WIDTH = 640

/**
 * A position's move between Ethereum and Unichain: to Unichain for a mainnet position, to Ethereum for a Unichain one.
 * A move's progress is kept in its store, so closing the modal midway loses nothing.
 */
export function MoveCrossChainModal(): JSX.Element {
  const position = useModalInitialState(ModalName.MoveCrossChain)
  const { isOpen, closeModal } = useModalState(ModalName.MoveCrossChain)
  useDocumentScrollLock(isOpen)
  return (
    <Modal
      name={ModalName.MoveCrossChain}
      onClose={closeModal}
      isDismissible
      disableRemoveScroll
      maxWidth={MAX_WIDTH}
      padding="$padding16"
    >
      {position &&
        (position.chainId === UniverseChainId.Unichain ? (
          <FromUnichainMove tokenId={position.tokenId} onClose={closeModal} />
        ) : (
          <ToUnichainMove version={position.version} tokenId={position.tokenId} onClose={closeModal} />
        ))}
    </Modal>
  )
}
