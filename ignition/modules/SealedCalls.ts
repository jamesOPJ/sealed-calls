import { buildModule } from '@nomicfoundation/hardhat-ignition/modules';

const MIN_BOND = 2_000_000_000_000_000n; // 0.002 BNB

// Current version: calls on any Four.meme token, prices relayed from mainnet into one PriceBook, judged at expiry,
// published at settlement. The relayer (pushes prices) and the treasury (receives the 10% fee) are separate wallets
// from the deployer. Earlier deployments on chain 97: SealedCallsModule, SealedCallsBnbModule, SealedCallsRevealModule,
// SealedCallsMemeModule (one feed contract per token, created on request).
export default buildModule('SealedCallsBookModule', (m) => {
  const relayer = m.getParameter('relayer');
  const treasury = m.getParameter('treasury', '0xCF9E1A8fBC9de3a9338794015EFd63A62eAA66dc');
  const priceBook = m.contract('PriceBook', [relayer]);
  const market = m.contract('SealedCalls', [treasury, MIN_BOND, priceBook]);
  return { priceBook, market };
});
