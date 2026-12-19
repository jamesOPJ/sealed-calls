import { buildModule } from '@nomicfoundation/hardhat-ignition/modules';

const MIN_BOND = 2_000_000_000_000_000n; // 0.002 BNB
const POST_FEE = 500_000_000_000_000n; // 0.0005 BNB

// Current version: calls on any Four.meme token, prices relayed from mainnet into one PriceBook, judged at expiry,
// published at settlement; a wrong call burns the bond only if someone bought it, and every judged call pays a small
// posting fee. It reuses the PriceBook deployed with SealedCallsBookModule (pass its address as `priceBook`).
// The relayer (pushes prices) and the treasury (receives the fees) are separate wallets from the deployer.
// Earlier deployments on chain 97: SealedCallsModule, SealedCallsBnbModule, SealedCallsRevealModule,
// SealedCallsMemeModule (one feed contract per token), SealedCallsBookModule (bond burned on every wrong call).
export default buildModule('SealedCallsFeeModule', (m) => {
  const treasury = m.getParameter('treasury', '0xCF9E1A8fBC9de3a9338794015EFd63A62eAA66dc');
  const priceBook = m.contractAt('PriceBook', m.getParameter<string>('priceBook'));
  const market = m.contract('SealedCalls', [treasury, MIN_BOND, POST_FEE, priceBook]);
  return { priceBook, market };
});
