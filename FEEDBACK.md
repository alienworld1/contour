# Uniswap v4 Developer Feedback

Concrete notes from integrating Uniswap v4 (`PoolManager`, `StateView`, `V4Quoter`, `PositionManager`, and `Permit2`) on Ethereum Sepolia in Contour.

## 1. `StateView` tick scanning requires many round trips without a multicall lens

In [pools.ts](packages/protocol/pools.ts), building an accurate LP cross-section requires scanning active ticks around `getSlot0(poolId)` across initialized bitmap words via `getTickBitmap(poolId, wordPos)` and `getTickLiquidity(poolId, tick)`.

- Calling `getTickBitmap` and `getTickLiquidity` per initialized tick creates high latency over public Sepolia RPC endpoints unless wrapped in multicall batching with bounded concurrency.
- A lightweight on-chain or official lens method (e.g., `getPopulatedTicksInRange(poolId, tickLower, tickUpper)` returning packed `(tick, liquidityNet, liquidityGross)` tuples in one static call) would cut snapshot read latency significantly for solvers and LP analytics tools.

## 2. `PositionManager` action encoding rewards helper abstractions

Contour compiles multiple disjoint tick ranges in a single atomic batch (`Actions.MINT_POSITION` repeated per range, followed by `SETTLE_PAIR` and `SWEEP` / `TAKE_PAIR`) inside [sepolia-wallet.ts](packages/protocol/sepolia-wallet.ts).

- Packing the `bytes actions` array alongside mismatched `bytes[] params` types is error-prone without strict per-action encoder helpers in TypeScript (especially distinguishing `uint256 liquidity` vs `uint128 amount0Max` / `amount1Max` vs currency ordering when `currency0` is zero-address ETH or an ERC-20).
- Clear canonical TypeScript test vectors for multi-position `MINT_POSITION` + `SETTLE_PAIR` + `Permit2` batch signatures would help builders avoid subtle slippage reverts caused by tick movement between quote and broadcast.

## 3. `V4Quoter` static-call simulation and testnet reliability

Contour uses `V4Quoter.quoteExactInputSingle` in [pools.ts](packages/protocol/pools.ts) to display a live on-chain swap reference alongside compiled swap-impact curves.

- Some Sepolia RPC providers return generic error envelopes rather than preserving raw `QuoteSwap(uint256)` / revert bytes cleanly or throttle `eth_call` on `V4Quoter` under burst load.
- Returning a non-reverting view wrapper or documenting consistent EIP-3668 / custom error extraction behavior across popular RPC providers makes browser and server integrations much more resilient. Contour currently applies a short timeout on the Quoter call so pool state reading stays responsive even if a Sepolia RPC node drops the quote simulation.

## 4. Multi-range NFT reconciliation from transaction receipts

When Contour mints multiple Uniswap v4 ranges in one `modifyLiquidities` transaction (verified on Sepolia in `0xdc7eabd7bf575886486b3e3ec995f5a36eb403d9e879aba30c20f2e14ac3c131`, minting positions `42925` and `42926`), reconciling exact deposited amounts back to each ERC-721 `tokenId` requires correlating:

- `PositionManager` `Transfer(address(0), recipient, tokenId)` logs for minted IDs, and
- `PoolManager` `ModifyLiquidity` logs (`salt` / `tickLower` / `tickUpper` / `liquidityDelta`) in creation order.

Emitting `tokenId` or associating position IDs directly in a unified `PositionModified` event on `PositionManager` would simplify wallet reconciliation and post-trade position accounting when users hold multiple non-overlapping ranges on the same pool.
