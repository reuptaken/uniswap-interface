import { ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { UniverseChainId } from '@universe/chains'
import { describe, expect, it } from 'vitest'
import { activeQuickFilter } from '~/features/Liquidity/PositionsQuickFilters'

describe('activeQuickFilter', () => {
  it('recognizes Mainnet v3, Base v3 and Unichain v4', () => {
    expect(activeQuickFilter(UniverseChainId.Mainnet, [ProtocolVersion.V3])).toBe('mainnet-v3')
    expect(activeQuickFilter(UniverseChainId.Base, [ProtocolVersion.V3])).toBe('base-v3')
    expect(activeQuickFilter(UniverseChainId.Unichain, [ProtocolVersion.V4])).toBe('unichain-v4')
  })

  it('reads anything else as all', () => {
    expect(activeQuickFilter(null, [ProtocolVersion.V3, ProtocolVersion.V4])).toBe('all')
    expect(activeQuickFilter(UniverseChainId.Base, [ProtocolVersion.V3, ProtocolVersion.V4])).toBe('all')
    expect(activeQuickFilter(UniverseChainId.Unichain, [ProtocolVersion.V3])).toBe('all')
  })
})
