import { buildModule } from '@nomicfoundation/hardhat-ignition/modules';

const MIN_BOND = 2_000_000_000_000_000n; // 0.002 BNB

// Current version: calls on Four.meme tokens, prices relayed from mainnet, judged at expiry, published at settlement.
// The relayer (pushes prices, creates feeds) and the treasury (receives the 10% fee) are separate wallets from the
// deployer. Earlier deployments on chain 97: SealedCallsModule, SealedCallsBnbModule, SealedCallsRevealModule.
export default buildModule('SealedCallsMemeModule', (m) => {
  const relayer = m.getParameter('relayer', '0x35cAAa89cc055549C822A1A122AD70F7A800B2bd');
  const treasury = m.getParameter('treasury', '0xCF9E1A8fBC9de3a9338794015EFd63A62eAA66dc');
  const registry = m.contract('FeedRegistry', [relayer]);
  const market = m.contract('SealedCalls', [treasury, MIN_BOND, registry]);
  return { registry, market };
});
