import assert from 'node:assert/strict'
import {
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  getAddress,
  isAddressEqual,
  parseAbi,
  parseAbiParameters,
  parseEther,
  parseEventLogs,
} from 'viem'
import type { Address, Hex } from 'viem'
import { humanPrice, startingAmounts } from '../../packages/protocol/math.ts'
import {
  sepoliaClient as chain,
  sepoliaKey,
  sepoliaPoolId,
  stateView,
  v4StateViewAddress,
} from '../../packages/protocol/pools.ts'
import {
  actionsParams,
  permit2,
  permitAbi,
  poolKeyParam,
  poolManager,
  positionManager,
  quoteSepolia,
  removeBatch,
} from '../../packages/protocol/sepolia-wallet.ts'
import type { ConfirmedWallet } from '../../packages/contracts/wallet.ts'

const router = getAddress('0x7e4f6c5e954da5c61b3423d81e2277431ac043f3')
const weth = sepoliaKey.currency1
const usdc = sepoliaKey.currency0
const input = parseEther('0.0004')
const pay = parseAbiParameters('address, uint256')
const deposit = parseAbi(['function deposit() payable'])
const routerAbi = parseAbi(['function execute(bytes,bytes[],uint256) payable'])
const swapAbi = parseAbi([
  'event Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)',
])
const wethBase = {
  base: { decimals: 18, symbol: 'WETH', raw: '0' },
  quote: { decimals: 6, symbol: 'USDC', raw: '0' },
  baseIsToken0: false,
}
const slotAt = (blockNumber: bigint) =>
  chain.readContract({
    address: v4StateViewAddress,
    abi: stateView,
    functionName: 'getSlot0',
    args: [sepoliaPoolId],
    blockNumber,
  })

function swapCall(expires: bigint) {
  return encodeFunctionData({
    abi: routerAbi,
    functionName: 'execute',
    args: [
      '0x10',
      [
        encodeAbiParameters(actionsParams, [
          '0x060c0f',
          [
            encodeAbiParameters(
              parseAbiParameters(
                `(${poolKeyParam} poolKey, bool zeroForOne, uint128 amountIn, uint128 amountOutMinimum, uint256 minHopPriceX36, bytes hookData)`,
              ),
              [
                {
                  poolKey: sepoliaKey,
                  zeroForOne: false,
                  amountIn: input,
                  amountOutMinimum: 1n,
                  minHopPriceX36: 0n,
                  hookData: '0x',
                },
              ],
            ),
            encodeAbiParameters(pay, [weth, input]),
            encodeAbiParameters(pay, [usdc, 1n]),
          ],
        ]),
      ],
      expires,
    ],
  })
}

export async function recordSepoliaWalk(
  beforeBlock: bigint,
  mint: ConfirmedWallet,
  trader: `0x${string}`,
) {
  const afterBlock = BigInt(mint.block)
  const [before, after] = await Promise.all([
    slotAt(beforeBlock),
    slotAt(afterBlock),
  ])
  assert.deepEqual(
    before,
    after,
    'Starting pool price, tick or fees drifted across mint.',
  )
  assert.equal(before[2], 0)
  assert.equal(before[3], sepoliaKey.fee)
  const totalSteps = 4
  async function observe(blockNumber: bigint, steps: number, withdraw = false) {
    const [block, quote] = await Promise.all([
      chain.getBlock({ blockNumber }),
      quoteSepolia(blockNumber, input, false),
    ])
    const expires = block.timestamp + 3600n
    const budget = input * BigInt(steps)
    // A distinct trader is funded only inside the EVM simulation.
    const calls: {
      account: Address
      to: Address
      data: Hex
      value?: bigint
    }[] = [
      {
        account: trader,
        to: weth,
        value: budget,
        data: encodeFunctionData({ abi: deposit, functionName: 'deposit' }),
      },
      {
        account: trader,
        to: weth,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: 'approve',
          args: [permit2, budget],
        }),
      },
      {
        account: trader,
        to: permit2,
        data: encodeFunctionData({
          abi: permitAbi,
          functionName: 'approve',
          args: [weth, router, budget, Number(expires)],
        }),
      },
      ...Array.from({ length: steps }, () => ({
        account: trader,
        to: router,
        data: swapCall(expires),
      })),
    ]
    const owner = mint.positions[0].owner
    if (withdraw) {
      calls.push({
        account: owner,
        to: positionManager,
        data: removeBatch(
          owner,
          mint.positions.map((position) => ({
            ...position,
            limits: ['0', '0'],
          })),
          Number(expires),
        ),
      })
    }
    const [simulation] = await chain.simulateBlocks({
      blockNumber,
      blocks: [
        {
          stateOverrides: [{ address: trader, balance: parseEther('0.01') }],
          calls,
        },
      ],
    })
    assert.ok(simulation)
    for (const call of simulation.calls) {
      if (call.status === 'failure') throw call.error
    }
    const swaps = simulation.calls.slice(3, 3 + steps).map(({ logs }) => {
      const swap = parseEventLogs({
        abi: swapAbi,
        eventName: 'Swap',
        logs: logs ?? [],
      }).find(
        ({ address, args }) =>
          isAddressEqual(address, poolManager) && args.id === sepoliaPoolId,
      )
      assert.ok(swap, 'Expected a controlled V4 pool swap event.')
      assert.equal(swap.args.amount1, -input)
      assert.equal(swap.args.fee, sepoliaKey.fee)
      return swap.args
    })
    assert.equal(swaps[0].amount0, quote, 'Swap and Quoter outputs differ.')
    const transfers = withdraw
      ? parseEventLogs({
          abi: erc20Abi,
          eventName: 'Transfer',
          logs: simulation.calls[3 + steps].logs ?? [],
        }).filter(({ args }) => isAddressEqual(args.to, owner))
      : []
    const received = (token: Address) =>
      transfers
        .filter(({ address }) => isAddressEqual(address, token))
        .reduce((sum, { args }) => sum + args.value, 0n)
    return {
      quote,
      swaps,
      receivedUSDC: received(usdc),
      receivedWETH: received(weth),
    }
  }
  const [baseline, deployed] = await Promise.all([
    observe(beforeBlock, 1),
    observe(afterBlock, totalSteps, true),
  ])
  const spot = humanPrice(before[0], wethBase)
  const final = deployed.swaps.at(-1)
  assert.ok(
    final &&
      final.tick >= Math.max(...mint.positions.map(({ ticks }) => ticks[1])),
    'The price walk did not cross both deployed ranges.',
  )
  let previous = after[0]
  const previousTick = after[1]
  const expectedTickLiquidity = (tick: number) =>
    mint.positions.reduce(
      (sum, position) =>
        sum +
        (position.ticks[0] <= tick && tick < position.ticks[1]
          ? BigInt(position.liquidity)
          : 0n),
      0n,
    )
  const tickSpacing = sepoliaKey.tickSpacing
  const tickCoverage = await Promise.all([
    chain.readContract({
      address: v4StateViewAddress,
      abi: stateView,
      functionName: 'getLiquidity',
      args: [sepoliaPoolId],
      blockNumber: beforeBlock,
    }),
    Promise.all(
      Array.from(
        {
          length:
            Math.floor(final.tick / tickSpacing) -
            Math.floor(previousTick / tickSpacing),
        },
        (_, i) =>
          (Math.floor(previousTick / tickSpacing) + i + 1) * tickSpacing,
      ).map(async (tick) => {
        const [, net] = await chain.readContract({
          address: v4StateViewAddress,
          abi: stateView,
          functionName: 'getTickLiquidity',
          args: [sepoliaPoolId, tick],
          blockNumber: beforeBlock,
        })
        return { tick, net }
      }),
    ),
  ])
  const observed = deployed.swaps.map((swap) => {
    const [initial, nets] = tickCoverage
    const observedContribution =
      swap.liquidity -
      initial -
      nets
        .filter(({ tick }) => tick <= swap.tick)
        .reduce((sum, { net }) => sum + net, 0n)
    assert.equal(observedContribution, expectedTickLiquidity(swap.tick))
    const inventories = mint.positions.map(({ id, ticks, liquidity }) => {
      const units = BigInt(liquidity)
      const [a, b] = startingAmounts(
        ticks,
        units,
        { sqrtPriceX96: previous.toString(), baseIsToken0: true },
        false,
      )
      const [x, y] = startingAmounts(
        ticks,
        units,
        { sqrtPriceX96: swap.sqrtPriceX96.toString(), baseIsToken0: true },
        false,
      )
      return {
        id,
        principalUSDC: formatUnits(x, 6),
        principalWETH: formatUnits(y, 18),
        usdcReleased: formatUnits(a - x, 6),
        wethAcquired: formatUnits(y - b, 18),
      }
    })
    previous = swap.sqrtPriceX96
    return {
      tick: swap.tick,
      terminalPrice: humanPrice(swap.sqrtPriceX96, wethBase),
      poolLiquidity: String(swap.liquidity),
      observedContribution: String(observedContribution),
      inventories,
    }
  })
  const [usdcPrincipal, wethPrincipal] = mint.positions.reduce(
    ([usdcTotal, wethTotal], position) => {
      const [usdc, weth] = startingAmounts(
        position.ticks,
        BigInt(position.liquidity),
        { sqrtPriceX96: final.sqrtPriceX96.toString(), baseIsToken0: true },
        false,
      )
      return [usdcTotal + usdc, wethTotal + weth]
    },
    [0n, 0n],
  )
  assert.equal(
    deployed.receivedUSDC,
    usdcPrincipal,
    'Simulated USDC settlement differs from principal.',
  )
  assert.ok(
    deployed.receivedWETH >= wethPrincipal,
    'Simulated WETH settlement did not cover principal.',
  )
  const terminalBefore = humanPrice(baseline.swaps[0].sqrtPriceX96, wethBase)
  const terminalAfter = humanPrice(deployed.swaps[0].sqrtPriceX96, wethBase)
  console.log(
    'Controlled Sepolia evidence',
    JSON.stringify({
      beforeBlock: String(beforeBlock),
      afterBlock: String(afterBlock),
      pool: sepoliaPoolId,
      feePpm: before[3],
      protocolFee: before[2],
      direction: 'WETH to USDC',
      inputWETH: formatUnits(input, 18),
      startPriceUSDC: spot,
      startTick: before[1],
      startingPriceDrift: 0,
      quoteBeforeUSDC: formatUnits(baseline.quote, 6),
      quoteAfterUSDC: formatUnits(deployed.quote, 6),
      averageBefore:
        Number(baseline.quote) / 1e6 / Number(formatUnits(input, 18)),
      averageAfter:
        Number(deployed.quote) / 1e6 / Number(formatUnits(input, 18)),
      nominalFeePerSwapWETH: formatUnits(
        (input * BigInt(before[3])) / 1_000_000n,
        18,
      ),
      terminalBefore,
      terminalAfter,
      moveBeforePercent: (1 - terminalBefore / spot) * 100,
      moveAfterPercent: (1 - terminalAfter / spot) * 100,
      observed,
      settlement: {
        principalUSDC: formatUnits(usdcPrincipal, 6),
        principalWETH: formatUnits(wethPrincipal, 18),
        receivedUSDC: formatUnits(deployed.receivedUSDC, 6),
        receivedWETH: formatUnits(deployed.receivedWETH, 18),
        accruedWETH: formatUnits(deployed.receivedWETH - wethPrincipal, 18),
      },
    }),
  )
}
