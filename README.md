# Contour

Contour is a payoff-first studio for concentrated liquidity. Open The Commons in the Example workspace, edit a payoff checkpoint or the quote reserve, and compile the study. The canvas compares the requested payoff with holding the starting assets and with the compiled principal.

## Run Studio

Use Node.js 24, pnpm 11.25.0, Python 3.12 and uv.

```sh
pnpm install --frozen-lockfile
uv sync --project services/compiler --locked
pnpm dev
```

Studio opens at [localhost:5173](http://127.0.0.1:5173). The Example uses synthetic balances and one tick-aligned candidate. Results describe fee-exclusive principal and are for evaluation only.

React sends the current study to Fastify, which validates it and passes the fixed basis to the loopback Python compiler. SciPy HiGHS minimizes the largest checkpoint error while preserving the starting assets, the quote reserve and exact checkpoints. The compiler can select zero liquidity and hold the assets.

Run `pnpm test` for numerical and live compiler pipeline tests. Install Chromium with `pnpm exec playwright install chromium`, then run `pnpm test:browser`. For a local production preview, run `pnpm build` and `pnpm start`. The Docker image serves that profile on port 4174 with readiness at `/healthz`.

## Testnet and service verification

Run `pnpm smoke:chains` for deployment, pool, tick, quote, and HBAR precision checks. `SEPOLIA_RPC_URL` and `HEDERA_RPC_URL` can override the public read endpoints. The smoke commands read credentials from a local `.env`. Use dedicated testnet accounts and the names in [.env.example](.env.example).

- `pnpm smoke:sepolia --execute` batch-mints and removes two ranges in the pinned Sepolia USDC/WETH pool. It uses at most 1 test USDC and a 0.005 test ETH gas budget.
- `pnpm smoke:saucerswap --execute` verifies the required account token associations, mints one range in the pinned Hedera Testnet WHBAR/SAUCE pool, and withdraws the position. It uses 0.1 test HBAR of liquidity principal plus the protocol mint fee and network fees. The payable amount is capped at 2 test HBAR. The relay simulation returned `INVALID_NFT_ID` despite the position manager’s next serial matching the HTS collection. The verified write path uses native Hiero contract transactions.
- `pnpm smoke:hcs --execute` submits a smoke message and checks the exact payload through Mirror Node. Set `HCS_TOPIC_ID` to reuse a topic with submit access. Otherwise the script creates a restricted topic.
- `pnpm smoke:gemini` verifies the expected structured function call with the configured Flash-Lite model.

### Verified results

- **Sepolia.** A single batch minted position IDs `42896` and `42897`. Both were verified against the owner and PoolManager liquidity events. The exact debit was 1 test USDC and zero WETH. At the same starting pool price, the exact-input quote for 0.0004 WETH changed from 18.213120 to 18.278571 USDC. Removal burned both IDs and recovered 0.999998 USDC. [Mint receipt](https://sepolia.etherscan.io/tx/0x1878b4051f63bd7fbe0d8723a88f68e460816f2202fca508bdb33f52aedb15dc) · [Removal receipt](https://sepolia.etherscan.io/tx/0x447fd2d9279b4726e7dd7db69f86567ba861f129400892fcff2d8d1ee84d7889)
- **Hedera Testnet.** The WHBAR, SAUCE, and LP NFT relationships were confirmed. Minting wrapped 0.1 HBAR, charged 0.95785441 HBAR in protocol fees, and created owned serial `483` with 2,414,611,853 raw liquidity at ticks −6480 to −6420. Withdrawing recovered 0.09999999 WHBAR and left the position with zero liquidity and zero tokens owed. [Association receipt](https://hashscan.io/testnet/transaction/0.0.11716676-1796320379-565499708) · [Mint receipt](https://hashscan.io/testnet/transaction/0.0.11716676-1796320633-923979177) · [Withdrawal receipt](https://hashscan.io/testnet/transaction/0.0.11716676-1796320641-225477231)
- **HCS and Gemini.** Hedera confirmed the submitted message at sequence `1` in restricted Testnet topic `0.0.11716777`, with the same payload returned by Mirror Node. Gemini 3.5 Flash-Lite returned the expected function name and validated arguments. [HCS record](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11716777/messages/1) · [Gemini model](https://aistudio.google.com/docs/models/gemini-3.5-flash-lite)
- **Public hosting probe.** At 0.1 CPU and 512 MiB locally, the credential-free production container reached readiness in 51 seconds and used 128 MiB after five compiles. The first compile took 1.10 seconds and the next four took 0.50–0.60 seconds. Temporary public probes registered, but Cloudflare DNS and the second provider’s HTTP 403 prevented external verification. Render deployment remains pending.

[Uniswap v4 deployments](https://developers.uniswap.org/docs/protocols/v4/deployments) · [Uniswap PositionManager](https://developers.uniswap.org/docs/protocols/v4/guides/position-manager) · [SaucerSwap deployments](https://docs.saucerswap.finance/developers/contracts) · [SaucerSwap V2 periphery](https://github.com/saucerswaplabs/saucerswaplabs-v2-periphery/tree/master/contracts)
