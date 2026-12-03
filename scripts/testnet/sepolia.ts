import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import {
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  http,
  keccak256,
  parseAbi,
  parseAbiParameters,
  parseEventLogs,
  parseUnits,
  zeroAddress,
} from 'viem'
import type { Address, Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { sepolia } from 'viem/chains'

const {
  maxLiquidityForAmounts,
  SqrtPriceMath,
  TickMath,
}: typeof import('@uniswap/v3-sdk') = createRequire(import.meta.url)(
  '@uniswap/v3-sdk',
)

const manager = getAddress('0x429ba70129df741b2ca2a85bc3a2a3328e5c09b4')
const poolManager = getAddress('0xe03a1074c86cfedd5c142c4f04f1a1536e203543')
const view = getAddress('0xe1dd9c3fa50edb962e442f60dfbc432e24537e4c')
const quoter = getAddress('0x68afa8b853caa7a2d40b0f6aee5c4dbC147c8244')
const permit2 = getAddress('0x000000000022d473030f116ddee9f6b43ac78ba3')
const usdc = getAddress('0x1c7d4b196cb0c7b01d743fbc6116a902379c7238')
const weth = getAddress('0xfff9976782d46cc05630d1f6ebab18b2324d6b14')
const poolKey = {
  currency0: usdc,
  currency1: weth,
  fee: 3000,
  tickSpacing: 60,
  hooks: zeroAddress,
}
const poolKeyParam =
  '(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)'
const poolId = keccak256(
  encodeAbiParameters(parseAbiParameters(poolKeyParam), [poolKey]),
)

const stateAbi = parseAbi([
  'function getSlot0(bytes32) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
  'function getLiquidity(bytes32) view returns (uint128)',
])
const quoteAbi = parseAbi([
  'struct PoolKey {address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks;}',
  'struct QuoteParams {PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData;}',
  'function quoteExactInputSingle(QuoteParams) returns (uint256 amountOut,uint256 gasEstimate)',
])
const tokenAbi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
])
const permitAbi = parseAbi([
  'function allowance(address,address,address) view returns (uint160 amount,uint48 expiration,uint48 nonce)',
  'function approve(address,address,uint160,uint48)',
])
const posAbi = parseAbi([
  'function modifyLiquidities(bytes,uint256) payable',
  'function ownerOf(uint256) view returns (address)',
  'function getPositionLiquidity(uint256) view returns (uint128)',
  'event Transfer(address indexed from,address indexed to,uint256 indexed tokenId)',
])
const managerAbi = parseAbi([
  'event ModifyLiquidity(bytes32 indexed id,address indexed sender,int24 tickLower,int24 tickUpper,int256 liquidityDelta,bytes32 salt)',
])

// Uniswap v4 Actions.sol. Liquidity operations precede settlement or withdrawal.
const mintTwoAndSettle = '0x02020d'
const burnTwoAndTake = '0x030311'
const commands = parseAbiParameters('bytes, bytes[]')
const quoteInput = parseUnits('0.0004', 18)
const perRangeBudget = parseUnits('0.5', 6)

async function run() {
  assert.ok(
    process.argv.includes('--execute'),
    'Use --execute to run the Sepolia liquidity smoke check.',
  )
  const raw = process.env.EVM_PRIVATE_KEY?.trim().replace(/^0x/i, '')
  assert.ok(raw && /^[\da-f]{64}$/i.test(raw), 'Set EVM_PRIVATE_KEY.')
  const account = privateKeyToAccount(`0x${raw}`)
  const transport = http(
    process.env.SEPOLIA_RPC_URL ??
      'https://ethereum-sepolia-rpc.publicnode.com',
    { retryCount: 0, timeout: 12_000 },
  )
  const chain = createPublicClient({ chain: sepolia, transport })
  const wallet = createWalletClient({ account, chain: sepolia, transport })
  assert.equal(await chain.getChainId(), sepolia.id)
  for (const address of [
    manager,
    poolManager,
    view,
    quoter,
    permit2,
    usdc,
    weth,
  ]) {
    assert.ok(await chain.getCode({ address }), 'Missing contract ' + address)
  }
  const [
    slot,
    activeLiquidity,
    usdcBalance,
    ethBalance,
    existingTokenApproval,
    existingPermit,
  ] = await Promise.all([
    chain.readContract({
      address: view,
      abi: stateAbi,
      functionName: 'getSlot0',
      args: [poolId],
    }),
    chain.readContract({
      address: view,
      abi: stateAbi,
      functionName: 'getLiquidity',
      args: [poolId],
    }),
    chain.readContract({
      address: usdc,
      abi: tokenAbi,
      functionName: 'balanceOf',
      args: [account.address],
    }),
    chain.getBalance({ address: account.address }),
    chain.readContract({
      address: usdc,
      abi: tokenAbi,
      functionName: 'allowance',
      args: [account.address, permit2],
    }),
    chain.readContract({
      address: permit2,
      abi: permitAbi,
      functionName: 'allowance',
      args: [account.address, usdc, manager],
    }),
  ])
  assert.ok(
    activeLiquidity > 0n &&
      slot[0] > 0n &&
      slot[2] === 0 &&
      slot[3] === poolKey.fee,
    'Unexpected Sepolia pool state.',
  )
  assert.ok(
    usdcBalance >= perRangeBudget * 2n && ethBalance >= parseUnits('0.005', 18),
    'Insufficient Sepolia USDC or ETH.',
  )
  assert.equal(
    existingTokenApproval + existingPermit[0],
    0n,
    'Use a clean allowance state for this test.',
  )
  let remainingGasBudget = parseUnits('0.005', 18)
  async function send(label: string, to: Address, data: Hex) {
    await chain.call({ account: account.address, to, data })
    const gas =
      ((await chain.estimateGas({ account: account.address, to, data })) *
        120n) /
      100n
    const gasPrice = ((await chain.getGasPrice()) * 125n) / 100n
    const maximumFee = gas * gasPrice
    assert.ok(
      maximumFee <= remainingGasBudget,
      'Sepolia smoke gas budget exceeded.',
    )
    remainingGasBudget -= maximumFee
    const hash = await wallet.sendTransaction({ to, data, gas, gasPrice })
    console.log(label, hash)
    const receipt = await chain.waitForTransactionReceipt({
      hash,
      timeout: 90_000,
    })
    assert.equal(receipt.status, 'success', label + ' reverted.')
    return receipt
  }
  async function balances(blockNumber?: bigint) {
    return Promise.all(
      [usdc, weth].map((address) =>
        chain.readContract({
          address,
          abi: tokenAbi,
          functionName: 'balanceOf',
          args: [account.address],
          blockNumber,
        }),
      ),
    )
  }
  async function quote(blockNumber: bigint) {
    const {
      result: [output],
    } = await chain.simulateContract({
      address: quoter,
      abi: quoteAbi,
      functionName: 'quoteExactInputSingle',
      blockNumber,
      args: [
        { poolKey, zeroForOne: false, exactAmount: quoteInput, hookData: '0x' },
      ],
    })
    assert.ok(output > 0n)
    return output
  }
  const firstTick =
    (Math.floor(slot[1] / poolKey.tickSpacing) + 1) * poolKey.tickSpacing
  const positions = [firstTick, firstTick + poolKey.tickSpacing].map(
    (lower) => {
      const upper = lower + poolKey.tickSpacing
      const sqrtLower = TickMath.getSqrtRatioAtTick(lower)
      const sqrtUpper = TickMath.getSqrtRatioAtTick(upper)
      const liquidity = maxLiquidityForAmounts(
        sqrtLower,
        sqrtLower,
        sqrtUpper,
        perRangeBudget.toString(),
        '0',
        true,
      )
      const amount = BigInt(
        SqrtPriceMath.getAmount0Delta(
          sqrtLower,
          sqrtUpper,
          liquidity,
          true,
        ).toString(),
      )
      assert.ok(amount > 0n && amount <= perRangeBudget)
      return { lower, upper, liquidity: BigInt(liquidity.toString()), amount }
    },
  )
  const budget = positions.reduce((sum, position) => sum + position.amount, 0n)
  const expiry = Math.floor(Date.now() / 1000) + 900
  await send(
    'USDC approval',
    usdc,
    encodeFunctionData({
      abi: tokenAbi,
      functionName: 'approve',
      args: [permit2, budget],
    }),
  )
  await send(
    'Permit2 approval',
    permit2,
    encodeFunctionData({
      abi: permitAbi,
      functionName: 'approve',
      args: [usdc, manager, budget, expiry],
    }),
  )

  const beforeBlock = await chain.getBlockNumber({ cacheTime: 0 })
  const [freshSlot, beforeBalances, beforeQuote] = await Promise.all([
    chain.readContract({
      address: view,
      abi: stateAbi,
      functionName: 'getSlot0',
      args: [poolId],
      blockNumber: beforeBlock,
    }),
    balances(beforeBlock),
    quote(beforeBlock),
  ])
  assert.ok(
    freshSlot[1] < firstTick,
    'The pool crossed a one-sided range. Stop before minting.',
  )
  console.log(
    'Sepolia before mint',
    String(beforeBlock),
    'tick',
    freshSlot[1],
    'WETH to USDC raw',
    String(quoteInput),
    String(beforeQuote),
  )
  const mintParams = parseAbiParameters(
    poolKeyParam + ', int24, int24, uint256, uint128, uint128, address, bytes',
  )
  const pair = encodeAbiParameters(parseAbiParameters('address, address'), [
    usdc,
    weth,
  ])
  const mintData = encodeAbiParameters(commands, [
    mintTwoAndSettle,
    [
      ...positions.map(({ lower, upper, liquidity, amount }) =>
        encodeAbiParameters(mintParams, [
          poolKey,
          lower,
          upper,
          liquidity,
          amount,
          0n,
          account.address,
          '0x',
        ]),
      ),
      pair,
    ],
  ])
  const minted = await send(
    'Two-range mint',
    manager,
    encodeFunctionData({
      abi: posAbi,
      functionName: 'modifyLiquidities',
      args: [mintData, BigInt(expiry)],
    }),
  )
  const tokenIds = parseEventLogs({
    abi: posAbi,
    eventName: 'Transfer',
    logs: minted.logs,
  })
    .filter(
      ({ address, args }) =>
        address.toLowerCase() === manager.toLowerCase() &&
        args.from === zeroAddress &&
        args.to.toLowerCase() === account.address.toLowerCase(),
    )
    .map(({ args }) => args.tokenId)
  assert.equal(
    tokenIds.length,
    2,
    'Inspect the mint receipt for the position IDs.',
  )
  console.log(
    'Sepolia token IDs',
    tokenIds.map(String).join(', '),
    'block',
    String(minted.blockNumber),
  )
  try {
    const changes = parseEventLogs({
      abi: managerAbi,
      eventName: 'ModifyLiquidity',
      logs: minted.logs,
    })
    const [afterBalances, afterQuote, ...nfts] = await Promise.all([
      balances(minted.blockNumber),
      quote(minted.blockNumber),
      ...tokenIds.map(async (id) => ({
        owner: await chain.readContract({
          address: manager,
          abi: posAbi,
          functionName: 'ownerOf',
          args: [id],
          blockNumber: minted.blockNumber,
        }),
        liquidity: await chain.readContract({
          address: manager,
          abi: posAbi,
          functionName: 'getPositionLiquidity',
          args: [id],
          blockNumber: minted.blockNumber,
        }),
      })),
    ])
    for (const [index, position] of positions.entries()) {
      const id = tokenIds[index]
      assert.ok(id !== undefined)
      assert.equal(nfts[index]?.owner, account.address)
      assert.equal(nfts[index]?.liquidity, position.liquidity)
      assert.ok(
        changes.some(
          ({ address, args }) =>
            address.toLowerCase() === poolManager.toLowerCase() &&
            args.id === poolId &&
            BigInt(args.salt) === id &&
            args.tickLower === position.lower &&
            args.tickUpper === position.upper &&
            args.liquidityDelta === position.liquidity,
        ),
      )
    }
    const [beforeUsdc, beforeWeth] = beforeBalances
    const [afterUsdc, afterWeth] = afterBalances
    assert.equal(beforeUsdc - afterUsdc, budget)
    assert.equal(beforeWeth, afterWeth)
    console.log(
      'Sepolia reconciled',
      'USDC debit raw',
      String(budget),
      'WETH debit raw 0',
      'WETH to USDC raw after',
      String(afterQuote),
    )
  } finally {
    const burnParams = parseAbiParameters('uint256, uint128, uint128, bytes')
    const takeParams = parseAbiParameters('address, address, address')
    const withdraw = encodeAbiParameters(commands, [
      burnTwoAndTake,
      [
        ...tokenIds.map((id) =>
          encodeAbiParameters(burnParams, [id, 0n, 0n, '0x']),
        ),
        encodeAbiParameters(takeParams, [usdc, weth, account.address]),
      ],
    ])
    const removal = await send(
      'Two-position removal',
      manager,
      encodeFunctionData({
        abi: posAbi,
        functionName: 'modifyLiquidities',
        args: [withdraw, BigInt(Math.floor(Date.now() / 1000) + 300)],
      }),
    )
    const burns = parseEventLogs({
      abi: posAbi,
      eventName: 'Transfer',
      logs: removal.logs,
    })
      .filter(
        ({ address, args }) =>
          address.toLowerCase() === manager.toLowerCase() &&
          args.from.toLowerCase() === account.address.toLowerCase() &&
          args.to === zeroAddress,
      )
      .map(({ args }) => args.tokenId)
    assert.deepEqual(new Set(burns), new Set(tokenIds))
    const recovered = await balances(removal.blockNumber)
    console.log(
      'Sepolia balances after removal (raw USDC, WETH)',
      recovered.map(String),
    )
  }
  const [tokenAllowance, scopedAllowance] = await Promise.all([
    chain.readContract({
      address: usdc,
      abi: tokenAbi,
      functionName: 'allowance',
      args: [account.address, permit2],
    }),
    chain.readContract({
      address: permit2,
      abi: permitAbi,
      functionName: 'allowance',
      args: [account.address, usdc, manager],
    }),
  ])
  assert.equal(
    tokenAllowance + scopedAllowance[0],
    0n,
    'Inspect the leftover Sepolia allowance.',
  )
}

try {
  await run()
} catch (error) {
  console.error(
    error instanceof Error
      ? error.message.split('\n')[0]
      : 'Sepolia smoke failed.',
  )
  process.exitCode = 1
}
