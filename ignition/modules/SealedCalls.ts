import { buildModule } from '@nomicfoundation/hardhat-ignition/modules';

// Chainlink feeds on BSC testnet (chain 97): BNB/USD, BTC/USD, ETH/USD.
const FEEDS = [
  '0x2514895c72f50D8bd4B4F9b1110F0D6bD2c97526',
  '0x5741306c21795FdCBb9b265Ea0255F499DFe515C',
  '0x143db3CEEfbdfe5631aDD3E50f7614B6ba708BA7',
];

export default buildModule('SealedCallsModule', (m) => {
  const treasury = m.getAccount(0);
  const usdc = m.contract('TestUSDC');
  const market = m.contract('SealedCalls', [usdc, treasury, 1_000_000n, FEEDS]);
  return { usdc, market };
});
