import { Flex, Text } from '@universe/mycelium'
import { CheckboxCompat as Checkbox } from '@universe/mycelium/checkbox-compat'
import { useLocalizationContext } from 'uniswap/src/features/language/LocalizationContext'
import { NumberType } from 'utilities/src/format/types'
import { create, type StoreApi, type UseBoundStore } from 'zustand'
import { persist } from 'zustand/middleware'

interface IncludeCollectedFeesState {
  /** The Fees pane's total counts fees already collected, not only those still accrued. */
  includeCollected: boolean
  setIncludeCollected: (includeCollected: boolean) => void
}

export const useIncludeCollectedFeesStore: UseBoundStore<StoreApi<IncludeCollectedFeesState>> =
  create<IncludeCollectedFeesState>()(
    persist(
      (set) => ({
        includeCollected: true,
        setIncludeCollected: (includeCollected: boolean): void => set({ includeCollected }),
      }),
      { name: 'uniswap_position_include_collected_fees' },
    ),
  )

/** "[x] include $1,016.14 collected" under the Fees total; shown only once the position has collected fees. */
export function IncludeCollectedFeesToggle({ collectedFeesUsd }: { collectedFeesUsd?: number }): JSX.Element | null {
  const { convertFiatAmountFormatted } = useLocalizationContext()
  const includeCollected = useIncludeCollectedFeesStore((state) => state.includeCollected)
  const setIncludeCollected = useIncludeCollectedFeesStore((state) => state.setIncludeCollected)

  if (!collectedFeesUsd) {
    return null
  }
  return (
    <Flex row alignItems="center" gap="$spacing6">
      <Checkbox size="$icon.16" checked={includeCollected} onPress={() => setIncludeCollected(!includeCollected)} />
      {/* The label toggles too; only one element handles each click, so it never flips twice. */}
      <Text
        variant="body3"
        color="$neutral2"
        userSelect="none"
        cursor="pointer"
        onPress={() => setIncludeCollected(!includeCollected)}
      >
        include {convertFiatAmountFormatted(collectedFeesUsd, NumberType.FiatRewards)} collected
      </Text>
    </Flex>
  )
}
