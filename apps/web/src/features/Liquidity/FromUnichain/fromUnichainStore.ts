import { create, type StoreApi, type UseBoundStore } from 'zustand'
import { persist } from 'zustand/middleware'
import type { MovedToken } from '~/features/Liquidity/FromUnichain/fromUnichain'

/** What a move from Unichain carries, saved before the remove empties the source position. */
export interface MainnetMoveRecord {
  token: MovedToken
  /** What the remove returns without fees, in the token's smallest unit (a decimal string: JSON has no bigint). */
  amount: string
  /** The source's range on Unichain: its liquidity is gone after the remove, but these stay. */
  tickLower: number
  tickUpper: number
  savedAt: number
  /** The bridge transaction was sent from this page (confirmed on Unichain; Across fills it on mainnet seconds later). */
  bridged?: boolean
}

interface FromUnichainState {
  /** Keyed by the Unichain source position's token id. */
  moves: Record<string, MainnetMoveRecord>
  saveMove: (key: string, record: MainnetMoveRecord) => void
  markBridged: (key: string) => void
}

export const useFromUnichainStore: UseBoundStore<StoreApi<FromUnichainState>> = create<FromUnichainState>()(
  persist(
    (set) => ({
      moves: {},
      saveMove: (key: string, record: MainnetMoveRecord): void =>
        set((state) => ({ moves: { ...state.moves, [key]: record } })),
      markBridged: (key: string): void =>
        set((state) =>
          key in state.moves ? { moves: { ...state.moves, [key]: { ...state.moves[key], bridged: true } } } : state,
        ),
    }),
    { name: 'uniswap_from_unichain_moves' },
  ),
)
