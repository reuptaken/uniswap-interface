import { create, type StoreApi, type UseBoundStore } from 'zustand'
import { persist } from 'zustand/middleware'
import type { MovedToken } from '~/features/Liquidity/ToUnichain/toUnichain'

/** What a move to Unichain carries, saved before the remove empties the source position. */
export interface UnichainMoveRecord {
  /**
   * What the remove returns without fees, in the token's smallest unit: wei for ETH, 6 decimals for USDC (a decimal
   * string: JSON has no bigint). Named for ETH, the first token moved.
   */
  amountWei: string
  /** The moved token; records from before USDC moves have none: ETH. */
  token?: MovedToken
  /** The source's range: its liquidity is gone after the remove, but these stay. */
  tickLower: number
  tickUpper: number
  ethIndex: 0 | 1
  savedAt: number
  /** The bridge deposit was sent from this page (confirmed on mainnet; it reaches Unichain later). */
  bridged?: boolean
}

interface ToUnichainState {
  /** Keyed by `${version}:${tokenId}` of the mainnet source position. */
  moves: Record<string, UnichainMoveRecord>
  saveMove: (key: string, record: UnichainMoveRecord) => void
  markBridged: (key: string) => void
}

export const useToUnichainStore: UseBoundStore<StoreApi<ToUnichainState>> = create<ToUnichainState>()(
  persist(
    (set) => ({
      moves: {},
      saveMove: (key: string, record: UnichainMoveRecord): void =>
        set((state) => ({ moves: { ...state.moves, [key]: record } })),
      markBridged: (key: string): void =>
        set((state) =>
          key in state.moves ? { moves: { ...state.moves, [key]: { ...state.moves[key], bridged: true } } } : state,
        ),
    }),
    { name: 'uniswap_to_unichain_moves' },
  ),
)

export function unichainMoveKey({ version, tokenId }: { version: number; tokenId: string }): string {
  return `${version}:${tokenId}`
}
