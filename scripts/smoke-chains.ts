import assert from 'node:assert/strict'
import {
  createPublicClient,
  getContract,
  http,
  parseAbi,
  parseUnits,
  zeroAddress,
} from 'viem'
import type { Address } from 'viem'
import { hederaTestnet, sepolia } from 'viem/chains'
import {
  hederaAddress,
  saucerFactory,
  saucerPool,
  sepoliaKey,
  sepoliaPoolId,
  stateView,
  v4StateViewAddress,
} from '../packages/protocol/pools.ts'

const v4 = {
  poolManager: '0xE03A1074c86CFeDd5C142C4F04F1a1536e203543',
  stateView: v4StateViewAddress,
  positionManager: '0x429ba70129df741B2Ca2a85BC3A2a3328e5c09b4',
  quoter: '0x68aFa8b853cAa7a2D40B0F6AEE5C4DbC147C8244',
  permit2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
} satisfies Record<string, Address>

const saucerIds = {
  factory: 1197038,
  positionManager: 1308184,
  quoter: 1390002,
  lpNft: 1310436,
  whbarContract: 15057,
  whbarToken: 15058,
  sauce: 1183558,
}
const mirror = 'https://testnet.mirrornode.hedera.com/api/v1'
const tokenAbi = parseAbi(['function decimals() view returns (uint8)'])

// ABI sources are linked with the smoke evidence in the README.
const uniQuoter = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'struct QuoteExactSingleParams { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }',
  'function quoteExactInputSingle(QuoteExactSingleParams params) returns (uint256 amountOut, uint256 gasEstimate)',
])
const saucerQuoter = parseAbi([
  'struct QuoteExactInputSingleParams { address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96; }',
  'function quoteExactInputSingle(QuoteExactInputSingleParams params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
])

function print(label: string, value: unknown) {
  console.log(
    label,
    JSON.stringify(value, (_key, item: unknown) =>
      typeof item === 'bigint' ? item.toString() : item,
    ),
  )
}

// Inspect every aligned tick in a fixed window 16 spacings to either side of the current tick.
async function tickCoverage(
  tick: number,
  spacing: number,
  bitmap: (word: number) => Promise<bigint>,
  liquidityAt: (tick: number) => Promise<readonly [bigint, bigint]>,
) {
  const compressed = Math.floor(tick / spacing)
  const positions = Array.from(
    { length: 33 },
    (_, index) => compressed + index - 16,
  )
  const words = [...new Set(positions.map((index) => Math.floor(index / 256)))]
  const bitmaps = new Map(
    await Promise.all(
      words.map(async (word) => [word, await bitmap(word)] as const),
    ),
  )
  const initialized = positions.filter((index) => {
    const word = Math.floor(index / 256)
    const bits = bitmaps.get(word)
    assert.ok(bits !== undefined)
    return (bits & (1n << BigInt(index - 256 * word))) !== 0n
  })
  return {
    lowerTick: (compressed - 16) * spacing,
    upperTick: (compressed + 16) * spacing,
    initialized: await Promise.all(
      initialized.map(async (index) => {
        const tick = index * spacing
        const [gross, net] = await liquidityAt(tick)
        assert.ok(gross > 0n)
        return { tick, gross, net }
      }),
    ),
  }
}

async function checkSepolia() {
  const client = createPublicClient({
    chain: sepolia,
    transport: http(
      process.env.SEPOLIA_RPC_URL ??
        'https://ethereum-sepolia-rpc.publicnode.com',
      { retryCount: 0, timeout: 8000 },
    ),
  })
  assert.equal(await client.getChainId(), sepolia.id)
  const blockNumber = await client.getBlockNumber()
  await Promise.all(
    Object.values(v4).map(async (address) =>
      assert.ok(await client.getCode({ address, blockNumber }), address),
    ),
  )
  print('Sepolia deployments', { blockNumber, ...v4 })

  const poolKey = sepoliaKey
  const poolId = sepoliaPoolId
  const { currency0: usdc, currency1: weth } = poolKey
  const view = getContract({ address: v4.stateView, abi: stateView, client })
  const atBlock = { blockNumber }
  const [
    [sqrtPriceX96, tick, protocolFee, lpFee],
    liquidity,
    usdcDecimals,
    wethDecimals,
  ] = await Promise.all([
    view.read.getSlot0([poolId], atBlock),
    view.read.getLiquidity([poolId], atBlock),
    client.readContract({
      address: usdc,
      abi: tokenAbi,
      functionName: 'decimals',
      blockNumber,
    }),
    client.readContract({
      address: weth,
      abi: tokenAbi,
      functionName: 'decimals',
      blockNumber,
    }),
  ])
  assert.ok(
    liquidity > 0n,
    'The Sepolia USDC/WETH pool has no active liquidity.',
  )
  assert.equal(lpFee, poolKey.fee)
  assert.equal(protocolFee, 0)
  assert.equal(usdcDecimals, 6)
  assert.equal(wethDecimals, 18)
  const coverage = await tickCoverage(
    tick,
    poolKey.tickSpacing,
    (word) => view.read.getTickBitmap([poolId, word], atBlock),
    (atTick) => view.read.getTickLiquidity([poolId, atTick], atBlock),
  )
  const exactAmount = parseUnits('1', usdcDecimals)
  const {
    result: [amountOut, gasEstimate],
  } = await client.simulateContract({
    address: v4.quoter,
    abi: uniQuoter,
    functionName: 'quoteExactInputSingle',
    args: [{ poolKey, zeroForOne: true, exactAmount, hookData: '0x' }],
    blockNumber,
  })
  assert.ok(amountOut > 0n)
  print('Sepolia fixed-fee pool and exact-input quote before any mint', {
    blockNumber,
    poolId,
    poolKey,
    liquidity,
    sqrtPriceX96,
    tick,
    protocolFee,
    lpFee,
    coverage,
    quote: { inputToken: usdc, exactAmount, amountOut, gasEstimate },
  })
}

async function checkHedera() {
  const client = createPublicClient({
    chain: hederaTestnet,
    transport: http(
      process.env.HEDERA_RPC_URL ?? 'https://testnet.hashio.io/api',
      { retryCount: 0, timeout: 8000 },
    ),
  })
  assert.equal(await client.getChainId(), hederaTestnet.id)
  const deployments = Object.fromEntries(
    await Promise.all(
      Object.entries(saucerIds).map(async ([name, id]) => {
        const address = hederaAddress(id)
        assert.ok(await client.getCode({ address }), name)
        return [name, { id: '0.0.' + id, address }]
      }),
    ),
  )
  print('Hedera deployments', deployments)

  const factory = hederaAddress(saucerIds.factory)
  const whbar = hederaAddress(saucerIds.whbarToken)
  const sauce = hederaAddress(saucerIds.sauce)
  const fee = 3000
  const startedAt = new Date().toISOString()
  const address = await client.readContract({
    address: factory,
    abi: saucerFactory,
    functionName: 'getPool',
    args: [whbar, sauce, fee],
  })
  assert.notEqual(
    address,
    zeroAddress,
    'SaucerSwap V2 WHBAR/SAUCE pool is unavailable.',
  )
  const pool = getContract({ address, abi: saucerPool, client })
  const [before, spacing, liquidity, whbarDecimals, sauceDecimals] =
    await Promise.all([
      pool.read.slot0(),
      pool.read.tickSpacing(),
      pool.read.liquidity(),
      client.readContract({
        address: whbar,
        abi: tokenAbi,
        functionName: 'decimals',
      }),
      client.readContract({
        address: sauce,
        abi: tokenAbi,
        functionName: 'decimals',
      }),
    ])
  const [sqrtPriceX96, tick, , , , protocolFee] = before
  assert.ok(
    liquidity > 0n,
    'The Hedera WHBAR/SAUCE pool has no active liquidity.',
  )
  assert.equal(whbarDecimals, 8)
  assert.equal(sauceDecimals, 6)
  const coverage = await tickCoverage(
    tick,
    spacing,
    (word) => pool.read.tickBitmap([word]),
    async (atTick) => {
      const [gross, net] = await pool.read.ticks([atTick])
      return [gross, net]
    },
  )
  const amountIn = parseUnits('1', whbarDecimals)
  const {
    result: [
      amountOut,
      sqrtPriceX96After,
      initializedTicksCrossed,
      gasEstimate,
    ],
  } = await client.simulateContract({
    address: hederaAddress(saucerIds.quoter),
    abi: saucerQuoter,
    functionName: 'quoteExactInputSingle',
    args: [
      {
        tokenIn: whbar,
        tokenOut: sauce,
        amountIn,
        fee,
        sqrtPriceLimitX96: 0n,
      },
    ],
  })
  assert.ok(amountOut > 0n)
  const after = await pool.read.slot0()
  assert.deepEqual(
    after.slice(0, 2),
    before.slice(0, 2),
    'Observed price moved during the Hedera reads.',
  )
  print('Hedera V2 pool and exact-input quote (price bracketed)', {
    startedAt,
    finishedAt: new Date().toISOString(),
    address,
    fee,
    liquidity,
    sqrtPriceX96,
    tick,
    spacing,
    protocolFee,
    coverage,
    quote: {
      tokenIn: whbar,
      tokenOut: sauce,
      whbarDecimals,
      sauceDecimals,
      amountIn,
      amountOut,
      sqrtPriceX96After,
      initializedTicksCrossed,
      gasEstimate,
    },
  })
}

async function checkHbarUnits() {
  const number = saucerIds.whbarContract
  const response = await fetch(mirror + '/accounts/0.0.' + number, {
    signal: AbortSignal.timeout(8000),
  })
  assert.ok(
    response.ok,
    'Hedera Mirror Node did not return the WHBAR wrapper account.',
  )
  const body = await response.json()
  const tinybars: unknown = body?.balance?.balance
  assert.ok(
    typeof tinybars === 'number' &&
      Number.isSafeInteger(tinybars) &&
      tinybars > 0,
  )
  const relay = createPublicClient({
    chain: hederaTestnet,
    transport: http(
      process.env.HEDERA_RPC_URL ?? 'https://testnet.hashio.io/api',
      { retryCount: 0, timeout: 8000 },
    ),
  })
  assert.equal(await relay.getChainId(), hederaTestnet.id)
  const evmBalance = await relay.getBalance({ address: hederaAddress(number) })
  assert.equal(evmBalance, BigInt(tinybars) * 10_000_000_000n)
  print('Hedera HBAR units', { account: '0.0.' + number, tinybars, evmBalance })
}

const results = await Promise.allSettled([
  checkHedera(),
  checkHbarUnits(),
  checkSepolia(),
])
for (const [index, result] of results.entries()) {
  if (result.status === 'rejected') {
    const name = ['SaucerSwap V2 reads', 'Hedera HBAR units', 'Sepolia reads'][
      index
    ]
    const message =
      result.reason instanceof Error
        ? result.reason.message.split('\n')[0]
        : 'Read failed.'
    console.error(name, message)
    process.exitCode = 1
  }
}
