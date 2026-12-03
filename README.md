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

Run `pnpm smoke:chains` for the public read checks. The [smoke script](scripts/smoke-chains.ts) contains the pool inputs and read ABI pointers. `SEPOLIA_RPC_URL` and `HEDERA_RPC_URL` can override the public endpoints.

| Gate                          | Observed                                                                                                                                                                                                                                                                                          | Pending                                                                                                                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Uniswap v4, Ethereum Sepolia  | Verified contract bytecode, active USDC/WETH pool, ticks 167640–169560 and an exact-input quote of 1 USDC for 20,950,224,740,510 raw WETH units at block 12264333.                                                                                                                                | A funded Sepolia signer and both pool assets for the two-range batch mint, ownership and debit reconciliation, post-mint quote and removal.                                                     |
| SaucerSwap V2, Hedera Testnet | Verified factory, position manager and quoter deployments. The WHBAR/SAUCE pool returned 13 initialized ticks from −7500 to −5580, and quoted 1 WHBAR for 51.946514 SAUCE on 3 December 2026. The Mirror Node balance in tinybars matched the relay's 18-decimal representation after conversion. | A funded, authorized Testnet operator for token and NFT associations, mint, ownership, debit reconciliation and removal. HCS submission and receipt retrieval also require an authorized topic. |
| Gemini                        | Google lists Gemini 3.5 Flash-Lite for free-tier text generation and function calling.                                                                                                                                                                                                            | Run `pnpm smoke:gemini` with `GEMINI_MODEL=gemini-3.5-flash-lite` and `GEMINI_API_KEY` from a billing-disabled project.                                                                         |
| Public hosting                | At 0.1 CPU and 512 MiB locally, the production container reached readiness in 51 seconds and used 128 MiB after five compiles. The first compile took 1.10 seconds and the next four took 0.50–0.60 seconds.                                                                                      | Render access for the HTTPS and provider cold-start probe.                                                                                                                                      |

Contract references are available from [Uniswap v4 deployments](https://developers.uniswap.org/docs/protocols/v4/deployments), [StateView](https://github.com/Uniswap/v4-periphery/blob/main/src/interfaces/IStateView.sol), [Uniswap v4 Quoter](https://github.com/Uniswap/v4-periphery/blob/main/src/interfaces/IV4Quoter.sol), [SaucerSwap deployments](https://docs.saucerswap.finance/developers/contracts), and [SaucerSwap V2 periphery](https://github.com/saucerswaplabs/saucerswaplabs-v2-periphery/tree/master/contracts/interfaces). [Gemini model and capabilities](https://aistudio.google.com/docs/models/gemini-3.5-flash-lite) · [Free-tier pricing](https://aistudio.google.com/docs/pricing#gemini-3.5-flash-lite)
