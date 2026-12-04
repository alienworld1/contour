import { randomUUID } from 'node:crypto'
import {
  createPublicClient,
  encodeAbiParameters,
  formatUnits,
  getAddress,
  getContract,
  http,
  keccak256,
  parseAbi,
  toHex,
  zeroAddress,
} from 'viem'
import type { Address } from 'viem'
import { hederaTestnet, sepolia } from 'viem/chains'
import { snapshot } from '../contracts/compile.ts'
import type { Snapshot } from '../contracts/compile.ts'
import { humanPrice, liquidityIntervals, tickPrice } from './math.ts'

const fee = 3000
export const v4StateViewAddress = '0xe1dd9c3fa50edb962e442f60dfbc432e24537e4c'
export const v4QuoterAddress = getAddress(
  '0x68afa8b853caa7a2d40b0f6aee5c4dbc147c8244',
)
export const sepoliaKey = {
  currency0: getAddress('0x1c7d4b196cb0c7b01d743fbc6116a902379c7238'),
  currency1: getAddress('0xfff9976782d46cc05630d1f6ebab18b2324d6b14'),
  fee,
  tickSpacing: 60,
  hooks: zeroAddress,
}
export const sepoliaPoolId = keccak256(
  encodeAbiParameters(
    [
      { type: 'address' },
      { type: 'address' },
      { type: 'uint24' },
      { type: 'int24' },
      { type: 'address' },
    ],
    [
      sepoliaKey.currency0,
      sepoliaKey.currency1,
      fee,
      sepoliaKey.tickSpacing,
      zeroAddress,
    ],
  ),
)
export const hederaAddress = (number: number) =>
  getAddress(toHex(number, { size: 20 }))
export const saucerFactoryAddress = hederaAddress(1197038)
export const whbar = hederaAddress(15058)
export const sauce = hederaAddress(1183558)

const erc20 = parseAbi([
  'function decimals() view returns (uint8)',
  'function balanceOf(address owner) view returns (uint256)',
])
export const stateView = parseAbi([
  'function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
  'function getLiquidity(bytes32 poolId) view returns (uint128 liquidity)',
  'function getTickBitmap(bytes32 poolId, int16 tick) view returns (uint256 bitmap)',
  'function getTickLiquidity(bytes32 poolId, int24 tick) view returns (uint128 liquidityGross, int128 liquidityNet)',
])
const v4QuoteAbi = parseAbi([
  'struct PoolKey {address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks;}',
  'struct QuoteParams {PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData;}',
  'function quoteExactInputSingle(QuoteParams) returns (uint256 amountOut,uint256 gasEstimate)',
])
export const saucerFactory = parseAbi([
  'function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)',
  'function mintFee() view returns (uint256)',
])
export const saucerPool = parseAbi([
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function liquidity() view returns (uint128)',
  'function tickSpacing() view returns (int24)',
  'function tickBitmap(int16 wordPosition) view returns (uint256)',
  'function ticks(int24 tick) view returns (uint128 liquidityGross, int128 liquidityNet, uint256 feeGrowthOutside0X128, uint256 feeGrowthOutside1X128, int56 tickCumulativeOutside, uint160 secondsPerLiquidityOutsideX128, uint32 secondsOutside, bool initialized)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function fee() view returns (uint24)',
])
const provider = { retryCount: 0, timeout: 6500 }
export const sepoliaClient = createPublicClient({
  chain: sepolia,
  transport: http(
    process.env.SEPOLIA_RPC_URL ??
      'https://ethereum-sepolia-rpc.publicnode.com',
    provider,
  ),
})
export const hbar = createPublicClient({
  chain: hederaTestnet,
  transport: http(
    process.env.HEDERA_RPC_URL ?? 'https://testnet.hashio.io/api',
    provider,
  ),
})

function rangeFor(tick: number, spacing: number) {
  const center = Math.floor(tick / spacing)
  return [
    Math.max(Math.ceil(-887272 / spacing), center - 40) * spacing,
    Math.min(Math.floor(887272 / spacing), center + 41) * spacing,
  ] as const
}

async function collect(
  currentTick: number,
  active: bigint,
  spacing: number,
  bitmap: (word: number) => Promise<bigint>,
  liquidity: (tick: number) => Promise<readonly [bigint, bigint]>,
): Promise<Snapshot['coverage']> {
  const [lowerTick, upperTick] = rangeFor(currentTick, spacing)
  const indexes = Array.from(
    { length: (upperTick - lowerTick) / spacing + 1 },
    (_, i) => lowerTick / spacing + i,
  )
  const words = [...new Set(indexes.map((i) => Math.floor(i / 256)))]
  try {
    const values = await Promise.all(
      words.map(async (word) => [word, await bitmap(word)] as const),
    )
    const field = new Map(values)
    const initialized = []
    // Bound relay concurrency when several initialized ticks share a word.
    const set = indexes.filter((i) => {
      const word = Math.floor(i / 256)
      const bits = field.get(word)
      if (bits === undefined) throw Error('Missing bitmap word.')
      return (bits & (1n << BigInt(i - 256 * word))) !== 0n
    })
    for (let i = 0; i < set.length; i += 8) {
      const page = await Promise.all(
        set.slice(i, i + 8).map(async (index) => {
          const tick = index * spacing
          const [gross, net] = await liquidity(tick)
          if (gross <= 0n || net > gross || net < -gross)
            throw Error('Invalid initialized tick.')
          return { tick, net: net.toString() }
        }),
      )
      initialized.push(...page)
    }
    return {
      lowerTick,
      upperTick,
      currentTick,
      active: active.toString(),
      initialized,
    }
  } catch {
    return null
  }
}

async function holdings(
  client: typeof sepoliaClient | typeof hbar,
  tokens: readonly [Address, Address],
  account: Address | undefined,
  blockNumber?: bigint,
) {
  const [baseDecimals, quoteDecimals, base, quote, gas] = await Promise.all([
    client.readContract({
      address: tokens[0],
      abi: erc20,
      functionName: 'decimals',
      blockNumber,
    }),
    client.readContract({
      address: tokens[1],
      abi: erc20,
      functionName: 'decimals',
      blockNumber,
    }),
    account &&
      client.readContract({
        address: tokens[0],
        abi: erc20,
        functionName: 'balanceOf',
        args: [account],
        blockNumber,
      }),
    account &&
      client.readContract({
        address: tokens[1],
        abi: erc20,
        functionName: 'balanceOf',
        args: [account],
        blockNumber,
      }),
    account && client.getBalance({ address: account, blockNumber }),
  ])
  return { baseDecimals, quoteDecimals, base, quote, gas }
}

type Readings = Awaited<ReturnType<typeof holdings>> & {
  account?: Address
  price: bigint
  tick: number
  spacing: number
  feePpm: number | null
  coverage: Snapshot['coverage']
  liveQuote?: { inputRaw: bigint; outputRaw: bigint } | null
  reference: string
  observedAt: string
}

function finish(
  market: 'sepolia' | 'hedera',
  read: Readings,
  invert: boolean,
): Snapshot {
  const ethMarket = market === 'sepolia'
  const base = {
    symbol: ethMarket ? 'WETH' : 'WHBAR',
    decimals: read.baseDecimals,
    raw: read.base?.toString() ?? '0',
  }
  const quote = {
    symbol: ethMarket ? 'USDC' : 'SAUCE',
    decimals: read.quoteDecimals,
    raw: read.quote?.toString() ?? '0',
  }
  if (base.decimals !== (ethMarket ? 18 : 8) || quote.decimals !== 6)
    throw Error('Unexpected token decimals.')
  // Without an account use a small, balanced example endowment at the observed price.
  if (!read.account) {
    const quantity = ethMarket ? 0.01 : 100
    const spot = humanPrice(read.price, {
      base,
      quote,
      baseIsToken0: !ethMarket,
    })
    base.raw = BigInt(Math.floor(quantity * 10 ** base.decimals)).toString()
    quote.raw = BigInt(
      Math.floor(quantity * spot * 10 ** quote.decimals),
    ).toString()
  }
  const oriented = {
    base: invert ? quote : base,
    quote: invert ? base : quote,
    baseIsToken0: ethMarket === invert,
  }
  const spot = humanPrice(read.price, oriented)
  const bounds = rangeFor(read.tick, read.spacing).map((tick) =>
    tickPrice(tick, oriented),
  )
  let existing = null
  if (read.coverage) {
    try {
      existing = liquidityIntervals(read.coverage, oriented)
    } catch {
      // Keep the observation usable for payoff analysis when depth cannot be reconstructed.
    }
  }
  return snapshot.parse({
    ...oriented,
    id: randomUUID(),
    market,
    provenance: 'live pool',
    observedAt: read.observedAt,
    reference: read.reference,
    balances: read.account ? 'account' : 'example',
    account: read.account ?? null,
    gas:
      read.gas === undefined
        ? null
        : {
            symbol: ethMarket ? 'ETH' : 'HBAR',
            amount: formatUnits(read.gas, 18),
          },
    sqrtPriceX96: read.price.toString(),
    spot,
    tickSpacing: read.spacing,
    feePpm: read.feePpm,
    domain: [Math.min(...bounds), Math.max(...bounds)],
    coverage: existing === null ? null : read.coverage,
    existing,
    liveQuote:
      !ethMarket || !read.liveQuote
        ? null
        : {
            direction: invert ? 'quote' : 'base',
            inputRaw: read.liveQuote.inputRaw.toString(),
            outputRaw: read.liveQuote.outputRaw.toString(),
            inputSymbol: 'WETH',
            outputSymbol: 'USDC',
            inputDecimals: 18,
            outputDecimals: 6,
          },
  })
}

export async function quoteSepoliaPool(
  blockNumber: bigint,
  exactAmount: bigint,
  zeroForOne: boolean,
) {
  const {
    result: [output],
  } = await sepoliaClient.simulateContract({
    address: v4QuoterAddress,
    abi: v4QuoteAbi,
    functionName: 'quoteExactInputSingle',
    blockNumber,
    args: [{ poolKey: sepoliaKey, zeroForOne, exactAmount, hookData: '0x' }],
  })
  return output
}

async function readSepolia(account?: Address, includeDepth = true) {
  const [chain, block] = await Promise.all([
    sepoliaClient.getChainId(),
    sepoliaClient.getBlock({ blockTag: 'latest' }),
  ])
  if (
    chain !== sepolia.id ||
    block.number === null ||
    Math.abs(Date.now() - Number(block.timestamp) * 1000) > 180_000
  ) {
    throw Error('Sepolia head is unavailable or stale.')
  }
  const blockNumber = block.number
  const atBlock = { blockNumber }
  const view = getContract({
    address: v4StateViewAddress,
    abi: stateView,
    client: sepoliaClient,
  })
  const [[price, tick, protocol, lpFee], active, funds] = await Promise.all([
    view.read.getSlot0([sepoliaPoolId], atBlock),
    includeDepth ? view.read.getLiquidity([sepoliaPoolId], atBlock) : 0n,
    holdings(
      sepoliaClient,
      [sepoliaKey.currency1, sepoliaKey.currency0],
      account,
      blockNumber,
    ),
  ])
  if (price === 0n) throw Error('The verified Sepolia pool is uninitialized.')
  const spacing = sepoliaKey.tickSpacing
  const sampleInput = 400_000_000_000_000n
  const [coverage, liveQuote] = includeDepth
    ? await Promise.all([
        collect(
          tick,
          active,
          spacing,
          (word) => view.read.getTickBitmap([sepoliaPoolId, word], atBlock),
          (atTick) =>
            view.read.getTickLiquidity([sepoliaPoolId, atTick], atBlock),
        ),
        Promise.race([
          quoteSepoliaPool(blockNumber, sampleInput, false)
            .then((outputRaw) => ({ inputRaw: sampleInput, outputRaw }))
            .catch(() => null),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 3500)),
        ]),
      ])
    : [null, null]
  const verified = await sepoliaClient.getBlock({ blockNumber })
  if (verified.hash !== block.hash)
    throw Error('Sepolia changed during the reads.')
  return {
    ...funds,
    account,
    price,
    tick,
    spacing,
    feePpm: lpFee === fee && protocol === 0 ? lpFee : null,
    coverage,
    liveQuote,
    blockNumber,
    reference: 'Sepolia block ' + blockNumber,
    observedAt: new Date(Number(block.timestamp) * 1000).toISOString(),
  }
}

async function readHedera(account?: Address) {
  const [chain, address] = await Promise.all([
    hbar.getChainId(),
    hbar.readContract({
      address: saucerFactoryAddress,
      abi: saucerFactory,
      functionName: 'getPool',
      args: [whbar, sauce, fee],
    }),
  ])
  if (chain !== hederaTestnet.id || address === zeroAddress)
    throw Error('The verified Hedera pool is unavailable.')
  const pool = getContract({ address, abi: saucerPool, client: hbar })
  const started = Date.now()
  const before = await pool.read.slot0()
  const [price, tick, , , , split, unlocked] = before
  const [spacing, active, first, second, lpFee, funds] = await Promise.all([
    pool.read.tickSpacing(),
    pool.read.liquidity(),
    pool.read.token0(),
    pool.read.token1(),
    pool.read.fee(),
    holdings(hbar, [whbar, sauce], account),
  ])
  if (
    price === 0n ||
    first.toLowerCase() !== whbar.toLowerCase() ||
    second.toLowerCase() !== sauce.toLowerCase() ||
    spacing !== 60 ||
    !unlocked
  ) {
    throw Error('Unexpected SaucerSwap pool configuration.')
  }
  const coverage = await collect(
    tick,
    active,
    spacing,
    (word) => pool.read.tickBitmap([word]),
    async (atTick) => {
      const [gross, net, , , , , , initialized] = await pool.read.ticks([
        atTick,
      ])
      if (!initialized) throw Error('Bitmap changed.')
      return [gross, net]
    },
  )
  const [after, activeAfter] = await Promise.all([
    pool.read.slot0(),
    pool.read.liquidity(),
  ])
  const finished = Date.now()
  if (
    finished - started > 18_000 ||
    price !== after[0] ||
    tick !== after[1] ||
    split !== after[5] ||
    !after[6] ||
    active !== activeAfter
  ) {
    throw Error('Hedera pool changed during the observation window.')
  }
  return {
    ...funds,
    account,
    price,
    tick,
    spacing,
    // V2 takes the protocol share from the fixed swap fee, after computing net input.
    feePpm: lpFee === fee ? lpFee : null,
    coverage,
    reference:
      'Hedera bracketed reads · ' +
      ((finished - started) / 1000).toFixed(1) +
      ' s',
    observedAt: new Date(started).toISOString(),
  }
}

export async function liveSnapshot(
  market: 'sepolia' | 'hedera',
  account: Address | undefined,
  invert: boolean,
) {
  return finish(
    market,
    await (market === 'sepolia' ? readSepolia(account) : readHedera(account)),
    invert,
  )
}

export async function sepoliaSnapshot(
  account: Address,
  invert: boolean,
  includeDepth: boolean,
) {
  const read = await readSepolia(account, includeDepth)
  return {
    basis: finish('sepolia', read, invert),
    blockNumber: read.blockNumber,
  }
}
