/** Shared by the fork tests (scripts/*.fork.test.ts): local anvil forks of live chains, and a pass/fail log. */
import { spawn, type ChildProcess } from 'node:child_process'
import {
  createTestClient,
  encodeFunctionData,
  type Hex,
  http,
  parseEther,
  publicActions,
  walletActions,
} from 'viem'

/** Prints each check (the unit-test setup fails tests that use console.log) and counts the failures. */
export function createChecker(): {
  log: (line: string) => void
  check: (label: string, ok: boolean, detail?: string) => void
  failures: () => number
} {
  let failures = 0
  const log = (line: string): void => {
    process.stdout.write(`${line}\n`)
  }
  const check = (label: string, ok: boolean, detail = ''): void => {
    log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`)
    if (!ok) {
      failures++
    }
  }
  return { log, check, failures: () => failures }
}

export async function startAnvil(forkUrl: string, port: number): Promise<ChildProcess> {
  const child = spawn('anvil', ['--fork-url', forkUrl, '--port', String(port), '--silent'], { stdio: 'ignore' })
  const url = `http://127.0.0.1:${port}`
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      })
      if (response.ok) {
        return child
      }
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  child.kill()
  throw new Error(`anvil on port ${port} did not start`)
}

/** A test client on the fork, acting as `owner` (impersonated), funded for gas and test positions. */
export async function forkClients(port: number, owner: Hex) {
  const transport = http(`http://127.0.0.1:${port}`)
  const test = createTestClient({ mode: 'anvil', transport, account: owner }).extend(publicActions).extend(walletActions)
  await test.impersonateAccount({ address: owner })
  await test.setBalance({ address: owner, value: parseEther('100') })
  const send = async (tx: { to: Hex; data: Hex; value?: bigint }) => {
    const hash = await test.sendTransaction({ ...tx, chain: null })
    const receipt = await test.waitForTransactionReceipt({ hash })
    return { receipt, gasCost: receipt.gasUsed * receipt.effectiveGasPrice }
  }
  return { test, send }
}

export type ForkClient = Awaited<ReturnType<typeof forkClients>>['test']

/** viem's encodeFunctionData, typed loosely: the tests' ABIs are parsed at runtime from strings. */
export function encode(abi: readonly unknown[], functionName: string, args: unknown[]): Hex {
  return (encodeFunctionData as unknown as (p: { abi: readonly unknown[]; functionName: string; args: unknown[] }) => Hex)({
    abi,
    functionName,
    args,
  })
}
