import assert from 'node:assert/strict'
import { AccountId, Client, PrivateKey } from '@hiero-ledger/sdk'
import { privateKeyToAccount } from 'viem/accounts'
import { z } from 'zod'

export const hederaMirror = 'https://testnet.mirrornode.hedera.com/api/v1'
export const accountId = z.string().regex(/^0\.0\.[1-9]\d*$/)

export async function mirrorGet<T>(path: string, schema: z.ZodType<T>) {
  const response = await fetch(hederaMirror + path, {
    signal: AbortSignal.timeout(8_000),
  })
  assert.ok(response.ok, 'Hedera Testnet Mirror Node status ' + response.status)
  return schema.parse(await response.json())
}

export async function hederaSigner() {
  const raw = process.env.HEDERA_EVM_PRIVATE_KEY?.trim().replace(/^0x/i, '')
  assert.ok(raw && /^[\da-f]{64}$/i.test(raw), 'Set HEDERA_EVM_PRIVATE_KEY.')
  const account = privateKeyToAccount(`0x${raw}`)
  const mapping = await mirrorGet(
    '/accounts/' + account.address,
    z.object({
      account: accountId,
      evm_address: z.string(),
      deleted: z.boolean(),
    }),
  )
  assert.ok(!mapping.deleted)
  assert.equal(mapping.evm_address.toLowerCase(), account.address.toLowerCase())
  const id = AccountId.fromString(mapping.account)
  const key = PrivateKey.fromStringECDSA(raw)
  const native = Client.forTestnet().setOperator(id, key)
  native.setRequestTimeout(20_000)
  return { account, native, id, publicKey: key.publicKey }
}
