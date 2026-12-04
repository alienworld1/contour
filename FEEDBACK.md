# Uniswap v4 integration feedback

Contour used the Sepolia StateView to read bounded tick liquidity, Quoter for exact-input comparisons, and PositionManager to batch-mint and remove two ranges with wallet approval.

- The deployment list and PositionManager action examples helped us pin the addresses and build bounded mint and removal calls. An official TypeScript example that decodes a batch receipt, recovers every ERC-721 ID and checks actual token debits would help wallet integrators.
- The Quoter provided output amounts for matched before/after trades. We used a historical Universal Router simulation and PoolManager swap events for terminal price and tick. An example joining those two workflows would help integrators distinguish execution price, fees and terminal movement.
- Sepolia RPC providers reported a confirmed approval before their pending and latest nonce reads consistently agreed. The Studio paused at review. A Sepolia testing checklist covering historical calls, pending nonce consistency and simulation support would make these provider dependencies easier to verify.

[Studio integration](packages/protocol/sepolia-wallet.ts) · [Controlled price walk](scripts/testnet/sepolia-walk.ts)
