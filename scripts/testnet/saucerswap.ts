import assert from 'node:assert/strict'
import {
  ContractExecuteTransaction,
  ContractId,
  Hbar,
  TokenAssociateTransaction,
  TokenId,
} from '@hiero-ledger/sdk'
import { setTimeout as delay } from 'node:timers/promises'
import {
  BaseError,
  createPublicClient,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  http,
  hexToBytes,
  isAddressEqual,
  parseAbi,
  toHex,
  zeroAddress,
} from 'viem'
import type { Hex } from 'viem'
import { hederaTestnet } from 'viem/chains'
import { z } from 'zod'
import { hederaSigner, mirrorGet } from './hedera-account.ts'

const address = (id: number) => getAddress(toHex(id, { size: 20 }))
const factory = address(1197038)
const manager = address(1308184)
const collection = address(1310436)
const whbar = address(15058)
const sauce = address(1183558)
const exchange = address(0x168)
const quoter = address(1390002)
const tokenIds = ['0.0.15058', '0.0.1183558', '0.0.1310436']
const fee = 3000
const weibarPerTinybar = 10_000_000_000n
const maximumValue = 2n * 10n ** 18n
const whbarBudget = 10_000_000n // 0.1 WHBAR, in tinybars.

const factoryAbi = parseAbi([
  'function getPool(address,address,uint24) view returns (address)',
  'function mintFee() view returns (uint256)',
])
const poolAbi = parseAbi([
  'function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)',
  'function tickSpacing() view returns (int24)',
  'function liquidity() view returns (uint128)',
])
const exchangeAbi = parseAbi([
  'function tinycentsToTinybars(uint256) view returns (uint256)',
])
const posAbi = parseAbi([
  'struct MintParams {address token0; address token1; uint24 fee; int24 tickLower; int24 tickUpper; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; address recipient; uint256 deadline;}',
  'struct DecreaseParams {uint256 tokenSN; uint128 liquidity; uint256 amount0Min; uint256 amount1Min; uint256 deadline;}',
  'struct CollectParams {uint256 tokenSN; address recipient; uint128 amount0Max; uint128 amount1Max;}',
  'function nft() view returns (address)',
  'function mint(MintParams) payable returns (uint256 tokenSN,uint128 liquidity,uint256 amount0,uint256 amount1)',
  'function positions(uint256) view returns (address token0,address token1,uint24 fee,int24 tickLower,int24 tickUpper,uint128 liquidity,uint256 feeGrowthInside0LastX128,uint256 feeGrowthInside1LastX128,uint128 tokensOwed0,uint128 tokensOwed1)',
  'function multicall(bytes[]) payable returns (bytes[])',
  'function decreaseLiquidity(DecreaseParams) payable returns (uint256,uint256)',
  'function collect(CollectParams) payable returns (uint256,uint256)',
])
const ercAbi = parseAbi([
  'function ownerOf(uint256) view returns (address)',
  'function balanceOf(address) view returns (uint256)',
])
const quoteAbi = parseAbi([
  'struct QuoteParams {address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96;}',
  'function quoteExactInputSingle(QuoteParams) returns (uint256 amountOut,uint160 sqrtPriceAfterX96,uint32 initializedTicksCrossed,uint256 gasEstimate)',
])

async function afterConsensus<T>(read: () => Promise<T>) {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      return await read()
    } catch (error) {
      if (attempt === 9) throw error
      await delay(1500)
    }
  }
  throw new Error('Mirror Node has not indexed the transaction.')
}

async function run() {
  const execute = process.argv.includes('--execute')
  assert.ok(
    execute || process.argv.includes('--preflight'),
    'Use --execute or --preflight for the SaucerSwap Testnet smoke check.',
  )
  const { account, native, id } = await hederaSigner()
  try {
    const chain = createPublicClient({
      chain: hederaTestnet,
      transport: http(
        process.env.HEDERA_RPC_URL ?? 'https://testnet.hashio.io/api',
        { retryCount: 0, timeout: 15_000 },
      ),
    })
    assert.equal(await chain.getChainId(), hederaTestnet.id)
    const pool = await chain.readContract({
      address: factory,
      abi: factoryAbi,
      functionName: 'getPool',
      args: [whbar, sauce, fee],
    })
    assert.notEqual(pool, zeroAddress)
    for (const contract of [factory, manager, collection, pool, quoter]) {
      assert.ok(
        await chain.getCode({ address: contract }),
        'Missing Testnet contract ' + contract,
      )
    }
    const [nativeBalance, onchainNft, liquidity] = await Promise.all([
      chain.getBalance({ address: account.address }),
      chain.readContract({
        address: manager,
        abi: posAbi,
        functionName: 'nft',
      }),
      chain.readContract({
        address: pool,
        abi: poolAbi,
        functionName: 'liquidity',
      }),
    ])
    assert.ok(isAddressEqual(onchainNft, collection) && liquidity > 0n)
    const relations = z.object({
      tokens: z.array(z.object({ token_id: z.string() })),
    })
    async function missingAssociations() {
      const marks = await Promise.all(
        tokenIds.map(async (tokenId) => {
          const result = await mirrorGet(
            `/accounts/${id}/tokens?token.id=${tokenId}`,
            relations,
          )
          return result.tokens.some((entry) => entry.token_id === tokenId)
            ? undefined
            : tokenId
        }),
      )
      return marks.filter((tokenId) => tokenId !== undefined)
    }
    const missing = await missingAssociations()
    if (missing.length) {
      assert.ok(execute, 'Complete token association before preflight.')
      assert.ok(
        nativeBalance >= 9n * 10n ** 18n,
        'At least 9 test HBAR is required with pending associations.',
      )
      const association = await new TokenAssociateTransaction()
        .setAccountId(id)
        .setTokenIds(missing.map((tokenId) => TokenId.fromString(tokenId)))
        .setMaxTransactionFee(new Hbar(4))
        .execute(native)
      console.log(
        'Hedera token association',
        association.transactionId.toString(),
        missing.join(', '),
      )
      await association.getReceipt(native)
      await afterConsensus(async () =>
        assert.equal((await missingAssociations()).length, 0),
      )
    }

    async function send(label: string, data: Hex, payableTinybars = 0n) {
      const submission = await new ContractExecuteTransaction()
        .setContractId(ContractId.fromString('0.0.1308184'))
        .setFunctionParameters(hexToBytes(data))
        .setPayableAmount(Hbar.fromTinybars(payableTinybars.toString()))
        .setGas(700_000)
        .setMaxTransactionFee(new Hbar(2))
        .execute(native)
      console.log(label, submission.transactionId.toString())
      await submission.getReceipt(native)
      return submission.getRecord(native)
    }
    const balances = () =>
      Promise.all([
        chain.readContract({
          address: whbar,
          abi: ercAbi,
          functionName: 'balanceOf',
          args: [account.address],
        }),
        chain.readContract({
          address: sauce,
          abi: ercAbi,
          functionName: 'balanceOf',
          args: [account.address],
        }),
      ] as const)
    const ownerOf = (serial: bigint) =>
      chain.readContract({
        address: collection,
        abi: ercAbi,
        functionName: 'ownerOf',
        args: [serial],
      })
    const position = (serial: bigint) =>
      chain.readContract({
        address: manager,
        abi: posAbi,
        functionName: 'positions',
        args: [serial],
      })
    const [[sqrtPrice, currentTick], spacing, mintFeeTinycents] =
      await Promise.all([
        chain.readContract({
          address: pool,
          abi: poolAbi,
          functionName: 'slot0',
        }),
        chain.readContract({
          address: pool,
          abi: poolAbi,
          functionName: 'tickSpacing',
        }),
        chain.readContract({
          address: factory,
          abi: factoryAbi,
          functionName: 'mintFee',
        }),
      ])
    assert.ok(sqrtPrice > 0n && spacing === 60)
    const mintFeeTinybars =
      (await chain.readContract({
        address: exchange,
        abi: exchangeAbi,
        functionName: 'tinycentsToTinybars',
        args: [mintFeeTinycents],
      })) + 1n
    const payable = mintFeeTinybars + whbarBudget
    const value = payable * weibarPerTinybar
    assert.ok(value <= maximumValue, 'Hedera payable smoke budget exceeded.')
    const lower = (Math.floor(currentTick / spacing) + 1) * spacing
    const upper = lower + spacing
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 300)
    // The position manager wraps the one-sided HBAR principal during settlement.
    const mint = encodeFunctionData({
      abi: posAbi,
      functionName: 'mint',
      args: [
        {
          token0: whbar,
          token1: sauce,
          fee,
          tickLower: lower,
          tickUpper: upper,
          amount0Desired: whbarBudget,
          amount1Desired: 0n,
          amount0Min: whbarBudget - 2n,
          amount1Min: 0n,
          recipient: account.address,
          deadline,
        },
      ],
    })
    const [beforeTokens, quote, nativeBefore, simulation] = await Promise.all([
      balances(),
      chain.simulateContract({
        address: quoter,
        abi: quoteAbi,
        functionName: 'quoteExactInputSingle',
        args: [
          {
            tokenIn: whbar,
            tokenOut: sauce,
            amountIn: 100_000_000n,
            fee,
            sqrtPriceLimitX96: 0n,
          },
        ],
      }),
      chain.getBalance({ address: account.address }),
      chain
        .call({ account: account.address, to: manager, data: mint, value })
        .catch(async (error: unknown) => {
          if (
            !(error instanceof BaseError) ||
            !error.details?.includes('INVALID_NFT_ID')
          )
            throw error
          // Verify the pinned deployment's _nextSN (slot 3) against HTS before
          // the bounded native Testnet probe. Other simulation failures stop here.
          const [counter, latest] = await Promise.all([
            chain.getStorageAt({
              address: manager,
              slot: toHex(3, { size: 32 }),
            }),
            mirrorGet(
              '/tokens/0.0.1310436/nfts?limit=1&order=desc',
              z.object({
                nfts: z
                  .array(z.object({ serial_number: z.int().positive() }))
                  .length(1),
              }),
            ),
          ])
          assert.ok(counter && latest.nfts[0])
          assert.equal(
            BigInt(counter),
            BigInt(latest.nfts[0].serial_number) + 1n,
          )
          console.log(
            'Hedera relay returned INVALID_NFT_ID; manager and HTS serials agree',
            String(BigInt(counter)),
          )
          return undefined
        }),
    ])
    assert.ok(quote.result[0] > 0n)
    assert.ok(
      nativeBefore >= value + 4n * 10n ** 18n,
      'Insufficient HBAR for principal, mint and withdrawal.',
    )
    if (simulation?.data) {
      const [, liquidity, amount0, amount1] = decodeFunctionResult({
        abi: posAbi,
        functionName: 'mint',
        data: simulation.data,
      })
      assert.ok(liquidity > 0n && amount0 <= whbarBudget && amount1 === 0n)
    }
    console.log(
      'Hedera V2 preflight',
      'ticks',
      lower,
      upper,
      'mint fee tinybars',
      String(mintFeeTinybars),
      '1 WHBAR quote raw SAUCE',
      String(quote.result[0]),
    )
    if (!execute) return

    const receipt = await send('Hedera V2 mint', mint, payable)
    assert.ok(
      receipt.contractFunctionResult,
      'Inspect the mint record for its position serial.',
    )
    const [tokenSN, mintedLiquidity, amount0, amount1] = decodeFunctionResult({
      abi: posAbi,
      functionName: 'mint',
      data: toHex(receipt.contractFunctionResult.bytes),
    })
    console.log('Hedera V2 serial', String(tokenSN))
    const actual = await afterConsensus(async () => {
      const owner = await ownerOf(tokenSN)
      const canonical = getAddress(
        toHex(BigInt(id.num.toString()), { size: 20 }),
      )
      assert.ok(
        isAddressEqual(owner, account.address) ||
          isAddressEqual(owner, canonical),
      )
      return position(tokenSN)
    })
    try {
      assert.ok(
        isAddressEqual(actual[0], whbar) &&
          isAddressEqual(actual[1], sauce) &&
          actual[2] === fee,
      )
      assert.equal(actual[3], lower)
      assert.equal(actual[4], upper)
      assert.equal(actual[5], mintedLiquidity)
      assert.ok(amount0 >= whbarBudget - 2n && amount0 <= whbarBudget)
      assert.equal(amount1, 0n)
      const [tokenBalances, nativeAfter] = await Promise.all([
        balances(),
        chain.getBalance({ address: account.address }),
      ])
      assert.deepEqual(tokenBalances, beforeTokens)
      const networkFee = BigInt(receipt.transactionFee.toTinybars().toString())
      console.log(
        'Hedera V2 mint reconciled',
        'raw liquidity',
        String(actual[5]),
        'raw WHBAR wrapped',
        String(amount0),
        'native wallet debit tinybars',
        String((nativeBefore - nativeAfter) / weibarPerTinybar),
        'network fee tinybars',
        String(networkFee),
      )
      assert.equal(
        nativeBefore - nativeAfter,
        value + networkFee * weibarPerTinybar,
      )
    } finally {
      const collectMax = (1n << 128n) - 1n
      const withdrawal = [
        encodeFunctionData({
          abi: posAbi,
          functionName: 'decreaseLiquidity',
          args: [
            {
              tokenSN,
              liquidity: actual[5],
              amount0Min: 0n,
              amount1Min: 0n,
              deadline: BigInt(Math.floor(Date.now() / 1000) + 300),
            },
          ],
        }),
        encodeFunctionData({
          abi: posAbi,
          functionName: 'collect',
          args: [
            {
              tokenSN,
              recipient: account.address,
              amount0Max: collectMax,
              amount1Max: collectMax,
            },
          ],
        }),
      ]
      const withdrawalData = encodeFunctionData({
        abi: posAbi,
        functionName: 'multicall',
        args: [withdrawal],
      })
      await chain.call({
        account: account.address,
        to: manager,
        data: withdrawalData,
      })
      const removal = await send('Hedera V2 withdrawal', withdrawalData)
      assert.ok(removal.contractFunctionResult)
      const payout = decodeFunctionResult({
        abi: posAbi,
        functionName: 'multicall',
        data: toHex(removal.contractFunctionResult.bytes),
      })[1]
      assert.ok(payout)
      const [collected0, collected1] = decodeFunctionResult({
        abi: posAbi,
        functionName: 'collect',
        data: payout,
      })
      await afterConsensus(async () => {
        const finalPosition = await position(tokenSN)
        assert.deepEqual(
          [finalPosition[5], finalPosition[8], finalPosition[9]],
          [0n, 0n, 0n],
        )
        assert.deepEqual(await balances(), [
          beforeTokens[0] + collected0,
          beforeTokens[1] + collected1,
        ])
      })
      console.log(
        'Hedera V2 withdrawal verified',
        'empty position',
        String(tokenSN),
        'raw balances',
        (await balances()).map(String),
      )
    }
  } finally {
    native.close()
  }
}

try {
  await run()
} catch (error) {
  if (error instanceof BaseError && error.details) console.error(error.details)
  console.error(
    error instanceof Error
      ? error.message.split('\n')[0]
      : 'Hedera liquidity smoke failed.',
  )
  process.exitCode = 1
}
