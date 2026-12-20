import { describe, expect, it } from 'vitest'
import { pickTargetPools, pickTargetPositions } from '~/features/Liquidity/MovePosition/moveTargets'

const pool = (poolId: string, fee: number, liquidity: bigint) => ({ poolId, fee, tickSpacing: fee / 50, liquidity })

describe('pickTargetPools', () => {
  it('offers the two most liquid pools other than the source, most liquid first', () => {
    const pools = [pool('0xA', 500, 900n), pool('0xB', 100, 50n), pool('0xC', 3000, 400n), pool('0xD', 10000, 700n)]
    expect(pickTargetPools({ pools, sourcePoolId: '0xa' }).map((p) => p.poolId)).toEqual(['0xD', '0xC'])
  })

  it('leaves out pools without liquidity', () => {
    const pools = [pool('0xA', 500, 900n), pool('0xB', 100, 0n), pool('0xC', 3000, 400n)]
    expect(pickTargetPools({ pools, sourcePoolId: '0xA' }).map((p) => p.poolId)).toEqual(['0xC'])
  })
})

describe('pickTargetPositions', () => {
  const positions = [
    { tokenId: '9', poolId: '0xC', tickLower: -180, tickUpper: 420 },
    { tokenId: '12', poolId: '0xC', tickLower: -180, tickUpper: 420 },
    { tokenId: '15', poolId: '0xC', tickLower: -180, tickUpper: 480 },
    { tokenId: '20', poolId: '0xD', tickLower: -180, tickUpper: 420 },
  ]

  it('lists the positions in the pool with exactly this range, highest id first', () => {
    expect(
      pickTargetPositions({ positions, poolId: '0xc', tickLower: -180, tickUpper: 420 }).map((p) => p.tokenId),
    ).toEqual(['12', '9'])
  })

  it('is empty when none match: a new position is minted', () => {
    expect(pickTargetPositions({ positions, poolId: '0xC', tickLower: -240, tickUpper: 420 })).toEqual([])
  })
})
