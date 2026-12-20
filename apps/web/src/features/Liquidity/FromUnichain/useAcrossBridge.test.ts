import { fetchAcrossDirect } from '~/features/Liquidity/FromUnichain/useAcrossBridge'

const account = '0x000000000000000000000000000000000000dEaD'

function mockFetch(status: number, body: unknown): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn().mockResolvedValue({ ok: status < 400, status, json: async () => body })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('fetchAcrossDirect', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('asks Across for native ETH from Unichain to mainnet and returns its deposit', async () => {
    const fetchMock = mockFetch(200, {
      swapTx: { to: '0x97CCDBea4632140639aD5eA9b944aa034eb15fD4', data: '0xabcd', value: '31398002806621654587' },
      expectedOutputAmount: '31292486509929455154',
      expectedFillTime: 10,
    })

    const direct = await fetchAcrossDirect({ from: 'unichain', amount: 31398002806621654587n, account })

    const url = new URL(fetchMock.mock.calls[0][0] as string)
    expect(url.searchParams.get('originChainId')).toBe('130')
    expect(url.searchParams.get('destinationChainId')).toBe('1')
    expect(url.searchParams.get('inputToken')).toBe('0x0000000000000000000000000000000000000000')
    expect(url.searchParams.get('amount')).toBe('31398002806621654587')
    expect(url.searchParams.get('depositor')).toBe(account)
    expect(direct).toEqual({
      tx: { to: '0x97CCDBea4632140639aD5eA9b944aa034eb15fD4', data: '0xabcd', value: 31398002806621654587n },
      outputAmount: 31292486509929455154n,
      fillSeconds: 10,
    })
  })

  it("throws Across' message when it has no route", async () => {
    mockFetch(400, { message: 'Amount exceeds max. deposit limit' })

    await expect(fetchAcrossDirect({ from: 'unichain', amount: 10n ** 24n, account })).rejects.toThrow(
      'Amount exceeds max. deposit limit',
    )
  })
})
