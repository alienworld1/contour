import {
  BaseError,
  BlockNotFoundError,
  concatHex,
  createPublicClient,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  formatEther,
  formatUnits,
  getAddress,
  http,
  isAddressEqual,
  keccak256,
  parseAbi,
  parseAbiParameters,
  parseEventLogs,
  parseEther,
  stringToHex,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  zeroAddress,
} from 'viem'
import type { Address, Hex, TransactionReceipt } from 'viem'
import { sepolia } from 'viem/chains'
import type { Plan, Snapshot, Study } from '../contracts/compile.ts'
import type {
  ConfirmedWallet,
  ReviewedPosition,
  WalletReceiptRequest,
  WalletReview,
} from '../contracts/wallet.ts'
import {
  humanPrice,
  reserveRaw,
  sqrtAtTick,
  startingAmounts,
  tickPrice,
} from './math.ts'
import {
  sepoliaClient as chain,
  sepoliaKey,
  sepoliaPoolId,
  sepoliaSnapshot,
  stateView,
  v4StateViewAddress,
} from './pools.ts'

export const positionManager = getAddress(
  '0x429ba70129df741b2ca2a85bc3a2a3328e5c09b4',
)
export const poolManager = getAddress(
  '0xe03a1074c86cfedd5c142c4f04f1a1536e203543',
)
export const quoter = getAddress('0x68afa8b853caa7a2d40b0f6aee5c4dbc147c8244')
export const permit2 = getAddress('0x000000000022d473030f116ddee9f6b43ac78ba3')
const tokens = [sepoliaKey.currency0, sepoliaKey.currency1] as const
const symbols = ['USDC', 'WETH']
const archiveUrl = process.env.SEPOLIA_ARCHIVE_RPC_URL
const archive = archiveUrl
  ? createPublicClient({
      chain: sepolia,
      transport: http(archiveUrl, { retryCount: 0, timeout: 6500 }),
    })
  : undefined
const wethBase = {
  base: { symbol: 'WETH', raw: '0', decimals: 18 },
  quote: { symbol: 'USDC', raw: '0', decimals: 6 },
  baseIsToken0: false,
}
export const poolKeyParam =
  '(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)'
export const actionsParams = parseAbiParameters('bytes, bytes[]')
const mintParams = parseAbiParameters(
  poolKeyParam + ', int24, int24, uint256, uint128, uint128, address, bytes',
)
const pairParams = parseAbiParameters('address, address')
const burnParams = parseAbiParameters('uint256, uint128, uint128, bytes')
const takeParams = parseAbiParameters('address, address, address')
export const positionAbi = parseAbi([
  'function modifyLiquidities(bytes,uint256) payable',
  'function ownerOf(uint256) view returns (address)',
  'function getPositionLiquidity(uint256) view returns (uint128)',
  'function getPoolAndPositionInfo(uint256) view returns ((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey, uint256 info)',
  'event Transfer(address indexed from,address indexed to,uint256 indexed tokenId)',
])
export const permitAbi = parseAbi([
  'function allowance(address,address,address) view returns (uint160 amount,uint48 expiration,uint48 nonce)',
  'function approve(address,address,uint160,uint48)',
])
const poolAbi = parseAbi([
  'event ModifyLiquidity(bytes32 indexed id,address indexed sender,int24 tickLower,int24 tickUpper,int256 liquidityDelta,bytes32 salt)',
])
const quoteAbi = parseAbi([
  'struct PoolKey {address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks;}',
  'struct QuoteParams {PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData;}',
  'function quoteExactInputSingle(QuoteParams) returns (uint256 amountOut,uint256 gasEstimate)',
])

export async function quoteSepolia(
  blockNumber: bigint,
  exactAmount: bigint,
  zeroForOne: boolean,
) {
  const {
    result: [output],
  } = await chain.simulateContract({
    address: quoter,
    abi: quoteAbi,
    functionName: 'quoteExactInputSingle',
    blockNumber,
    args: [{ poolKey: sepoliaKey, zeroForOne, exactAmount, hookData: '0x' }],
  })
  return output
}

export function amountsInTokenOrder(
  base: string,
  quote: string,
  baseIsToken0: boolean,
): [string, string] {
  return baseIsToken0 ? [base, quote] : [quote, base]
}

function totals(
  positions: ReviewedPosition[],
  field: 'amounts' | 'limits',
): [bigint, bigint] {
  return positions.reduce(
    ([first, second], position) => [
      first + BigInt(position[field][0]),
      second + BigInt(position[field][1]),
    ],
    [0n, 0n],
  )
}

function managerCall(actions: Hex, params: Hex[], deadline: number) {
  return encodeFunctionData({
    abi: positionAbi,
    functionName: 'modifyLiquidities',
    args: [
      encodeAbiParameters(actionsParams, [actions, params]),
      BigInt(deadline),
    ],
  })
}

export function mintBatch(
  account: Address,
  positions: ReviewedPosition[],
  deadline: number,
) {
  // MINT_POSITION for each range, followed by SETTLE_PAIR.
  return managerCall(
    concatHex([...positions.map(() => '0x02' as const), '0x0d']),
    [
      ...positions.map(({ ticks, liquidity, limits }) =>
        encodeAbiParameters(mintParams, [
          sepoliaKey,
          ticks[0],
          ticks[1],
          BigInt(liquidity),
          BigInt(limits[0]),
          BigInt(limits[1]),
          account,
          '0x',
        ]),
      ),
      encodeAbiParameters(pairParams, tokens),
    ],
    deadline,
  )
}

export function removeBatch(
  account: Address,
  positions: ReviewedPosition[],
  deadline: number,
) {
  // BURN_POSITION returns principal and fees. TAKE_PAIR sends both currencies to the owner.
  return managerCall(
    concatHex([...positions.map(() => '0x03' as const), '0x11']),
    [
      ...positions.map(({ id, limits }) => {
        if (!id) throw Error('Missing NFT ID.')
        return encodeAbiParameters(burnParams, [
          BigInt(id),
          BigInt(limits[0]),
          BigInt(limits[1]),
          '0x',
        ])
      }),
      encodeAbiParameters(takeParams, [...tokens, account]),
    ],
    deadline,
  )
}

type Step = WalletReview['steps'][number] & { data: Hex }
export class WalletRefusal extends Error {}

export function checkFreshMint(
  previous: Snapshot,
  fresh: Snapshot,
  depth: Study['depth'],
) {
  if (fresh.feePpm !== sepoliaKey.fee)
    throw new WalletRefusal(
      'The pool fee changed from 0.30% to an unsupported fee. Refresh pool data.',
    )
  if (previous.sqrtPriceX96 !== fresh.sqrtPriceX96)
    throw new WalletRefusal(
      `Pool price changed from ${previous.spot.toPrecision(10)} to ${fresh.spot.toPrecision(10)} ${fresh.quote.symbol}. Refresh pool data and review again.`,
    )
  for (const side of ['base', 'quote'] as const) {
    const old = previous[side]
    const current = fresh[side]
    if (old.raw !== current.raw)
      throw new WalletRefusal(
        `${old.symbol} balance changed from ${formatUnits(BigInt(old.raw), old.decimals)} to ${formatUnits(BigInt(current.raw), current.decimals)}. Refresh pool data and review again.`,
      )
  }
  if (
    depth.kind !== 'none' &&
    (!fresh.coverage ||
      JSON.stringify(previous.coverage) !== JSON.stringify(fresh.coverage))
  )
    throw new WalletRefusal(
      'Market depth changed or is unavailable. Refresh pool data and review the capacity requirement.',
    )
}

function exactPositions(
  plan: Plan,
  fresh: Snapshot,
  reserve: string,
): ReviewedPosition[] {
  const positions = plan.positions.map(
    ({ ticks, liquidityRaw, baseRaw, quoteRaw }) => {
      const liquidity = BigInt(liquidityRaw)
      if (
        ticks[0] >= ticks[1] ||
        ticks.some((tick) => tick % sepoliaKey.tickSpacing !== 0) ||
        liquidity <= 0n ||
        liquidity >= 1n << 127n
      )
        throw new WalletRefusal('Unsupported executable range.')
      const [base, quote] = startingAmounts(ticks, liquidity, fresh)
      if (
        base.toString() !== baseRaw ||
        quote.toString() !== quoteRaw ||
        [base, quote].some((amount) => amount >= 1n << 128n)
      )
        throw new WalletRefusal(
          'Exact token commitments changed. Refresh and recompile.',
        )
      const amounts = amountsInTokenOrder(baseRaw, quoteRaw, fresh.baseIsToken0)
      return { ticks, liquidity: liquidityRaw, amounts, limits: amounts }
    },
  )
  const [first, second] = totals(positions, 'amounts')
  const [base, quote] = fresh.baseIsToken0 ? [first, second] : [second, first]
  if (
    positions.length === 0 ||
    base > BigInt(fresh.base.raw) ||
    quote + reserveRaw(reserve, fresh.quote.decimals) > BigInt(fresh.quote.raw)
  )
    throw new WalletRefusal(
      'Wallet balances cannot cover the commitments and quote reserve.',
    )
  return positions
}

async function mintSteps(
  account: Address,
  positions: ReviewedPosition[],
  blockNumber: bigint,
  now: number,
  deadline: number,
) {
  const amounts = totals(positions, 'limits')
  const approvals = await Promise.all(
    tokens.map(async (token, i): Promise<Step[]> => {
      if (amounts[i] === 0n) return []
      const amount = amounts[i]
      const [allowance, [scoped, expiry]] = await Promise.all([
        chain.readContract({
          address: token,
          abi: erc20Abi,
          functionName: 'allowance',
          args: [account, permit2],
          blockNumber,
        }),
        chain.readContract({
          address: permit2,
          abi: permitAbi,
          functionName: 'allowance',
          args: [account, token, positionManager],
          blockNumber,
        }),
      ])
      const limits: [string, string] =
        i === 0 ? [amount.toString(), '0'] : ['0', amount.toString()]
      return [
        ...(allowance >= amount
          ? []
          : [
              {
                kind: 'token' as const,
                to: token,
                label: `Approve ${symbols[i]} for Permit2`,
                amounts: limits,
                data: encodeFunctionData({
                  abi: erc20Abi,
                  functionName: 'approve',
                  args: [permit2, amount],
                }),
              },
            ]),
        ...(scoped >= amount && expiry >= deadline
          ? []
          : [
              {
                kind: 'permit' as const,
                to: permit2,
                label: `Authorize PositionManager to spend ${symbols[i]}`,
                amounts: limits,
                data: encodeFunctionData({
                  abi: permitAbi,
                  functionName: 'approve',
                  args: [token, positionManager, amount, now + 900],
                }),
              },
            ]),
      ]
    }),
  )
  return [
    ...approvals.flat(),
    {
      kind: 'mint' as const,
      to: positionManager,
      label: `Mint ${positions.length} ${positions.length === 1 ? 'position' : 'positions'}`,
      amounts: [amounts[0].toString(), amounts[1].toString()] as [
        string,
        string,
      ],
      data: mintBatch(account, positions, deadline),
    },
  ]
}

function isPool(key: Omit<typeof sepoliaKey, 'hooks'> & { hooks: Address }) {
  return (
    key.fee === sepoliaKey.fee &&
    key.tickSpacing === sepoliaKey.tickSpacing &&
    isAddressEqual(key.hooks, sepoliaKey.hooks) &&
    isAddressEqual(key.currency0, tokens[0]) &&
    isAddressEqual(key.currency1, tokens[1])
  )
}

async function readPosition(id: bigint, blockNumber: bigint, reader = chain) {
  const at = {
    address: positionManager,
    abi: positionAbi,
    args: [id] as const,
    blockNumber,
  }
  const [owner, liquidity, [key, info]] = await Promise.all([
    reader.readContract({ ...at, functionName: 'ownerOf' }),
    reader.readContract({ ...at, functionName: 'getPositionLiquidity' }),
    reader.readContract({ ...at, functionName: 'getPoolAndPositionInfo' }),
  ])
  if (!isPool(key))
    throw new WalletRefusal('The position belongs to another pool.')
  // PositionInfo packs the signed lower and upper ticks above the subscriber byte.
  const ticks: [number, number] = [
    Number(BigInt.asIntN(24, info >> 8n)),
    Number(BigInt.asIntN(24, info >> 32n)),
  ]
  return { id: id.toString(), owner, liquidity: liquidity.toString(), ticks }
}

async function readRemoval(
  ids: string[],
  account: Address,
  basis: Snapshot,
  blockNumber: bigint,
) {
  const records = await Promise.all(
    ids.map((id) => readPosition(BigInt(id), blockNumber)),
  )
  return records.map(({ id, owner, ticks, liquidity }): ReviewedPosition => {
    if (!isAddressEqual(account, owner))
      throw new WalletRefusal(
        `Only the current owner can remove position #${id}.`,
      )
    if (liquidity === '0')
      throw new WalletRefusal(`Position #${id} has no remaining liquidity.`)
    const amounts = startingAmounts(
      ticks,
      BigInt(liquidity),
      { ...basis, baseIsToken0: true },
      false,
    )
    const limits = amounts.map((amount) => ((amount * 995n) / 1000n).toString())
    return {
      id,
      ticks,
      liquidity,
      amounts: [amounts[0].toString(), amounts[1].toString()],
      limits: [limits[0], limits[1]],
    }
  })
}

type MintDesign = { basis: Snapshot; plan: Plan; study: Study }
type ReviewAction =
  { kind: 'mint'; design: MintDesign } | { kind: 'remove'; ids: string[] }

export async function reviewSepolia(account: Address, action: ReviewAction) {
  try {
    return await prepareSepoliaReview(account, action)
  } catch (error) {
    // A public RPC can return a new head before every backend can serve it.
    if (
      !(error instanceof BaseError) ||
      !error.walk(
        (cause) =>
          cause instanceof BlockNotFoundError ||
          (cause instanceof BaseError &&
            /(?:block|header) not found/i.test(cause.details)),
      )
    )
      throw error
    return prepareSepoliaReview(account, action)
  }
}

async function prepareSepoliaReview(
  account: Address,
  action: ReviewAction,
): Promise<WalletReview> {
  if (
    action.kind === 'mint' &&
    (action.design.basis.market !== 'sepolia' ||
      action.design.basis.balances !== 'account' ||
      action.design.basis.account?.toLowerCase() !== account.toLowerCase())
  ) {
    throw new WalletRefusal(
      'Compile the design using the connected Sepolia wallet balances.',
    )
  }
  const { basis, blockNumber } = await sepoliaSnapshot(
    account,
    action.kind === 'mint' && action.design.basis.baseIsToken0,
    action.kind === 'mint' && action.design.study.depth.kind !== 'none',
  )
  const observedAt = basis.observedAt
  if (!observedAt || !basis.gas || basis.feePpm !== sepoliaKey.fee)
    throw new WalletRefusal('The Sepolia pool or fee is unavailable.')
  if (Date.now() - Date.parse(observedAt) > 70_000)
    throw new WalletRefusal('The Sepolia head is stale. Try again.')
  const now = Math.floor(Date.now() / 1000)
  const expiresAt = now + 180
  let positions: ReviewedPosition[]
  let steps: Step[]
  let quote: WalletReview['quote'] = null
  if (action.kind === 'mint') {
    const { basis: previous, plan, study } = action.design
    checkFreshMint(previous, basis, study.depth)
    positions = exactPositions(plan, basis, study.reserve)
    const input = parseEther('0.0004')
    const [output, approvals] = await Promise.all([
      quoteSepolia(blockNumber, input, false),
      mintSteps(account, positions, blockNumber, now, expiresAt),
    ])
    if (output <= 0n)
      throw new WalletRefusal('The pool quote is unavailable. Try again.')
    quote = {
      input: input.toString(),
      output: output.toString(),
      zeroForOne: false,
    }
    steps = approvals
  } else {
    positions = await readRemoval(action.ids, account, basis, blockNumber)
    const [first, second] = totals(positions, 'limits')
    steps = [
      {
        kind: 'remove',
        to: positionManager,
        label: 'Remove liquidity and burn NFTs',
        amounts: [first.toString(), second.toString()],
        data: removeBatch(account, positions, expiresAt),
      },
    ]
  }
  const next = steps[0]
  const tx = { account, to: next.to, data: next.data }
  const [gasPrice, estimate, nonce, minedNonce] = await Promise.all([
    chain.getGasPrice(),
    chain.estimateGas(tx),
    chain.getTransactionCount({ address: account, blockTag: 'pending' }),
    chain.getTransactionCount({ address: account, blockTag: 'latest' }),
    chain.call(tx),
  ])
  if (nonce !== minedNonce)
    throw new WalletRefusal(
      'A wallet transaction is already pending. Check its status before proceeding.',
    )
  const gas = (estimate * 120n + 99n) / 100n
  const price = (gasPrice * 125n + 99n) / 100n
  const gasBalance = parseEther(basis.gas.amount)
  if (gas * price > gasBalance)
    throw new WalletRefusal(
      `Insufficient Sepolia ETH. This step needs up to ${formatEther(gas * price)} ETH.`,
    )
  const balances = amountsInTokenOrder(
    basis.base.raw,
    basis.quote.raw,
    basis.baseIsToken0,
  )
  const summaries = steps.map(({ kind, to, label, amounts }) => ({
    kind,
    to,
    label,
    amounts,
  }))
  const fingerprint = keccak256(
    stringToHex(
      JSON.stringify({
        account,
        sqrt: basis.sqrtPriceX96,
        fee: basis.feePpm,
        balances,
        quote,
        positions,
        summaries,
        nonce,
      }),
    ),
  )
  return {
    fingerprint,
    account,
    block: blockNumber.toString(),
    observedAt,
    sqrt: basis.sqrtPriceX96,
    spot: humanPrice(basis.sqrtPriceX96, wethBase),
    fee: basis.feePpm,
    balances,
    gasBalance: gasBalance.toString(),
    quote,
    positions,
    steps: summaries,
    next: { ...next, gas: gas.toString(), gasPrice: price.toString(), nonce },
    expiresAt,
  }
}

function transferDeltas(
  receipt: TransactionReceipt,
  account: Address,
): [string, string] {
  const transfers = parseEventLogs({
    abi: erc20Abi,
    eventName: 'Transfer',
    logs: receipt.logs,
  })
  const delta = (token: Address) =>
    transfers
      .reduce((sum, { address, args }) => {
        if (!isAddressEqual(address, token)) return sum
        return (
          sum +
          (isAddressEqual(args.to, account) ? args.value : 0n) -
          (isAddressEqual(args.from, account) ? args.value : 0n)
        )
      }, 0n)
      .toString()
  return [delta(tokens[0]), delta(tokens[1])]
}

function confirmedCurve(
  positions: Awaited<ReturnType<typeof readPosition>>[],
  balances: bigint[],
  sqrtPriceX96: bigint,
  currentTick: number,
) {
  if (!positions.length) return []
  const lower = Math.min(
    Math.max(-887272, currentTick - 2400),
    ...positions.map(({ ticks }) => ticks[0]),
  )
  const upper = Math.max(
    Math.min(887272, currentTick + 2400),
    ...positions.map(({ ticks }) => ticks[1]),
  )
  const ticks = [
    ...new Set([
      ...Array.from({ length: 121 }, (_, i) =>
        Math.round(lower + (i * (upper - lower)) / 120),
      ),
      ...positions.flatMap(({ ticks }) => ticks),
    ]),
  ]
  return [...new Set([sqrtPriceX96.toString(), ...ticks.map(sqrtAtTick)])]
    .map((sqrt) => {
      const price = humanPrice(sqrt, wethBase)
      const [usdc, weth] = positions.reduce(
        ([first, second], position) => {
          const [x, y] = startingAmounts(
            position.ticks,
            BigInt(position.liquidity),
            {
              baseIsToken0: true,
              sqrtPriceX96: sqrt,
            },
            false,
          )
          return [first + x, second + y]
        },
        [balances[0], balances[1]],
      )
      return {
        price,
        value: Number(usdc) / 1e6 + (price * Number(weth)) / 1e18,
      }
    })
    .sort((a, b) => a.price - b.price)
}

async function reconcileLiquidity(
  receipt: TransactionReceipt,
  account: Address,
  mint: boolean,
  reader = chain,
): Promise<ConfirmedWallet> {
  const blockNumber = receipt.blockNumber
  const ids = parseEventLogs({
    abi: positionAbi,
    eventName: 'Transfer',
    logs: receipt.logs,
  })
    .filter(
      ({ address, args }) =>
        isAddressEqual(address, positionManager) &&
        isAddressEqual(args.from, mint ? zeroAddress : account) &&
        isAddressEqual(args.to, mint ? account : zeroAddress),
    )
    .map(({ args }) => args.tokenId)
  if (ids.length === 0 || ids.length > 3)
    throw Error('Unexpected position count.')
  const changes = parseEventLogs({
    abi: poolAbi,
    eventName: 'ModifyLiquidity',
    logs: receipt.logs,
  }).filter(
    ({ address, args }) =>
      isAddressEqual(address, poolManager) &&
      isAddressEqual(args.sender, positionManager) &&
      args.id === sepoliaPoolId,
  )
  const [slot, balances, positions] = await Promise.all([
    reader.readContract({
      address: v4StateViewAddress,
      abi: stateView,
      functionName: 'getSlot0',
      args: [sepoliaPoolId],
      blockNumber,
    }),
    Promise.all(
      tokens.map((address) =>
        reader.readContract({
          address,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [account],
          blockNumber,
        }),
      ),
    ),
    mint
      ? Promise.all(
          ids.map(async (id) => {
            const record = await readPosition(id, blockNumber, reader)
            if (
              !isAddressEqual(record.owner, account) ||
              !changes.some(
                ({ args }) =>
                  BigInt(args.salt) === id &&
                  args.tickLower === record.ticks[0] &&
                  args.tickUpper === record.ticks[1] &&
                  args.liquidityDelta.toString() === record.liquidity,
              )
            )
              throw Error('Position reads and receipt differ.')
            return record
          }),
        )
      : [],
  ])
  if (
    !mint &&
    !ids.every((id) =>
      changes.some(
        ({ args }) => BigInt(args.salt) === id && args.liquidityDelta < 0n,
      ),
    )
  )
    throw Error('Removal receipt is incomplete.')
  return {
    block: blockNumber.toString(),
    sqrt: slot[0].toString(),
    feePaid: (receipt.gasUsed * receipt.effectiveGasPrice).toString(),
    positions: positions.map((position) => {
      const [usdc, weth] = startingAmounts(
        position.ticks,
        BigInt(position.liquidity),
        {
          sqrtPriceX96: slot[0].toString(),
          baseIsToken0: true,
        },
        false,
      )
      return {
        ...position,
        amounts: [usdc.toString(), weth.toString()],
        prices: [
          tickPrice(position.ticks[1], wethBase),
          tickPrice(position.ticks[0], wethBase),
        ],
      }
    }),
    curve: confirmedCurve(positions, balances, slot[0], slot[1]),
    burned: mint ? [] : ids.map(String),
    deltas: transferDeltas(receipt, account),
    balances: [balances[0].toString(), balances[1].toString()],
  }
}

export async function readWalletReceipt({
  account,
  hash,
  call,
}: WalletReceiptRequest) {
  if ((await chain.getChainId()) !== sepolia.id)
    throw Error('Unexpected receipt network.')
  try {
    const [receipt, transaction] = await Promise.all([
      chain.getTransactionReceipt({ hash }),
      chain.getTransaction({ hash }),
    ])
    const block = await chain.getBlock({ blockNumber: receipt.blockNumber })
    if (
      block.hash !== receipt.blockHash ||
      transaction.blockHash !== receipt.blockHash
    )
      return { status: 'pending' as const }
    if (
      !isAddressEqual(transaction.from, account) ||
      transaction.nonce !== call.nonce
    )
      throw new WalletRefusal(
        'This transaction hash does not match the account and nonce.',
      )
    if (
      !transaction.to ||
      !isAddressEqual(transaction.to, call.to) ||
      transaction.input !== call.data ||
      transaction.value !== 0n
    )
      return { status: 'replaced' as const }
    if (receipt.status !== 'success') return { status: 'failed' as const }
    if (call.kind === 'token' || call.kind === 'permit')
      return { status: 'confirmed' as const }
    const mint = call.kind === 'mint'
    try {
      return {
        status: 'reconciled' as const,
        result: await reconcileLiquidity(receipt, account, mint),
      }
    } catch {
      // The primary RPC can confirm a receipt after pruning its historical state.
      if (archive) {
        try {
          const [network, archivedBlock] = await Promise.all([
            archive.getChainId(),
            archive.getBlock({ blockNumber: receipt.blockNumber }),
          ])
          if (
            network === sepolia.id &&
            archivedBlock.hash === receipt.blockHash
          ) {
            return {
              status: 'reconciled' as const,
              result: await reconcileLiquidity(receipt, account, mint, archive),
            }
          }
        } catch {
          // Keep the verified receipt even when neither provider can reconstruct its state.
        }
      }
      return { status: 'confirmed' as const }
    }
  } catch (error) {
    if (
      error instanceof TransactionReceiptNotFoundError ||
      error instanceof TransactionNotFoundError
    )
      return { status: 'pending' as const }
    throw error
  }
}
