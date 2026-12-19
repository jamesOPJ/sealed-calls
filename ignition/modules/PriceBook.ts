import { buildModule } from '@nomicfoundation/hardhat-ignition/modules';

// The price book the relay writes Four.meme prices into (one per network). Deploy it once, then pass its address to
// SealedCalls.ts in ignition/parameters.fee.json. The live one on BNB Chain testnet is 0x2069800F…76b8, deployed as
// SealedCallsBookModule (see ignition/deployments/chain-97).
export default buildModule('PriceBookModule', (m) => {
  const relayer = m.getParameter('relayer');
  const priceBook = m.contract('PriceBook', [relayer]);
  return { priceBook };
});
