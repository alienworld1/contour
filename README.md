# Contour

Give your liquidity shape.

Contour is a payoff-first concentrated-liquidity studio and multi-agent liquidity compiler for Uniswap v4 (Ethereum Sepolia) and SaucerSwap V2 (Hedera Testnet).

Instead of guessing tick boundaries by hand, you shape target portfolio payoffs across price, lock hard quote reserves, pin required checkpoints, and set swap-impact bounds. A deterministic Python and SciPy optimizer compiles the exact integer tick ranges and token amounts from the balances in your wallet.

- **Live Studio**: https://contour-studio-oceq.onrender.com
- **Benchmarks & On-Chain Verification**: [apps/studio/public/evidence/index.html](apps/studio/public/evidence/index.html) (`/evidence/index.html`)
- **Uniswap v4 Developer Feedback**: [FEEDBACK.md](FEEDBACK.md) · [Uniswap Hackathon Feedback Form](https://developers.uniswap.org/hackathon-feedback)

## How It Works

```mermaid
flowchart LR
  UI["Studio Canvas (React + SVG)"] -->|CompileRequest| API["Fastify Server (apps/server)"]
  API -->|HTTP POST| COMP["Deterministic Compiler (Python + SciPy HiGHS)"]
  API -->|Live Pool Reads| SEP["Sepolia RPC (StateView + V4Quoter)"]
  API -->|Live Pool + HBAR Rate| HED["Hedera Testnet (SaucerSwap V2 + 0x168)"]
  API -->|Committee Run| GEM["Gemini CFO & Market Maker Agents"]
  GEM -->|Tool Calls| COMP
  UI -->|Browser Wallet| PM["Uniswap v4 PositionManager + Permit2"]
  API -->|Authorized Envelope| AG["Hedera Agent (SaucerSwap V2 + HCS)"]
```

## Liquidity Committee

When convened from the Studio, the Liquidity Committee separates qualitative tradeoffs from financial math:

1. **Mandate & Snapshot Binding**: The server freezes one market snapshot, user hard constraints (minimum quote reserve, pinned checkpoints, max position ceiling `0..3`, capacity limits), and soft preferences (`priority`, `payoffLatitude`).
2. **Independent Agent Sessions**: Two separate Gemini sessions (a treasury-focused **CFO** and an execution-focused **Market Maker**) explore compiler alternatives via typed tool calls (`evaluateVariant`) without permission to loosen hard constraints or invent numbers.
3. **Challenge & Revision**: Each agent inspects the peer proposal's exact compiler numbers (`maxError`, `freeQuote`, swap movement) and may file one revision (`max 2` rounds total).
4. **Deterministic Filter & Chair Decision**: TypeScript filters compiler plans against the confirmed priority and payoff latitude. The Chair selects a plan (`SELECT`), keeps the existing allocation (`HOLD`), asks for clarification (`CLARIFY`), or reports infeasibility (`INFEASIBLE`).
5. **Committee Replays**: Committee Mode includes an illustrative Hedera reconstruction and benchmark examples. The [verified Hedera execution](https://contour-studio-oceq.onrender.com/evidence/index.html#hedera) links to the actual HCS receipts and transactions.

## On-Chain Integrations & Verification

### Uniswap v4 (Ethereum Sepolia)

- **Live Pool Reading & Quotes** ([packages/protocol/pools.ts](packages/protocol/pools.ts)): `StateView` (`0xe1dd9c3fa50edb962e442f60dfbc432e24537e4c`), `V4Quoter` (`0x68afa8b853caa7a2d40b0f6aee5c4dbc147c8244`), `USDC/WETH` 0.30% pool (`0x0c5089eb2863310ecab41eb94f2705ce37ce455a0f64a9ee627c7470b43161e8`).
- **Atomic Multi-Range Execution** ([packages/protocol/sepolia-wallet.ts](packages/protocol/sepolia-wallet.ts)): packs `MINT_POSITION`, `DECREASE_LIQUIDITY`, `BURN_POSITION`, `SETTLE_PAIR`, `TAKE_PAIR`, and `SWEEP` via `PositionManager` (`0x429ba70129df741b2ca2a85bc3a2a3328e5c09b4`) and `Permit2` (`0x000000000022d473030f116ddee9f6b43ac78ba3`).
- **Exact Tick & Fixed-Point Math**: [packages/protocol/math.ts](packages/protocol/math.ts).
- **Wallet Review & Reconciliation UI**: [apps/studio/src/wallet.tsx](apps/studio/src/wallet.tsx).
- **Verified Sepolia Transactions**:
  - Multi-position mint (`#42925`, `#42926`): https://sepolia.etherscan.io/tx/0xdc7eabd7bf575886486b3e3ec995f5a36eb403d9e879aba30c20f2e14ac3c131
  - Burn & withdrawal reconciliation: https://sepolia.etherscan.io/tx/0x5ccc367792234fd34fd970f34a92ab32cbfbdc395f0d8931c5c4b07592e3a83b

### SaucerSwap V2 & HCS (Hedera Testnet)

- **Live Pool & Rate Reading** ([packages/protocol/pools.ts](packages/protocol/pools.ts)): reads `WHBAR` (`0.0.15058`) / `SAUCE` (`0.0.1183558`) from Factory `0.0.1197038` and live HBAR-to-USD rate from ExchangeRate precompile `0x168`.
- **Bounded Autonomous Agent** ([packages/protocol/hedera-agent.ts](packages/protocol/hedera-agent.ts), [packages/application/agent-execution.ts](packages/application/agent-execution.ts)): executes approved SaucerSwap V2 (`NonfungiblePositionManager` `0.0.1308184`, LP NFT `0.0.1310436`) positions strictly inside caller-signed token, fee, reserve, transaction-count, and expiry bounds.
- **HCS Audit Trail**: publishes SHA-256 commitment hashes for decisions and reconciled outcomes onto restricted HCS topic `0.0.11716777` ([HashScan topic](https://hashscan.io/testnet/topic/0.0.11716777)):
  - Decision Sequence `#6` (`SELECT`, SHA-256 `16a4c356...`): https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11716777/messages/6
  - Outcome Sequence `#7` (`reconciled`, SHA-256 `f83d95d7...`): https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11716777/messages/7
  - Verified Agent Mint `#503`: https://hashscan.io/testnet/transaction/0.0.11716676-1796370708-731545601
  - Verified Agent Mint `#504`: https://hashscan.io/testnet/transaction/0.0.11716676-1796370722-780558022
  - Verified Removal `#503`: https://hashscan.io/testnet/transaction/0.0.11716676-1796370748-171039408
  - Verified Removal `#504`: https://hashscan.io/testnet/transaction/0.0.11716676-1796370766-765834791

## Run Locally

Prerequisites: Node 24+, `pnpm`, Python 3.12, and `uv`.

```bash
pnpm install
uv sync --project services/compiler --locked
pnpm dev
```

Copy `.env.example` to `.env` before configuring optional `GEMINI_API_KEY`, Sepolia RPC URLs, or dedicated Hedera testnet operator keys.

### Verification Commands

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm test:browser
```

## Compile-Only MCP Server

Configure an MCP client to run `pnpm --silent mcp` from the repository root over stdio. Call `compile_contour` with a parsed `.contour` blueprint and a context such as `{"kind":"example"}`. See `/evidence/index.html#mcp` for a full JSON example.

## Scope & Limitations

- Testnet only (Ethereum Sepolia and Hedera Testnet); mainnet deployment is out of scope.
- Payoff modeling evaluates static concentrated-liquidity principal and excludes accrued swap fees, gas costs, and cross-block MEV.
- No custom AMM hooks, custody vaults, or background rebalancing swaps.
