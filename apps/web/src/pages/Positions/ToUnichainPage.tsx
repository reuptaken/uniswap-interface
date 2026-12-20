import { ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { Flex } from '@universe/mycelium'
import { useLocation, useParams } from 'react-router'
import { parseUnits } from '~/chains'
import { ToUnichainMove } from '~/features/Liquidity/ToUnichain/ToUnichainMove'

/** `?simulate=0.01`: a test run with that much ETH (see useToUnichainPlan); unset or unreadable, a real one. */
function parseSimulatedAmount(search: string): bigint | undefined {
  const value = new URLSearchParams(search).get('simulate')
  if (!value) {
    return undefined
  }
  try {
    const amount = parseUnits(value, 18)
    return amount > 0n ? amount : undefined
  } catch {
    return undefined
  }
}

/** A mainnet ETH/USDC position's move to Unichain, as a page (the position menu opens it as a modal). */
export default function ToUnichainPage(): JSX.Element {
  const { tokenId } = useParams<{ tokenId: string }>()
  const { pathname, search } = useLocation()
  return (
    <Flex width="100%" maxWidth={640} alignSelf="center" px="$spacing20" py="$spacing24">
      <ToUnichainMove
        version={pathname.includes('/v4/') ? ProtocolVersion.V4 : ProtocolVersion.V3}
        tokenId={tokenId}
        simulatedAmountWei={parseSimulatedAmount(search)}
        backTo={pathname.replace(/\/unichain$/, '')}
      />
    </Flex>
  )
}
