import { ProtocolVersion } from '@uniswap/client-data-api/dist/data/v1/poolTypes_pb'
import { UniverseChainId } from '@universe/chains'
import { Text } from '@universe/mycelium'
import { SegmentedControl } from '@universe/mycelium/segmented-control-compat'

type QuickFilter = 'all' | 'mainnet-v3' | 'base-v3' | 'unichain-v4'

// The chain/version pairs this list is mostly used for, one click away.
const QUICK_FILTERS: Record<Exclude<QuickFilter, 'all'>, { chain: UniverseChainId; version: ProtocolVersion }> = {
  'mainnet-v3': { chain: UniverseChainId.Mainnet, version: ProtocolVersion.V3 },
  'base-v3': { chain: UniverseChainId.Base, version: ProtocolVersion.V3 },
  'unichain-v4': { chain: UniverseChainId.Unichain, version: ProtocolVersion.V4 },
}

const OPTIONS: { value: QuickFilter; display: JSX.Element }[] = [
  { value: 'all', display: <Text variant="buttonLabel3">All</Text> },
  { value: 'mainnet-v3', display: <Text variant="buttonLabel3">Mainnet v3</Text> },
  { value: 'base-v3', display: <Text variant="buttonLabel3">Base v3</Text> },
  { value: 'unichain-v4', display: <Text variant="buttonLabel3">Unichain v4</Text> },
]

/** Which quick filter the current chain and versions amount to; anything else reads as "all". */
export function activeQuickFilter(chain: UniverseChainId | null, versions: ProtocolVersion[]): QuickFilter {
  const match = (Object.keys(QUICK_FILTERS) as Exclude<QuickFilter, 'all'>[]).find(
    (key) => QUICK_FILTERS[key].chain === chain && versions.length === 1 && versions[0] === QUICK_FILTERS[key].version,
  )
  return match ?? 'all'
}

/** "All / Mainnet v3 / Base v3 / Unichain v4" above the positions list: sets the list's chain and version filters together. */
export function PositionsQuickFilters({
  chainFilter,
  versionFilter,
  setChainAndVersions,
}: {
  chainFilter: UniverseChainId | null
  versionFilter: ProtocolVersion[]
  setChainAndVersions: (chain: UniverseChainId | null, versions: ProtocolVersion[] | null) => void
}): JSX.Element {
  return (
    <SegmentedControl
      options={OPTIONS}
      selectedOption={activeQuickFilter(chainFilter, versionFilter)}
      onSelectOption={(option: QuickFilter) => {
        if (option === 'all') {
          setChainAndVersions(null, null)
          return
        }
        const { chain, version } = QUICK_FILTERS[option]
        setChainAndVersions(chain, [version])
      }}
    />
  )
}
