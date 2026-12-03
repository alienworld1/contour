import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import {
  Hbar,
  TopicCreateTransaction,
  TopicId,
  TopicMessageSubmitTransaction,
} from '@hiero-ledger/sdk'
import { z } from 'zod'
import { accountId, hederaSigner, mirrorGet } from './hedera-account.ts'

async function run() {
  assert.ok(
    process.argv.includes('--execute'),
    'Use --execute to submit a Hedera Testnet smoke record.',
  )
  const { native, publicKey } = await hederaSigner()
  try {
    let topicId: TopicId
    if (process.env.HCS_TOPIC_ID) {
      topicId = TopicId.fromString(accountId.parse(process.env.HCS_TOPIC_ID))
    } else {
      const creation = await new TopicCreateTransaction()
        .setTopicMemo('Contour Testnet smoke')
        .setAdminKey(publicKey)
        .setSubmitKey(publicKey)
        .setMaxTransactionFee(new Hbar(2))
        .execute(native)
      console.log('HCS create submitted', creation.transactionId.toString())
      const receipt = await creation.getReceipt(native)
      assert.ok(receipt.topicId, 'HCS topic creation returned no topic.')
      topicId = receipt.topicId
    }
    console.log('HCS topic', topicId.toString())
    const message = JSON.stringify({
      version: 1,
      project: 'Contour',
      kind: 'testnet_smoke',
    })
    const submission = await new TopicMessageSubmitTransaction()
      .setTopicId(topicId)
      .setMessage(message)
      .setMaxTransactionFee(new Hbar(0.5))
      .execute(native)
    console.log('HCS message submitted', submission.transactionId.toString())
    const receipt = await submission.getReceipt(native)
    assert.ok(receipt.topicSequenceNumber)
    const sequence = receipt.topicSequenceNumber.toString()
    console.log('HCS sequence', sequence)
    for (let attempt = 0; attempt < 15; attempt++) {
      const record = await mirrorGet(
        `/topics/${topicId}/messages/${sequence}`,
        z.object({
          topic_id: accountId,
          sequence_number: z.int().positive(),
          consensus_timestamp: z.string(),
          message: z.string(),
        }),
      ).catch((error: unknown) => {
        if (error instanceof Error && error.message.endsWith('status 404'))
          return undefined
        throw error
      })
      if (record) {
        assert.equal(record.topic_id, topicId.toString())
        assert.equal(String(record.sequence_number), sequence)
        assert.equal(Buffer.from(record.message, 'base64').toString(), message)
        console.log('HCS message verified', record.consensus_timestamp)
        return
      }
      await delay(2500)
    }
    throw new Error('Mirror Node has not indexed the confirmed HCS message.')
  } finally {
    native.close()
  }
}

try {
  await run()
} catch (error) {
  console.error(
    error instanceof Error ? error.message.split('\n')[0] : 'HCS smoke failed.',
  )
  process.exitCode = 1
}
