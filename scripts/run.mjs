import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const project = fileURLToPath(new URL('../services/compiler/', import.meta.url))
const python =
  project +
  (process.platform === 'win32'
    ? '.venv/Scripts/python.exe'
    : '.venv/bin/python')
const mode = process.argv[2]
const compilerPort =
  mode === 'mcp'
    ? await new Promise((resolve, reject) => {
        const portProbe = createServer()
        portProbe.once('error', reject)
        portProbe.listen(0, '127.0.0.1', () => {
          const { port } = portProbe.address()
          portProbe.close((error) =>
            error ? reject(error) : resolve(String(port)),
          )
        })
      })
    : (process.env.CONTOUR_COMPILER_PORT ??
      (mode === 'test' ? '18765' : '8765'))
const gatewayPort = process.env.PORT ?? (mode === 'test' ? '14174' : '4174')
const localPath = fileURLToPath(new URL('../.env', import.meta.url))
const localSettings = existsSync(localPath)
  ? parseEnv(readFileSync(localPath, 'utf8'))
  : {}
const rpc = {}
for (const name of ['SEPOLIA_RPC_URL', 'HEDERA_RPC_URL']) {
  if (localSettings[name]) rpc[name] = localSettings[name]
}
const env = {
  ...rpc,
  ...process.env,
  CONTOUR_COMPILER_PORT: compilerPort,
  PORT: gatewayPort,
  CONTOUR_SERVE_STUDIO: mode === 'start' ? '1' : '0',
  // Small LPs do not benefit from multithreaded BLAS.
  OPENBLAS_NUM_THREADS: '1',
  OMP_NUM_THREADS: '1',
}
const archiveRpc =
  env.SEPOLIA_ARCHIVE_RPC_URL ?? localSettings.SEPOLIA_ARCHIVE_RPC_URL
delete env.SEPOLIA_ARCHIVE_RPC_URL
const committee = {}
for (const name of [
  'GEMINI_API_KEY',
  'GEMINI_MODEL',
  'CONTOUR_COMMITTEE_CODE',
  'CONTOUR_COMMITTEE_DAILY_CALLS',
]) {
  if (mode !== 'test' && mode !== 'mcp')
    committee[name] = env[name] ?? localSettings[name] ?? ''
  delete env[name]
}

const agent = {}
const settings = [
  'CONTOUR_PROFILE',
  'HEDERA_OPERATOR_ID',
  'HEDERA_OPERATOR_ECDSA_KEY',
  'HCS_TOPIC_ID',
  'CONTOUR_OPERATOR_CODE',
  'JOURNAL_PATH',
]
const profile = env.CONTOUR_PROFILE ?? localSettings.CONTOUR_PROFILE
for (const name of settings) {
  if (mode !== 'test' && mode !== 'mcp')
    agent[name] = env[name] ?? localSettings[name] ?? ''
  delete env[name]
}
if (
  profile !== 'operator' &&
  mode !== 'test' &&
  mode !== 'mcp' &&
  env.HEDERA_EVM_PRIVATE_KEY
)
  throw new Error(
    'Keep the smoke signing key out of the public server environment.',
  )
delete env.HEDERA_EVM_PRIVATE_KEY
delete env.EVM_PRIVATE_KEY

const services = new Set()
let stopping = false

function stop(signal = 'SIGTERM') {
  stopping = true
  for (const child of services) child.kill(signal)
}

function launch(command, args, options = {}, service = true) {
  const child = spawn(command, args, { env, stdio: 'inherit', ...options })
  services.add(child)
  child.once('error', (error) => {
    console.error(error.message)
    process.exitCode = 1
    stop()
  })
  child.once('exit', (code) => {
    services.delete(child)
    if (stopping) return
    if (service || code !== 0) {
      process.exitCode = code || 1
      stop()
    }
  })
  return child
}

async function ready(port) {
  const deadline = Date.now() + (mode === 'start' ? 120_000 : 15_000)
  while (!stopping && Date.now() < deadline) {
    try {
      if (
        (
          await fetch('http://127.0.0.1:' + port + '/healthz', {
            signal: AbortSignal.timeout(1000),
          })
        ).ok
      )
        return
    } catch {
      // Processes may still be opening their listener.
    }
    await delay(400)
  }
  throw new Error('Runtime did not become ready on port ' + port + '.')
}

async function run() {
  if (!existsSync(python))
    throw new Error('Run uv sync --project services/compiler first.')
  launch(
    python,
    [
      '-m',
      'uvicorn',
      'contour_core.api:app',
      '--host',
      '127.0.0.1',
      '--port',
      compilerPort,
      '--no-access-log',
    ],
    { cwd: project, ...(mode === 'mcp' && { stdio: ['ignore', 2, 2] }) },
  )
  await ready(compilerPort)
  if (mode === 'mcp') {
    const mcp = launch(process.execPath, ['apps/server/mcp.ts'], {}, false)
    mcp.once('exit', () => stop())
    return
  }
  launch(process.execPath, ['apps/server/index.ts'], {
    env: {
      ...env,
      ...committee,
      ...agent,
      SEPOLIA_ARCHIVE_RPC_URL: archiveRpc,
    },
  })
  await ready(gatewayPort)

  if (mode === 'dev') {
    launch(process.execPath, ['node_modules/vite/bin/vite.js'])
  } else if (mode === 'test') {
    const apiTests = launch(
      process.execPath,
      [
        '--test',
        'tests/compile.test.ts',
        'tests/committee.test.ts',
        'tests/agent.test.ts',
        'tests/blueprint.test.ts',
        'tests/landing-math.test.ts',
      ],
      {},
      false,
    )
    const compilerTests = launch(
      python,
      ['-m', 'pytest', '-q'],
      { cwd: project },
      false,
    )
    await Promise.all(
      [apiTests, compilerTests].map(
        (child) =>
          new Promise((resolve) => {
            child.once('exit', resolve)
            child.once('error', resolve)
          }),
      ),
    )
    stop()
  }
}

process.once('SIGINT', () => stop('SIGTERM'))
process.once('SIGTERM', () => stop('SIGTERM'))
run().catch((error) => {
  if (stopping) return
  console.error(error.message)
  process.exitCode = 1
  stop()
})
