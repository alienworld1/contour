# Contour

Contour is a payoff-first studio for concentrated liquidity. Open The Commons, adjust the payoff and reserve, and compare allocations with up to three ranges. Scrub the price to see how the modeled inventory changes.

[Open the public Studio](https://contour-studio-oceq.onrender.com)

## Run Studio

Use Node.js 24, pnpm 11.25.0, Python 3.12 and uv.

```sh
pnpm install --frozen-lockfile
uv sync --project services/compiler --locked
pnpm dev
```

Studio opens at [localhost:5173](http://127.0.0.1:5173). Open **Pool context** and choose Example, Sepolia, or Hedera Testnet. Enter an EVM address to read its balances, or use the example balances.

For Sepolia deployment, select the Sepolia pool and choose **Connect wallet**. Compile a design, choose **Review**, and approve each required wallet step. Open **Wallet activity** to recover a submitted transaction, inspect the confirmed positions, or review removal as the owner.

Fastify binds each study to a bounded pool snapshot. SciPy HiGHS compares tick-aligned allocations against the reserve, pinned checkpoints and market capacity. Studio displays plans after rechecking their integer token commitments.

To use the Liquidity Committee, set `GEMINI_API_KEY` and `GEMINI_MODEL` in your local `.env` for a Gemini Developer API free-tier project. Use synthetic or public testnet inputs. When Studio binds outside loopback, also set `CONTOUR_COMMITTEE_CODE`. Open **Convene Committee**, confirm the mandate and compare the CFO and Market Maker proposals on the canvas. A selected Sepolia plan still needs wallet review and approval.

For Hedera Agent Mode, configure the private operator settings in [.env.example](.env.example) and run Studio on loopback. Use a dedicated ECDSA Testnet account funded with HBAR and pool tokens. Associate WHBAR (`0.0.15058`), SAUCE (`0.0.1183558`) and the V2 position NFT (`0.0.1310436`). Use a restricted HCS topic with the operator key as submit key and a SQLite path in a private directory.

Open **Hedera activity**, enter the operator code, and select **Use Hedera operator account** in **Pool context**. Convene the Committee with **Authorize agent execution** to set token, reserve, fee and transaction limits for one run. The operator publishes the decision to HCS, then revalidates the selected ranges before each SaucerSwap V2 mint. Use **Hedera activity** to inspect receipts, check uncertain submissions, retry outcome publication or review position removal.

Run `pnpm test` for numerical and live compiler pipeline tests. Install Chromium with `pnpm exec playwright install chromium`, then run `pnpm test:browser`. For a local production preview, run `pnpm build` and `pnpm start`. The Docker image serves that profile on port 4174 with readiness at `/healthz`.

## Deploy Studio

Push this commit to GitHub. In the Render dashboard choose **New → Blueprint**, connect the repository, select the branch containing `render.yaml`, and deploy. The Blueprint builds the Dockerfile as one free web service and checks `/healthz`. Studio and the compiler share the same HTTPS URL. The public profile needs no keys for blueprint editing, compilation, or Sepolia Wallet Mode. Free instances sleep when idle, so the first request may take about a minute. [Render Blueprint setup](https://render.com/docs/infrastructure-as-code) · [Free instance limits](https://render.com/docs/free)

Open the service URL and check that the Example workspace compiles and `/healthz` returns `{"ready":true}`. To preview the Render configuration locally, run `docker build -t contour-studio .` then `docker run --rm -p 127.0.0.1:4174:4174 -e CONTOUR_SOLVE_SECONDS=8 contour-studio`.

## Share and reopen a study

Choose **Share** to preview a blueprint, copy a link or export a `.contour` file. Open a link or choose **Start design → Import blueprint**. Choose a destination, review the translated requirements and confirm to compile. Normalized price coordinates follow the new price window. Payoff values scale with starting portfolio value, and relative reserves and trade sizes scale with token balances. Absolute values keep their numeric amounts. Studio saves the study and edit history on this device.

For an external MCP client, set its working directory to this repository and launch `pnpm --silent mcp`. It exposes only `compile_contour`. Pass the parsed file as `blueprint` and a context such as `{"kind":"example"}` or `{"kind":"live","market":"sepolia"}`. The other registered live market is `hedera`. An independent client can pass the bounded `{"kind":"supplied","snapshot":{…}}` input described by the tool schema for a frozen evaluation. Set the read-only RPC URL overrides if needed. Results are evaluation-only.

Open **Evidence** in Studio for the recorded comparisons, testnet evidence and reproducible inputs. Run `node scripts/benchmark-allocation.ts` while the compiler is running. For the production browser checks, set `CONTOUR_STUDIO_URL` to the deployment URL.

## Testnet and service verification

Run `pnpm smoke:chains` for deployment, pool, tick, quote, and HBAR precision checks. `SEPOLIA_RPC_URL` and `HEDERA_RPC_URL` can override the public read endpoints. The smoke commands read credentials from a local `.env`. Use dedicated testnet accounts and the names in [.env.example](.env.example).

- `CONTOUR_LIVE_SEPOLIA=1 pnpm exec playwright test tests/browser/sepolia-live.spec.ts` runs the Studio wallet journey with the dedicated Sepolia smoke account in `.env`. It expects at least 9.7 test USDC, zero WETH, sufficient test ETH, and an RPC that supports `eth_simulateV1`. It caps the planned debit at 0.7 test USDC and the transaction fee budget at 0.005 test ETH. Use `CONTOUR_SEPOLIA_MINT` with a known mint hash to recover and remove that test’s positions.
- `CONTOUR_LIVE_COMMITTEE=1 pnpm exec playwright test tests/browser/committee.spec.ts` verifies the live advisory journey. With the compiler running, `pnpm benchmark:committee --live competing` compares the four methods on frozen inputs and reports which cases used Gemini.
- `pnpm smoke:sepolia --execute` batch-mints and removes two ranges in the pinned Sepolia USDC/WETH pool. It uses at most 1 test USDC and a 0.005 test ETH gas budget.
- `pnpm smoke:saucerswap --execute` verifies the required account token associations, mints one range in the pinned Hedera Testnet WHBAR/SAUCE pool, and withdraws the position. It uses 0.1 test HBAR of liquidity principal plus the protocol mint fee and network fees. The payable amount is capped at 2 test HBAR. The relay simulation returned `INVALID_NFT_ID` despite the position manager’s next serial matching the HTS collection. The verified write path uses native Hiero contract transactions.
- `pnpm smoke:hcs --execute` submits a smoke message and checks the exact payload through Mirror Node. Set `HCS_TOPIC_ID` to reuse a topic with submit access. Otherwise the script creates a restricted topic.
- `pnpm smoke:gemini` verifies the expected structured function call with the configured Flash-Lite model.

### Verified results

- **Hedera Agent Mode.** Gemini selected two ranges and the operator minted SaucerSwap V2 serials `503` and `504` with a total debit of 0.05499944 WHBAR and zero SAUCE. Separate Studio removals returned 0.05499942 WHBAR and left both positions with zero liquidity and zero tokens owed. Mirror Node verified the linked HCS decision and outcome at sequences `6` and `7`. [Mint 503](https://hashscan.io/testnet/transaction/0.0.11716676-1796370708-731545601) · [Mint 504](https://hashscan.io/testnet/transaction/0.0.11716676-1796370722-780558022) · [Remove 503](https://hashscan.io/testnet/transaction/0.0.11716676-1796370748-171039408) · [Remove 504](https://hashscan.io/testnet/transaction/0.0.11716676-1796370766-765834791) · [HCS decision](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11716777/messages/6) · [HCS outcome](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11716777/messages/7)
- **Sepolia Studio.** Wallet review and one PositionManager batch minted NFTs `42908` and `42909`. The exact debit was 0.599656 test USDC. Owner removal burned both IDs and returned 0.599654 test USDC. The 0.000002 USDC difference matched integer rounding across the two positions. [Mint](https://sepolia.etherscan.io/tx/0xec35dc5fd40f2b916a0f3b52032df7cb6b3b2345e9d062254d7a47b6b4e0b5e8) · [Removal](https://sepolia.etherscan.io/tx/0x321c1f0bcc593792e118b65f354e0a21bf705b1cc019711e2e18ffbdb866faf2)
- **Controlled market depth.** At Sepolia blocks 12267864 and 12267865, the same pool and 0.30% fee quoted 18.180086 and 18.181152 USDC for 0.0004 WETH with zero starting price drift. Effective prices were 45,450.215 and 45,452.88 USDC/WETH. Official router simulations measured terminal prices of 43,841.85 and 43,865.11 USDC/WETH, or 7.5097% and 7.4606% below the start. The four-swap simulation crossed both minted ranges and settled 0.000014040835663475 WETH of fee-exclusive principal plus 0.000000042249254753 WETH of accrued fees. [Uniswap wallet adapter](packages/protocol/sepolia-wallet.ts) · [Controlled walk](scripts/testnet/sepolia-walk.ts)
- **Sepolia.** A single batch minted position IDs `42896` and `42897`. Both were verified against the owner and PoolManager liquidity events. The exact debit was 1 test USDC and zero WETH. At the same starting pool price, the exact-input quote for 0.0004 WETH changed from 18.213120 to 18.278571 USDC. Removal burned both IDs and recovered 0.999998 USDC. [Mint receipt](https://sepolia.etherscan.io/tx/0x1878b4051f63bd7fbe0d8723a88f68e460816f2202fca508bdb33f52aedb15dc) · [Removal receipt](https://sepolia.etherscan.io/tx/0x447fd2d9279b4726e7dd7db69f86567ba861f129400892fcff2d8d1ee84d7889)
- **Hedera Testnet.** The WHBAR, SAUCE, and LP NFT relationships were confirmed. Minting wrapped 0.1 HBAR, charged 0.95785441 HBAR in protocol fees, and created owned serial `483` with 2,414,611,853 raw liquidity at ticks −6480 to −6420. Withdrawing recovered 0.09999999 WHBAR and left the position with zero liquidity and zero tokens owed. [Association receipt](https://hashscan.io/testnet/transaction/0.0.11716676-1796320379-565499708) · [Mint receipt](https://hashscan.io/testnet/transaction/0.0.11716676-1796320633-923979177) · [Withdrawal receipt](https://hashscan.io/testnet/transaction/0.0.11716676-1796320641-225477231)
- **HCS and Gemini.** Hedera confirmed the submitted message at sequence `1` in restricted Testnet topic `0.0.11716777`, with the same payload returned by Mirror Node. Gemini 3.5 Flash-Lite returned the expected function name and validated arguments. [HCS record](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11716777/messages/1) · [Gemini model](https://aistudio.google.com/docs/models/gemini-3.5-flash-lite)
- **Public hosting probe.** The signer-free production build served the Studio and both blueprint rebindings over temporary HTTPS. At 0.25 CPU and 512 MiB, the local production image reached readiness in 17.0 seconds and completed all five compiler requests. The original 0.1 CPU trial timed out four times. After solver warmup and a longer solve budget, two 0.1 CPU runs completed four and five requests respectively. [Recorded measurements](apps/studio/public/evidence/verification-v1.json)

[StateView and pool IDs](packages/protocol/pools.ts#L21) · [Quoter](packages/protocol/sepolia-wallet.ts#L90) · [PositionManager batching](packages/protocol/sepolia-wallet.ts#L139) · [Wallet reconciliation](packages/protocol/sepolia-wallet.ts#L734) · [Integration feedback](FEEDBACK.md) · [Uniswap v4 deployments](https://developers.uniswap.org/docs/protocols/v4/deployments) · [Uniswap PositionManager](https://developers.uniswap.org/docs/protocols/v4/guides/position-manager) · [SaucerSwap deployments](https://docs.saucerswap.finance/developers/contracts) · [SaucerSwap V2 periphery](https://github.com/saucerswaplabs/saucerswaplabs-v2-periphery/tree/master/contracts)
