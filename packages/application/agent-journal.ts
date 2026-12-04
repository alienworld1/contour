import { DatabaseSync } from 'node:sqlite'
import { closeSync, openSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { z } from 'zod'
import { agentActivity, agentEnvelope, agentStep } from '../contracts/agent.ts'
import { committeeRun } from '../contracts/committee.ts'
import { snapshot } from '../contracts/compile.ts'
import { agentTransaction } from '../protocol/hedera-agent.ts'

const attemptSchema = agentActivity
  .omit({ canRecover: true, canRetryAudit: true, busy: true, steps: true })
  .extend({
    envelope: agentEnvelope,
    basis: snapshot,
    run: committeeRun,
    operations: z.array(
      z.object({ step: agentStep, intent: agentTransaction }),
    ),
    next: z.int().nonnegative(),
  })
export type Attempt = z.infer<typeof attemptSchema>

export function openAgentJournal(path: string) {
  const file = resolve(path)
  if (!file.endsWith('.sqlite'))
    throw Error('Use a .sqlite path for the private operator journal.')
  function privateFile(name: string) {
    closeSync(openSync(name, 'a', 0o600))
    if (statSync(name).mode & 0o077)
      throw Error(
        'The operator journal and lock require private file permissions.',
      )
    return new DatabaseSync(name)
  }
  if (statSync(dirname(file)).mode & 0o077)
    throw Error(
      'Place the operator journal in a private directory (mode 0700).',
    )
  const lock = privateFile(file + '.lock')
  let db: DatabaseSync | undefined
  try {
    // Held for the operator server's lifetime. SQLite releases it on process exit.
    lock.exec('BEGIN EXCLUSIVE;')
    db = privateFile(file)
    db.exec(`
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS attempts (
        id TEXT PRIMARY KEY, account TEXT NOT NULL, updated INTEGER NOT NULL,
        payload TEXT NOT NULL
      ) STRICT;
    `)
  } catch (error) {
    db?.close()
    lock.close()
    throw error
  }
  const journal = db
  const save = journal.prepare(`
    INSERT INTO attempts (id, account, updated, payload) VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, updated=excluded.updated
    WHERE attempts.account=excluded.account
  `)
  const get = journal.prepare(
    'SELECT payload FROM attempts WHERE account = ? AND id = ?',
  )
  const all = journal.prepare(
    'SELECT payload FROM attempts WHERE account = ? ORDER BY updated DESC',
  )
  const payload = z.object({ payload: z.string() })
  const parse = (row: unknown) =>
    attemptSchema.parse(JSON.parse(payload.parse(row).payload))
  return {
    save(attempt: Attempt) {
      const result = save.run(
        attempt.id,
        attempt.envelope.recipient.toLowerCase(),
        Date.now(),
        JSON.stringify(attempt),
      )
      if (result.changes !== 1)
        throw Error('The run belongs to another operator.')
    },
    get(account: string, id: string) {
      const row = get.get(account.toLowerCase(), id)
      return row && parse(row)
    },
    list(account: string) {
      return all.all(account.toLowerCase()).map(parse)
    },
    close() {
      journal.close()
      lock.close()
    },
  }
}
