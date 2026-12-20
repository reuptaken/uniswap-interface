import { Flex } from '@universe/mycelium'
import { useLocation, useParams } from 'react-router'
import { FromUnichainMove } from '~/features/Liquidity/FromUnichain/FromUnichainMove'

/** A Unichain ETH/USDC position's move to Ethereum, as a page (the position menu opens it as a modal). */
export default function FromUnichainPage(): JSX.Element {
  const { tokenId } = useParams<{ tokenId: string }>()
  const { pathname } = useLocation()
  return (
    <Flex width="100%" maxWidth={640} alignSelf="center" px="$spacing20" py="$spacing24">
      <FromUnichainMove tokenId={tokenId} backTo={pathname.replace(/\/ethereum$/, '')} />
    </Flex>
  )
}
