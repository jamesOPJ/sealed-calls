// Filled in at build time from the Hardhat deployment (see vite define in server build step).
export const MARKET = "0x9E81A4f199f8504e00BEc613cdeCdA1bE9692D9E"
export const USDC = "0x4c1FA559a7C5855Dbc07c0e2f955d0Ec69902a01"
export const RPC = "https://bsc-testnet.publicnode.com"
export const SEPOLIA_RPC = "https://ethereum-sepolia-rpc.publicnode.com"
export const EXPLORER = "https://testnet.bscscan.com"
export const FEEDS = {
  "0x2514895c72f50D8bd4B4F9b1110F0D6bD2c97526": "BNB/USD",
  "0x5741306c21795FdCBb9b265Ea0255F499DFe515C": "BTC/USD",
  "0x143db3CEEfbdfe5631aDD3E50f7614B6ba708BA7": "ETH/USD"
}
export const STATUS = ["Open", "Settling", "Right", "Wrong", "Void"]
export const marketAbi = [
  { type: "function", name: "post", stateMutability: "nonpayable", inputs: [{ name: "feed", type: "address" }, { name: "expiry", type: "uint64" }, { name: "price", type: "uint128" }, { name: "up", type: "bytes32" }, { name: "moveBps", type: "bytes32" }, { name: "inputProof", type: "bytes" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "buy", stateMutability: "nonpayable", inputs: [{ name: "id", type: "uint256" }], outputs: [] },
  { type: "function", name: "hasBought", stateMutability: "view", inputs: [{ type: "uint256" }, { type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "runningUntil", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "uint64" }] },
  { type: "function", name: "callCount", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }
]
export const usdcAbi = [
  { type: "function", name: "faucet", stateMutability: "nonpayable", inputs: [], outputs: [] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "lastFaucet", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }
]
