import {
  AccountAllowanceApproveTransaction,
  AccountId,
  Client,
  ContractExecuteTransaction,
  ContractId,
  Hbar,
  PrivateKey,
  TopicMessageSubmitTransaction,
  TransactionId,
} from '@hiero-ledger/sdk'
import type { Transaction } from '@hiero-ledger/sdk'
import {
  BaseError,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  hexToBytes,
  isAddressEqual,
  parseAbi,
  toHex,
  zeroAddress,
} from 'viem'
import type { Address, Hex } from 'viem'
import { z } from 'zod'
import { evmAddress, hederaId } from '../contracts/agent.ts'
import type { AgentInfo, AgentPosition, AgentStep } from '../contracts/agent.ts'
import { position } from '../contracts/compile.ts'
import type { Snapshot } from '../contracts/compile.ts'
import { startingAmounts } from './math.ts'
import {
  hbar,
  hederaAddress,
  liveSnapshot,
  sauce,
  saucerFactory,
  saucerFactoryAddress,
  whbar,
} from './pools.ts'

export const managerId = '0.0.1308184'
const collectionId = '0.0.1310436'
const manager = hederaAddress(1308184)
const collection = hederaAddress(1310436)
const tokenIds = ['0.0.15058', '0.0.1183558'] as const
export const feeTier = 3000
const gasLimit = 700_000
const weibarPerTinybar = 10_000_000_000n
export const feeCaps = {
  approve: 200_000_000n,
  decision: 1_000_000n,
  outcome: 1_000_000n,
  mint: 140_000_000n,
  remove: 140_000_000n,
}
const ledgerApi = 'https://testnet.mirrornode.hedera.com/api/v1'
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
  'function allowance(address,address) view returns (uint256)',
])
const exchangeAbi = parseAbi([
  'function tinycentsToTinybars(uint256) view returns (uint256)',
])
const bytes = z.custom<Hex>(
  (value) => typeof value === 'string' && /^0x(?:[\da-f]{2})*$/i.test(value),
)

export class AgentRefusal extends Error {}

async function mirror<T>(
  path: string,
  schema: z.ZodType<T>,
): Promise<T | undefined> {
  const response = await fetch(ledgerApi + path, {
    signal: AbortSignal.timeout(6500),
  })
  if (response.status === 404) return
  if (!response.ok) throw Error('Hedera Mirror Node unavailable.')
  return schema.parse(await response.json())
}

const raw = z.string().regex(/^\d+$/)
const rawPair = z.tuple([raw, raw])
type Prepared = { transaction: Transaction; target: string }
export const agentTransaction = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('decision'), message: z.string() }),
  z.object({ kind: z.literal('outcome'), message: z.string() }),
  z.object({ kind: z.literal('approve'), amounts: rawPair }),
  z.object({
    kind: z.literal('mint'),
    position,
    maximum: rawPair,
    minimum: rawPair,
    deadline: z.int(),
    protocolFee: raw,
  }),
  z.object({
    kind: z.literal('remove'),
    serial: raw,
    liquidity: raw,
    minimum: rawPair,
    deadline: z.int(),
  }),
])
export type AgentTransaction = z.infer<typeof agentTransaction>

const networkRecord = z.object({
  nonce: z.int().nonnegative(),
  result: z.string(),
  charged_tx_fee: z.int().nonnegative(),
  consensus_timestamp: z.string(),
  token_transfers: z.array(
    z.object({ token_id: hederaId, account: z.string(), amount: z.int() }),
  ),
  nft_transfers: z.array(
    z.object({
      token_id: hederaId,
      receiver_account_id: z.string().nullable(),
      serial_number: z.int().positive(),
    }),
  ),
})
const callResult = z.object({
  call_result: bytes,
  to: evmAddress,
  from: evmAddress,
  result: z.literal('SUCCESS'),
})

export async function createHederaAgent(
  config: Omit<AgentInfo, 'address'>,
  secret: string,
) {
  const account = AccountId.fromString(config.account)
  const key = PrivateKey.fromStringECDSA(secret)
  const canonical = getAddress(
    toHex(BigInt(account.num.toString()), { size: 20 }),
  )
  const alias = getAddress(
    '0x' + key.publicKey.toEvmAddress().replace(/^0x/, ''),
  )
  const owner = (address: Address) =>
    isAddressEqual(address, alias) || isAddressEqual(address, canonical)
  const native = Client.forTestnet().setOperator(account, key)
  native.setRequestTimeout(12_000)
  native.setMaxAttempts(1)
  const identity: AgentInfo = { ...config, address: alias }

  async function verify() {
    const [chain, mapping, nft, pool] = await Promise.all([
      hbar.getChainId(),
      mirror(
        '/accounts/' + alias,
        z.object({
          account: hederaId,
          evm_address: evmAddress,
          deleted: z.boolean(),
          key: z.object({ key: z.string() }),
        }),
      ),
      hbar.readContract({ address: manager, abi: posAbi, functionName: 'nft' }),
      hbar.readContract({
        address: saucerFactoryAddress,
        abi: saucerFactory,
        functionName: 'getPool',
        args: [whbar, sauce, feeTier],
      }),
    ])
    if (
      chain !== 296 ||
      !mapping ||
      mapping.deleted ||
      mapping.account !== identity.account ||
      !isAddressEqual(mapping.evm_address, alias) ||
      mapping.key.key.toLowerCase() !==
        key.publicKey.toStringRaw().toLowerCase() ||
      !isAddressEqual(nft, collection) ||
      pool === zeroAddress
    )
      throw new AgentRefusal(
        'The operator or SaucerSwap Testnet deployment could not be verified.',
      )
  }

  async function verifyTopic() {
    const topic = await mirror(
      '/topics/' + identity.topic,
      z.object({
        deleted: z.boolean(),
        submit_key: z.object({ key: z.string() }).nullable(),
        custom_fees: z.object({ fixed_fees: z.array(z.unknown()) }),
      }),
    )
    if (
      !topic ||
      topic.deleted ||
      topic.custom_fees.fixed_fees.length ||
      topic.submit_key?.key.toLowerCase() !==
        key.publicKey.toStringRaw().toLowerCase()
    )
      throw new AgentRefusal(
        'The restricted HCS topic or its fee schedule could not be verified.',
      )
  }

  async function verifyAssociations() {
    await Promise.all(
      [...tokenIds, collectionId].map(async (id) => {
        const entry = await mirror(
          '/accounts/' + identity.account + '/tokens?token.id=' + id,
          z.object({
            tokens: z.array(
              z.object({
                token_id: hederaId,
                freeze_status: z.string(),
                kyc_status: z.string(),
              }),
            ),
          }),
        )
        if (
          !entry?.tokens.some(
            (token) =>
              token.token_id === id &&
              token.freeze_status !== 'FROZEN' &&
              token.kyc_status !== 'REVOKED',
          )
        )
          throw new AgentRefusal(
            'Associate WHBAR, SAUCE and the V2 position NFT before authorizing execution.',
          )
      }),
    )
  }

  const snapshot = (invert: boolean) => liveSnapshot('hedera', alias, invert)
  const gasBalance = async () => {
    const wei = await hbar.getBalance({ address: alias })
    if (wei % weibarPerTinybar) throw Error('Unexpected HBAR denomination.')
    return wei / weibarPerTinybar
  }

  async function funding() {
    const [allowance0, allowance1, fee, balance] = await Promise.all([
      hbar.readContract({
        address: whbar,
        abi: ercAbi,
        functionName: 'allowance',
        args: [alias, manager],
      }),
      hbar.readContract({
        address: sauce,
        abi: ercAbi,
        functionName: 'allowance',
        args: [alias, manager],
      }),
      hbar.readContract({
        address: saucerFactoryAddress,
        abi: saucerFactory,
        functionName: 'mintFee',
      }),
      gasBalance(),
    ])
    const protocolFee =
      fee === 0n
        ? 0n
        : 1n +
          (await hbar.readContract({
            address: hederaAddress(0x168),
            abi: exchangeAbi,
            functionName: 'tinycentsToTinybars',
            args: [fee],
          }))
    return {
      allowances: [allowance0, allowance1] as const,
      protocolFee,
      gas: balance,
    }
  }

  async function readPosition(serial: string) {
    const [holder, data] = await Promise.all([
      hbar.readContract({
        address: collection,
        abi: ercAbi,
        functionName: 'ownerOf',
        args: [BigInt(serial)],
      }),
      hbar.readContract({
        address: manager,
        abi: posAbi,
        functionName: 'positions',
        args: [BigInt(serial)],
      }),
    ])
    if (
      !owner(holder) ||
      !isAddressEqual(data[0], whbar) ||
      !isAddressEqual(data[1], sauce) ||
      data[2] !== feeTier
    )
      throw new AgentRefusal(
        'The position is outside the operator account or allowed pool.',
      )
    return {
      ticks: [data[3], data[4]] as [number, number],
      liquidity: data[5],
      owed: [data[8], data[9]],
    }
  }

  async function verifyRelayMint() {
    // The relay can simulate against a synthetic NFT serial. Match the verified
    // deployment's next serial and HTS collection before allowing this fallback.
    const [counter, latest] = await Promise.all([
      hbar.getStorageAt({ address: manager, slot: toHex(3, { size: 32 }) }),
      mirror(
        '/tokens/' + collectionId + '/nfts?limit=1&order=desc',
        z.object({
          nfts: z
            .array(z.object({ serial_number: z.int().positive() }))
            .length(1),
        }),
      ),
    ])
    if (
      !counter ||
      !latest?.nfts[0] ||
      BigInt(counter) !== BigInt(latest.nfts[0].serial_number) + 1n
    )
      throw new AgentRefusal(
        'The V2 manager and HTS NFT serials disagree. Retry after indexing.',
      )
  }

  async function prepare(intent: AgentTransaction): Promise<Prepared> {
    if (intent.kind === 'decision' || intent.kind === 'outcome') {
      await verifyTopic()
      if (Buffer.byteLength(intent.message) > 1024)
        throw Error('HCS message is too large.')
      return {
        target: identity.topic,
        transaction: new TopicMessageSubmitTransaction()
          .setTopicId(identity.topic)
          .setMaxChunks(1)
          .setMessage(intent.message),
      }
    }
    if (intent.kind === 'approve') {
      const transaction = new AccountAllowanceApproveTransaction()
      intent.amounts.forEach((amount, i) => {
        const token = tokenIds[i]
        if (token && BigInt(amount) > 0n)
          transaction.approveTokenAllowance(
            token,
            account,
            managerId,
            BigInt(amount),
          )
      })
      return { transaction, target: managerId }
    }
    let data: Hex
    let value = 0n
    if (intent.kind === 'mint') {
      value = BigInt(intent.protocolFee)
      data = encodeFunctionData({
        abi: posAbi,
        functionName: 'mint',
        args: [
          {
            token0: whbar,
            token1: sauce,
            fee: feeTier,
            tickLower: intent.position.ticks[0],
            tickUpper: intent.position.ticks[1],
            amount0Desired: BigInt(intent.maximum[0]),
            amount1Desired: BigInt(intent.maximum[1]),
            amount0Min: BigInt(intent.minimum[0]),
            amount1Min: BigInt(intent.minimum[1]),
            recipient: alias,
            deadline: BigInt(intent.deadline),
          },
        ],
      })
      try {
        const simulation = await hbar.call({
          account: alias,
          to: manager,
          data,
          value: value * weibarPerTinybar,
        })
        if (!simulation.data) throw Error('No V2 simulation result.')
        const [, liquidity, amount0, amount1] = decodeFunctionResult({
          abi: posAbi,
          functionName: 'mint',
          data: simulation.data,
        })
        if (
          liquidity !== BigInt(intent.position.liquidityRaw) ||
          amount0 !== BigInt(intent.minimum[0]) ||
          amount1 !== BigInt(intent.minimum[1])
        )
          throw new AgentRefusal(
            'The simulated mint differs from the validated plan.',
          )
      } catch (error) {
        if (
          !(error instanceof BaseError) ||
          !error.details?.includes('INVALID_NFT_ID')
        )
          throw error
        await verifyRelayMint()
      }
    } else if (intent.kind === 'remove') {
      const decrease = encodeFunctionData({
        abi: posAbi,
        functionName: 'decreaseLiquidity',
        args: [
          {
            tokenSN: BigInt(intent.serial),
            liquidity: BigInt(intent.liquidity),
            amount0Min: BigInt(intent.minimum[0]),
            amount1Min: BigInt(intent.minimum[1]),
            deadline: BigInt(intent.deadline),
          },
        ],
      })
      const max = (1n << 128n) - 1n
      const collect = encodeFunctionData({
        abi: posAbi,
        functionName: 'collect',
        args: [
          {
            tokenSN: BigInt(intent.serial),
            recipient: alias,
            amount0Max: max,
            amount1Max: max,
          },
        ],
      })
      data = encodeFunctionData({
        abi: posAbi,
        functionName: 'multicall',
        args: [[decrease, collect]],
      })
      const result = await hbar.call({ account: alias, to: manager, data })
      if (!result.data)
        throw new AgentRefusal('Removal simulation returned no result.')
    } else {
      throw Error('Unsupported Hedera operation.')
    }
    return {
      target: managerId,
      transaction: new ContractExecuteTransaction()
        .setContractId(ContractId.fromString(managerId))
        .setFunctionParameters(hexToBytes(data))
        .setPayableAmount(Hbar.fromTinybars(value.toString()))
        .setGas(gasLimit),
    }
  }

  function identify() {
    const tx = TransactionId.generate(account)
    const timestamp = tx.validStart
    if (!timestamp) throw Error('Missing Hedera transaction timestamp.')
    return {
      tx,
      id:
        identity.account +
        '-' +
        timestamp.seconds +
        '-' +
        timestamp.nanos.toString().padStart(9, '0'),
    }
  }

  async function broadcast(prepared: Prepared, tx: TransactionId, fee: bigint) {
    await prepared.transaction
      .setTransactionId(tx)
      .setTransactionValidDuration(30)
      .setRegenerateTransactionId(false)
      .setMaxTransactionFee(Hbar.fromTinybars(fee.toString()))
      .execute(native)
  }

  async function reconcile(
    step: AgentStep,
    intent: AgentTransaction,
  ): Promise<AgentStep | undefined> {
    const record = await mirror(
      '/transactions/' + step.id,
      z.object({ transactions: z.array(networkRecord) }),
    )
    const primary = record?.transactions.find(
      (tx) => tx.nonce === 0 && tx.result !== 'DUPLICATE_TRANSACTION',
    )
    if (!record || !primary) return
    const observedFee = String(primary.charged_tx_fee)
    if (primary.result !== 'SUCCESS')
      return { ...step, observedFee, state: 'failed', failure: primary.result }
    const result: AgentStep = { ...step, observedFee, state: 'confirmed' }
    if (intent.kind === 'approve') return result

    if (intent.kind === 'decision' || intent.kind === 'outcome') {
      const messageSchema = z.object({
        topic_id: hederaId,
        sequence_number: z.int().positive(),
        consensus_timestamp: z.string(),
        message: z.string(),
      })
      const path = '/topics/' + identity.topic + '/messages/'
      const entry = await mirror(
        '/topics/messages/' + primary.consensus_timestamp,
        messageSchema,
      )
      if (!entry) return
      const check = await mirror(path + entry.sequence_number, messageSchema)
      if (
        !check ||
        check.topic_id !== identity.topic ||
        check.sequence_number !== entry.sequence_number ||
        check.consensus_timestamp !== primary.consensus_timestamp ||
        Buffer.from(check.message, 'base64').toString() !== intent.message
      )
        throw Error('HCS message evidence does not match the submitted record.')
      return {
        ...result,
        audit: {
          topic: identity.topic,
          sequence: String(entry.sequence_number),
          timestamp: check.consensus_timestamp,
        },
      }
    }

    const contract = await mirror('/contracts/results/' + step.id, callResult)
    if (
      !contract ||
      !owner(contract.from) ||
      !isAddressEqual(manager, contract.to)
    )
      return
    const debits = tokenIds.map(
      (id) =>
        -record.transactions
          .flatMap((tx) => tx.token_transfers)
          .filter(
            (transfer) =>
              transfer.account === identity.account && transfer.token_id === id,
          )
          .reduce((sum, entry) => sum + BigInt(entry.amount), 0n),
    )
    if (intent.kind === 'mint') {
      const [serial, liquidity, a, b] = decodeFunctionResult({
        abi: posAbi,
        functionName: 'mint',
        data: contract.call_result,
      })
      if (
        !record.transactions.some((tx) =>
          tx.nft_transfers.some(
            (entry) =>
              entry.receiver_account_id === identity.account &&
              entry.token_id === collectionId &&
              BigInt(entry.serial_number) === serial,
          ),
        )
      )
        return
      const owned = await readPosition(serial.toString())
      if (
        owned.liquidity !== liquidity ||
        owned.ticks.some((tick, i) => tick !== intent.position.ticks[i])
      )
        return
      const position: AgentPosition = {
        serial: serial.toString(),
        owner: identity.account,
        ticks: owned.ticks,
        liquidity: liquidity.toString(),
        amounts: [a.toString(), b.toString()],
        debits: [String(debits[0]), String(debits[1])],
      }
      return { ...result, position }
    }
    if (intent.kind !== 'remove') return
    const collected = decodeFunctionResult({
      abi: posAbi,
      functionName: 'multicall',
      data: contract.call_result,
    })[1]
    if (!collected) return
    const [a, b] = decodeFunctionResult({
      abi: posAbi,
      functionName: 'collect',
      data: collected,
    })
    const owned = await readPosition(intent.serial)
    if (
      owned.liquidity ||
      owned.owed.some(Boolean) ||
      debits[0] !== -a ||
      debits[1] !== -b
    )
      return
    return { ...result, collected: [a.toString(), b.toString()] }
  }

  try {
    await verify()
    return {
      identity,
      verify,
      verifyAssociations,
      verifyTopic,
      snapshot,
      funding,
      gasBalance,
      prepare,
      identify,
      broadcast,
      reconcile,
      readPosition,
      close: () => native.close(),
    }
  } catch (error) {
    native.close()
    throw error
  }
}

export type HederaAgent = Awaited<ReturnType<typeof createHederaAgent>>

export function removalMinimum(
  current: Pick<Snapshot, 'sqrtPriceX96'>,
  position: Awaited<ReturnType<HederaAgent['readPosition']>>,
) {
  const amounts = startingAmounts(
    position.ticks,
    position.liquidity,
    { ...current, baseIsToken0: true },
    false,
  )
  // Ceiling on allowed rounding loss avoids silently accepting less than 99.5%.
  return amounts.map((value) => (value * 995n + 999n) / 1000n)
}
