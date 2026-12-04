import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import {
  absoluteUnits,
  bindBlueprint,
  createBlueprint,
  emptyPreferences,
  maxBlueprintBytes,
  parseBlueprint,
  relativeUnits,
} from '../packages/contracts/blueprint.ts'
import { compileResult, example } from '../packages/contracts/compile.ts'
import type { Study } from '../packages/contracts/compile.ts'

const study: Study = {
  reserve: '4500',
  ceiling: 2,
  checkpoints: [
    { id: 'left', price: 75, target: '16800', pinned: false, tolerance: '0' },
    {
      id: 'right',
      price: 125,
      target: '20400',
      pinned: true,
      tolerance: '850',
    },
  ],
  depth: {
    kind: 'trade',
    direction: 'both',
    baseInput: '2',
    quoteInput: '200',
    maxMove: 2,
  },
}
const preferences = {
  ...emptyPreferences,
  priority: 'reserve' as const,
  payoffLatitude: '150',
}
const absolute = createBlueprint(
  'The Commons',
  study,
  preferences,
  example,
  absoluteUnits,
  'right',
)

test('round-trips absolute intent and translates only relative fields', () => {
  assert.deepEqual(
    bindBlueprint(parseBlueprint(JSON.stringify(absolute)), example),
    { study, preferences },
  )
  const relative = createBlueprint('The Commons', study, preferences, example, {
    ...relativeUnits,
    trade: 'absolute',
  })
  assert.equal(relative.study.reserve, '0.45')
  assert.equal(relative.study.checkpoints[0].price, 1 - 25 / 60)
  const translated = bindBlueprint(relative, {
    ...example,
    spot: 200,
    domain: [160, 260],
    base: { ...example.base, raw: '5000000000' },
    quote: { ...example.quote, raw: '20000000000' },
  })
  assert.equal(translated.study.reserve, '9000')
  assert.deepEqual(translated.study.depth, study.depth)
  assert.equal(translated.study.checkpoints[1].price, 250)
  assert.equal(translated.study.checkpoints[1].pinned, true)
  assert.equal(translated.study.checkpoints[1].tolerance, '1275')
  assert.equal(translated.preferences.payoffLatitude, '225')
})

test('rejects oversized, unknown versions, duplicate checkpoints and unauthorized fields', () => {
  assert.throws(() => parseBlueprint('{'), /valid JSON/)
  assert.throws(
    () => parseBlueprint(' '.repeat(maxBlueprintBytes + 1)),
    /16 KiB/,
  )
  assert.throws(
    () => parseBlueprint(JSON.stringify({ ...absolute, version: 2 })),
    /unsupported/,
  )
  for (const key of [
    'account',
    'balance',
    'authorization',
    'planId',
    'privateKey',
  ]) {
    assert.throws(
      () =>
        parseBlueprint(JSON.stringify({ ...absolute, [key]: 'contamination' })),
      /invalid study/,
    )
  }
  assert.throws(
    () =>
      parseBlueprint(
        JSON.stringify({
          ...absolute,
          study: {
            ...absolute.study,
            checkpoints: [study.checkpoints[0], study.checkpoints[0]],
          },
        }),
      ),
    /invalid study/,
  )
})

test(
  'an independent MCP client reproduces Studio plans and curves for frozen equivalent inputs',
  { timeout: 25_000 },
  async () => {
    const gateway = 'http://127.0.0.1:' + (process.env.PORT ?? '4174')
    const httpResponse = await fetch(gateway + '/api/compile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...study,
        schemaVersion: 2,
        revision: 48,
        snapshotId: example.id,
      }),
    })
    assert.equal(httpResponse.status, 200)
    const studio = compileResult.parse(await httpResponse.json())

    const client = new Client({
      name: 'contour-independent-verifier',
      version: '1.0.0',
    })
    const transport = new StdioClientTransport({
      command: 'pnpm',
      args: ['--silent', 'mcp'],
      stderr: 'pipe',
    })
    try {
      await client.connect(transport)
      assert.deepEqual(
        (await client.listTools()).tools.map(({ name }) => name),
        ['compile_contour'],
      )
      const {
        id,
        market,
        base,
        quote,
        baseIsToken0,
        sqrtPriceX96,
        spot,
        feePpm,
        tickSpacing,
        domain,
        existing,
      } = example
      const supplied = {
        id,
        market,
        base,
        quote,
        baseIsToken0,
        sqrtPriceX96,
        spot,
        feePpm,
        tickSpacing,
        domain,
        existing,
      }
      for (const context of [
        { kind: 'example' },
        { kind: 'supplied', snapshot: supplied },
      ]) {
        const response = await client.callTool({
          name: 'compile_contour',
          arguments: { blueprint: absolute, context },
        })
        assert.notEqual(
          response.isError,
          true,
          JSON.stringify(response.content),
        )
        const remote = compileResult.parse(response.structuredContent)
        assert.equal(remote.purpose, 'evaluation-only')
        assert.deepEqual(remote.candidates, studio.candidates)
        assert.ok(
          remote.alternatives.some(({ status }) => status === 'compiled'),
        )
        for (const [index, expected] of studio.alternatives.entries()) {
          const actual = remote.alternatives[index]
          if (expected.status !== 'compiled' || actual.status !== 'compiled') {
            assert.deepEqual(actual, expected)
            continue
          }
          assert.equal(actual.planId, expected.planId)
          assert.deepEqual(actual.positions, expected.positions)
          assert.equal(actual.curve.length, expected.curve.length)
          for (const [i, point] of actual.curve.entries()) {
            assert.equal(point.price, expected.curve[i].price)
            assert.ok(
              Math.abs(point.compiled - expected.curve[i].compiled) <= 1e-8,
            )
          }
        }
      }
      const refused = await client.callTool({
        name: 'compile_contour',
        arguments: {
          blueprint: absolute,
          context: {
            kind: 'live',
            market: 'mainnet',
            url: 'https://example.test',
          },
        },
      })
      assert.equal(refused.isError, true)
      const mismatched = await client.callTool({
        name: 'compile_contour',
        arguments: {
          blueprint: absolute,
          context: { kind: 'supplied', snapshot: { ...supplied, spot: 101 } },
        },
      })
      assert.equal(mismatched.isError, true)
      console.log(
        'Frozen Studio/MCP plan references:',
        studio.alternatives
          .map((plan) =>
            plan.status === 'compiled' ? plan.planId : plan.category,
          )
          .join(', '),
      )
    } finally {
      await client.close()
    }
  },
)
