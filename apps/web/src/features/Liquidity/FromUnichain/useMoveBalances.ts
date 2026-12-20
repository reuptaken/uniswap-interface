import { type Hex, UniverseChainId } from '@universe/chains'
import { USDC_UNICHAIN } from 'uniswap/src/constants/tokens'
import { useBalance, useReadContract } from 'wagmi'
import { erc20Abi } from '~/chains'
import { MAINNET_TARGET, type MovedToken } from '~/features/Liquidity/FromUnichain/fromUnichain'
import { chainAddresses } from '~/features/Liquidity/MovePosition/useMovePlan'

const BALANCE_REFRESH_MS = 10_000

export interface MoveBalances {
  /** The wallet's moved token (ETH or USDC) on Unichain and on mainnet, in its smallest unit. */
  unichain: bigint | undefined
  mainnet: bigint | undefined
  /** ETH moves only: the wallet's WETH on mainnet, which the add prefers. */
  mainnetWeth: bigint | undefined
  /** What mainnet's position manager may pull from the wallet: USDC for a USDC move, WETH for an ETH move. */
  mainnetAllowance: bigint | undefined
  refetch: () => Promise<unknown>
}

/** The moved token's balances on both chains (polled every 10 s; `refetch` for at once), WETH and the allowance. */
export function useMoveBalances({
  account,
  token,
}: {
  account: Hex | undefined
  token: MovedToken | undefined
}): MoveBalances {
  const query = { enabled: Boolean(account && token), refetchInterval: BALANCE_REFRESH_MS }
  const isUsdc = token === 'USDC'
  const npm = chainAddresses(UniverseChainId.Mainnet)?.nonfungiblePositionManagerAddress as Hex | undefined
  const ethQuery = { ...query, enabled: query.enabled && !isUsdc }
  const usdcQuery = { ...query, enabled: query.enabled && isUsdc }
  const ownBalance = {
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: account ? ([account] as const) : undefined,
  } as const
  const mainnetErc20 = isUsdc ? MAINNET_TARGET.usdc : MAINNET_TARGET.weth

  const unichainEth = useBalance({ address: account, chainId: UniverseChainId.Unichain, query: ethQuery })
  const mainnetEth = useBalance({ address: account, chainId: UniverseChainId.Mainnet, query: ethQuery })
  const unichainUsdc = useReadContract({
    ...ownBalance,
    address: USDC_UNICHAIN.address as Hex,
    chainId: UniverseChainId.Unichain,
    query: usdcQuery,
  })
  // USDC for a USDC move, WETH for an ETH move.
  const mainnetToken = useReadContract({
    ...ownBalance,
    address: mainnetErc20,
    chainId: UniverseChainId.Mainnet,
    query,
  })
  const allowance = useReadContract({
    address: mainnetErc20,
    abi: erc20Abi,
    functionName: 'allowance',
    args: account && npm ? [account, npm] : undefined,
    chainId: UniverseChainId.Mainnet,
    query: { ...query, enabled: query.enabled && Boolean(npm) },
  })

  return {
    unichain: isUsdc ? unichainUsdc.data : unichainEth.data?.value,
    mainnet: isUsdc ? mainnetToken.data : mainnetEth.data?.value,
    mainnetWeth: isUsdc ? undefined : mainnetToken.data,
    mainnetAllowance: allowance.data,
    refetch: () =>
      Promise.all(
        isUsdc
          ? [unichainUsdc.refetch(), mainnetToken.refetch(), allowance.refetch()]
          : [unichainEth.refetch(), mainnetEth.refetch(), mainnetToken.refetch(), allowance.refetch()],
      ),
  }
}
