import { permit2Address } from '@uniswap/permit2-sdk'
import { type Hex, UniverseChainId } from '@universe/chains'
import { USDC_MAINNET, USDC_UNICHAIN } from 'uniswap/src/constants/tokens'
import { useBalance, useReadContract } from 'wagmi'
import { erc20Abi } from '~/chains'
import { chainAddresses } from '~/features/Liquidity/MovePosition/useMovePlan'
import type { MovedToken } from '~/features/Liquidity/ToUnichain/toUnichain'

const BALANCE_REFRESH_MS = 10_000

export const UNICHAIN_PERMIT2 = permit2Address(UniverseChainId.Unichain) as Hex

const PERMIT2_ALLOWANCE_ABI = [
  {
    type: 'function',
    name: 'allowance',
    stateMutability: 'view',
    inputs: [
      { name: 'owner', type: 'address' },
      { name: 'token', type: 'address' },
      { name: 'spender', type: 'address' },
    ],
    outputs: [
      { name: 'amount', type: 'uint160' },
      { name: 'expiration', type: 'uint48' },
      { name: 'nonce', type: 'uint48' },
    ],
  },
] as const

export interface UnichainFunds {
  /** The wallet's ETH on Unichain: its gas, and what an ETH add puts in. */
  unichainEth: bigint | undefined
  /** USDC moves: the wallet's USDC on Unichain (what the add puts in) and on mainnet (what the bridge takes). */
  unichainUsdc: bigint | undefined
  mainnetUsdc: bigint | undefined
  /** USDC moves: what Permit2 may pull of the wallet's Unichain USDC. */
  permit2TokenAllowance: bigint | undefined
  /** USDC moves: what the v4 position manager may pull through Permit2, and until when (unix seconds). */
  permit2Allowance: { amount: bigint; expiration: number } | undefined
  refetch: () => Promise<unknown>
}

/** What the move's bridge and add need to know of the wallet, polled every 10 s (`refetch` for at once). */
export function useUnichainFunds({
  account,
  token,
}: {
  account: Hex | undefined
  token: MovedToken | undefined
}): UnichainFunds {
  const query = { enabled: Boolean(account), refetchInterval: BALANCE_REFRESH_MS }
  const usdcQuery = { ...query, enabled: query.enabled && token === 'USDC' }
  const ownBalance = {
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: account ? ([account] as const) : undefined,
  } as const
  const positionManager = chainAddresses(UniverseChainId.Unichain)?.v4PositionManagerAddress as Hex | undefined

  const unichainEth = useBalance({ address: account, chainId: UniverseChainId.Unichain, query })
  const unichainUsdc = useReadContract({
    ...ownBalance,
    address: USDC_UNICHAIN.address as Hex,
    chainId: UniverseChainId.Unichain,
    query: usdcQuery,
  })
  const mainnetUsdc = useReadContract({
    ...ownBalance,
    address: USDC_MAINNET.address as Hex,
    chainId: UniverseChainId.Mainnet,
    query: usdcQuery,
  })
  const tokenAllowance = useReadContract({
    abi: erc20Abi,
    address: USDC_UNICHAIN.address as Hex,
    functionName: 'allowance',
    args: account ? [account, UNICHAIN_PERMIT2] : undefined,
    chainId: UniverseChainId.Unichain,
    query: usdcQuery,
  })
  const permit2 = useReadContract({
    abi: PERMIT2_ALLOWANCE_ABI,
    address: UNICHAIN_PERMIT2,
    functionName: 'allowance',
    args: account && positionManager ? [account, USDC_UNICHAIN.address as Hex, positionManager] : undefined,
    chainId: UniverseChainId.Unichain,
    query: { ...usdcQuery, enabled: usdcQuery.enabled && Boolean(positionManager) },
  })
  const [permit2Amount, permit2Expiration] = permit2.data ?? []

  return {
    unichainEth: unichainEth.data?.value,
    unichainUsdc: unichainUsdc.data,
    mainnetUsdc: mainnetUsdc.data,
    permit2TokenAllowance: tokenAllowance.data,
    permit2Allowance:
      permit2Amount !== undefined && permit2Expiration !== undefined
        ? { amount: permit2Amount, expiration: permit2Expiration }
        : undefined,
    refetch: () =>
      Promise.all([
        unichainEth.refetch(),
        ...(token === 'USDC'
          ? [unichainUsdc.refetch(), mainnetUsdc.refetch(), tokenAllowance.refetch(), permit2.refetch()]
          : []),
      ]),
  }
}
