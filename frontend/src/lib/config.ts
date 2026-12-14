// Deployed contract addresses (Sepolia). Overridable with Vite env vars for local testing.
export const GAME_ADDRESS = (import.meta.env.VITE_GAME_ADDRESS ??
  "0x72f06560072c2B93a70b3019F7cDA770b8fE705B") as `0x${string}`;
export const CHIP_ADDRESS = (import.meta.env.VITE_CHIP_ADDRESS ??
  "0xd8D79a205210482B047b8bE8cED83c12681A421C") as `0x${string}`;
export const ACL_ADDRESS = "0xf0Ffdc93b7E186bC2f8CB3dAA75D86d1930A433D" as const;
export const CHAIN_ID = 11155111;
export const CHAIN_ID_HEX = "0xaa36a7";
export const READ_RPC = import.meta.env.VITE_READ_RPC ?? "https://ethereum-sepolia-rpc.publicnode.com";
export const EXPLORER = "https://sepolia.etherscan.io";
/** Shows the source verified on Sourcify and a read tab for our own contracts. */
export const SOURCE_EXPLORER = "https://eth-sepolia.blockscout.com";
export const REPO_URL = "https://github.com/bohanxu-collab/outguess";
export const ENTRY_FEE = 10_000_000n;
export const CHIP_DECIMALS = 6;

/** Disclaimer wording required by the Zama Developer Program, shown in the app and the README. */
export const DISCLAIMER = "This project is not audited, endorsed or operated by Zama. Use at your own risk.";
/** The same text both contracts return from DISCLAIMER(). */
export const ONCHAIN_DISCLAIMER =
  "Outguess is an independent community project, not affiliated with Zama. This project is not audited, endorsed or operated by Zama. Use at your own risk.";
