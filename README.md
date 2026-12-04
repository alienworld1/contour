# Contour

Contour is a payoff-first concentrated-liquidity studio and multi-agent liquidity compiler for Uniswap v4 (Ethereum Sepolia) and SaucerSwap V2 (Hedera Testnet).

Instead of guessing tick boundaries by hand, you sketch target portfolio payoffs across price, enforce hard quote reserves, pinned targets, and swap-impact ceilings, and let a deterministic Python/SciPy optimizer compile the exact integer tick ranges and token commitments.

- Live Studio: https://contour-studio-oceq.onrender.com
- Measured Benchmarks & On-Chain Evidence: [apps/studio/public/evidence/index.html](apps/studio/public/evidence/index.html) (`/evidence/index.html`)
- Uniswap v4 Developer Feedback: [FEEDBACK.md](FEEDBACK.md)

## Architecture

```mermaid
flowchart LR
  UI["Studio Canvas (React + D3 + SVG)"] -->|CompileRequest| API["Fastify Server (apps/server)"]
  API -->|HTTP POST| COMP["Deterministic Compiler (Python + SciPy HiGHS)"]
  API -->|Live Pool Reads| SEP["Sepolia RPC (StateView + V4Quoter)"]
  API -->|Live Pool + HBAR Rate| HED["Hedera Testnet (SaucerSwap V2 + 0x168)"]
  API -->|Committee Run| GEM["Gemini CFO & Market Maker Agents"]
  GEM -->|Tool Calls| COMP
  UI -->|Browser Wallet| PM["Uniswap v4 PositionManager + Permit2"]
  API -->|Authorized Envelope| AG["Hedera Agent (SaucerSwap V2 + HCS)"]
```

## Liquidity Committee Decision-Making Process

When convened, the Liquidity Committee separates qualitative reasoning from financial arithmetic:

1. **Snapshot & Mandate Binding**: The server freezes one market snapshot, user hard constraints (minimum quote reserve, pinned checkpoints, max position ceiling `0..3`, capacity limits), and soft tradeoff preferences (`priority`, `payoffLatitude`).
2. **Independent Agent Sessions**: Two separate Gemini sessions (a treasury-focused **CFO** and an execution-focused **Market Maker**) explore compiler alternatives via typed tool calls (`evaluateVariant`) without permission to edit hard constraints or invent numbers.
3. **Challenge & Revision Pass**: Each agent inspects the peer proposal's exact compiler metrics (`maxError`, `freeQuote`, swap movement) and may file one revision (`max 2` rounds total).
4. **Deterministic Chair Selection**: A deterministic TypeScript Chair (`packages/application/committee.ts`) scores verified compiler plans under `payoffLatitude`, selecting `SELECT`, `HOLD` (when adding liquidity does not outperform holding within tolerance), `CLARIFY` (if unresolved mandate conflicts exist), or `INFEASIBLE` (returning binding infeasibility diagnostics).
5. **Offline & Recorded Verification**: For public inspection without API keys, Committee Mode also loads recorded verification sessions backed by real compiler outputs and verified Hedera Testnet transcripts (`apps/studio/public/evidence/recorded-sessions-v1.json`).

## Hedera Integration & Network Impact

- **SaucerSwap V2 Live Pool Reading** ([packages/protocol/pools.ts](packages/protocol/pools.ts)): Reads pool state (`WHBAR` `0.0.15058` / `SAUCE` `0.0.1183558`) from Factory `0.0.1197038` and live HBAR-to-USD rate via the Hedera ExchangeRate precompile (`0x168`).
- **Bounded Autonomous Agent** ([packages/protocol/hedera-agent.ts](packages/protocol/hedera-agent.ts), [packages/application/agent-execution.ts](packages/application/agent-execution.ts)): Executes approved SaucerSwap V2 (`NonfungiblePositionManager` `0.0.1308184`, LP NFT `0.0.1310436`) positions only inside caller-signed token, fee, reserve, transaction-count, and expiry bounds.
- **Hedera Consensus Service (HCS) Audit Trail**: Publishes SHA-256 commitment hashes for decisions and reconciled execution outcomes onto restricted HCS topic `0.0.11716777`.
  - HCS Decision Sequence `#6` (`SELECT`, SHA-256 `16a4c356...`): https://hashscan.io/testnet/topic/0.0.11716777
  - HCS Outcome Sequence `#7` (`reconciled`, SHA-256 `f83d95d7...`): https://hashscan.io/testnet/topic/0.0.11716777
  - Verified Agent Mints (`#503`, `#504`):
    - `0.0.11716676-1796370708-731545601`
    - `0.0.11716676-1796370722-780558022`
  - Verified Separate Removals (`#503`, `#504`):
    - `0.0.11716676-1796370748-171039408`
    - `0.0.11716676-1796370766-765834791`

## Uniswap v4 Integration Code Pointers

- **Pool Reading & `V4Quoter` Quotes**: [packages/protocol/pools.ts](packages/protocol/pools.ts): `StateView` (`0xe1dd9c3fa50edb962e442f60dfbc432e24537e4c`), `V4Quoter` (`0x68afa8b853caa7a2d40b0f6aee5c4dbc147c8244`), `USDC/WETH` 0.30% pool (`0x0c5089eb2863310ecab41eb94f2705ce37ce455a0f64a9ee627c7470b43161e8`).
- **Atomic Multi-Range Calldata (`PositionManager` + `Permit2`)**: [packages/protocol/sepolia-wallet.ts](packages/protocol/sepolia-wallet.ts): packs `MINT_POSITION`, `DECREASE_LIQUIDITY`, `BURN_POSITION`, `SETTLE_PAIR`, `TAKE_PAIR`, and `SWEEP` via `PositionManager` (`0x429ba70129df741b2ca2a85bc3a2a3328e5c09b4`) and `Permit2` (`0x000000000022d473030f116ddee9f6b43ac78ba3`).
- **Exact Tick & Fixed-Point Math**: [packages/protocol/math.ts](packages/protocol/math.ts).
- **Browser Wallet Review & Reconciliation UI**: [apps/studio/src/wallet.tsx](apps/studio/src/wallet.tsx).
- **Verified Sepolia Testnet Transactions**:
  - Multi-position mint (`42925`, `42926`): https://sepolia.etherscan.io/tx/0xdc7eabd7bf575886486b3e3ec995f5a36eb403d9e879aba30c20f2e14ac3c131
  - Burn & withdrawal reconciliation: https://sepolia.etherscan.io/tx/0x5ccc367792234fd34fd970f34a92ab32cbfbdc395f0d8931c5c4b07592e3a83b

## Local Setup

Prerequisites: Node 24+, `pnpm`, Python 3.12+ (`services/compiler/.venv`).

```bash
pnpm install
python3 -m venv services/compiler/.venv
services/compiler/.venv/bin/pip install -e services/compiler
pnpm dev
```

Copy `.env.example` to `.env` before configuring optional `GEMINI_API_KEY`, Sepolia RPC URLs, or dedicated Hedera testnet operator keys.

### Verification Commands

```bash
pnpm typecheck
pnpm exec eslint .
pnpm test
pnpm build
pnpm test:browser
```

## Compile-Only MCP Server

The server exposes a stateless, compile-only MCP endpoint at `/mcp` (`compile_contour`). It never signs transactions or holds user funds. Test calls using the interactive snippet on `/evidence/index.html#mcp`.

## Limitations & Scope

- Testnet only (Ethereum Sepolia and Hedera Testnet); mainnet deployment is out of scope.
- Principal payoff modeling evaluates static concentrated-liquidity curves and excludes accrued swap fees, gas costs, and cross-block MEV.
- No custom AMM hooks, custody vaults, or background automated rebalancing swaps.
