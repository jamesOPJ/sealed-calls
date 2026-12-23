// Contract addresses come from the server (/api/*), so the same build can point at any deployment.
export const RPC = 'https://bsc-testnet.publicnode.com';
export const SEPOLIA_RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
export const EXPLORER = 'https://testnet.bscscan.com';
export const SOURCIFY = 'https://sourcify.dev/server/repo-ui/97/';
export const REPO = 'https://github.com/jamesOPJ/sealed-calls';
export const VIDEO = 'https://youtu.be/p6pwJ6-w1ng';
export const FAUCET = 'https://www.bnbchain.org/en/testnet-faucet';
export const MIN_BOND_BNB = 0.002;
export const POST_FEE_BNB = 0.0005; // shown before connecting; the post itself reads postFee from the contract
export const STATUS = ['Open', 'Settling', 'Right', 'Wrong', 'Void'];

// BNB Chain mainnet, where Four.meme tokens trade. Used to read token data and, when the user asks, to trade.
export const MAINNET_RPC = 'https://bsc-rpc.publicnode.com';
export const MAINNET_EXPLORER = 'https://bscscan.com';
export const FOURMEME_HELPER3 = '0xF251F83e40a78868FcfA3FA4599Dad6494E46034';
// Four.meme's TokenManager2, the only contract the in-app buy sends BNB to (Helper3's TOKEN_MANAGER_2 on mainnet).
export const FOURMEME_MANAGER2 = '0x5c952063c7fc8610FFDB798152D69F0B9550762b';
export const fourMemeTokenUrl = (token) => `https://four.meme/token/${token}`;
export const pancakeSwapUrl = (token) => `https://pancakeswap.finance/swap?chain=bsc&outputCurrency=${token}`;

// How far a token moved between two prices (18-decimal integers), in basis points, either way. The same rounding as the
// contract's _bps, so the site never disagrees with a verdict at the exact target.
export const movedBps = (entry, exit) => Number(((exit > entry ? exit - entry : entry - exit) * 10000n) / entry);
