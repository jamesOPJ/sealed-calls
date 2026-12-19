// The contract address comes from the server (/api/state), so the same build can point at any deployment.
export const RPC = "https://bsc-testnet.publicnode.com"
export const SEPOLIA_RPC = "https://ethereum-sepolia-rpc.publicnode.com"
export const EXPLORER = "https://testnet.bscscan.com"
export const SOURCIFY = "https://sourcify.dev/server/repo-ui/97/"
export const REPO = "" // set once the repository is public
export const FAUCET = "https://www.bnbchain.org/en/testnet-faucet"
export const MIN_BOND_BNB = 0.002
export const TOUCH_GRACE_S = 3600
export const FEEDS = {
  "0x2514895c72f50D8bd4B4F9b1110F0D6bD2c97526": "BNB/USD",
  "0x5741306c21795FdCBb9b265Ea0255F499DFe515C": "BTC/USD",
  "0x143db3CEEfbdfe5631aDD3E50f7614B6ba708BA7": "ETH/USD"
}
export const STATUS = ["Open", "Settling", "Right", "Wrong", "Void"]
