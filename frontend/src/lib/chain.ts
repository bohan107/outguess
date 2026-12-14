import {
  BrowserProvider,
  Contract,
  Interface,
  JsonRpcProvider,
  toBeHex,
  zeroPadValue,
  type Eip1193Provider,
  type Log,
  type Signer,
} from "ethers";
import GameAbi from "../abi/Outguess.json";
import ChipAbi from "../abi/Chip.json";
import { ACL_ADDRESS, CHAIN_ID, CHAIN_ID_HEX, CHIP_ADDRESS, GAME_ADDRESS, READ_RPC } from "./config";

export const Status = { None: 0, Open: 1, Revealing: 2, Settled: 3 } as const;

export type RoundView = {
  id: number;
  status: number;
  solo: boolean;
  refund: boolean;
  humans: number;
  bots: number;
  clearTarget: number; // where the ball landed, 1..10 (once settled)
  clearPoints: number; // total points of the crowd (once settled)
  deadline: number;
  pot: bigint;
  pointValue: bigint; // nominal value of one point
};

const ACL_ABI = [
  "function isAllowed(bytes32 handle, address account) view returns (bool)",
  "function isAllowedForDecryption(bytes32 handle) view returns (bool)",
];

export const readProvider = new JsonRpcProvider(READ_RPC, CHAIN_ID, { staticNetwork: true });
export const gameRead = new Contract(GAME_ADDRESS, GameAbi, readProvider);
export const chipRead = new Contract(CHIP_ADDRESS, ChipAbi, readProvider);
export const aclRead = new Contract(ACL_ADDRESS, ACL_ABI, readProvider);

function eth(): Eip1193Provider & { on?: (e: string, cb: (...a: unknown[]) => void) => void } {
  const e = (window as unknown as { ethereum?: Eip1193Provider }).ethereum;
  if (!e) throw new Error("No wallet found. Install MetaMask or another browser wallet.");
  return e;
}

export function hasWallet() {
  return typeof window !== "undefined" && !!(window as unknown as { ethereum?: unknown }).ethereum;
}

export async function connectWallet(): Promise<string> {
  const accounts = (await eth().request({ method: "eth_requestAccounts" })) as string[];
  await ensureSepolia();
  return accounts[0];
}

export async function currentAccount(): Promise<string | null> {
  if (!hasWallet()) return null;
  const accounts = (await eth().request({ method: "eth_accounts" })) as string[];
  return accounts[0] ?? null;
}

export async function ensureSepolia() {
  const chainId = (await eth().request({ method: "eth_chainId" })) as string;
  if (chainId?.toLowerCase() === CHAIN_ID_HEX) return;
  try {
    await eth().request({ method: "wallet_switchEthereumChain", params: [{ chainId: CHAIN_ID_HEX }] });
  } catch (e) {
    if ((e as { code?: number }).code === 4902) {
      await eth().request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: CHAIN_ID_HEX,
            chainName: "Sepolia",
            nativeCurrency: { name: "Sepolia ETH", symbol: "ETH", decimals: 18 },
            rpcUrls: [READ_RPC],
            blockExplorerUrls: ["https://sepolia.etherscan.io"],
          },
        ],
      });
    } else throw e;
  }
}

export function onWalletChange(cb: () => void) {
  if (!hasWallet()) return;
  const e = eth();
  e.on?.("accountsChanged", cb);
  e.on?.("chainChanged", cb);
}

async function signer(): Promise<Signer> {
  await ensureSepolia();
  return new BrowserProvider(eth()).getSigner();
}

export async function gameWrite() {
  return new Contract(GAME_ADDRESS, GameAbi, await signer());
}

export async function chipWrite() {
  return new Contract(CHIP_ADDRESS, ChipAbi, await signer());
}

export function toRound(r: Record<string, unknown> & unknown[]): RoundView {
  return {
    id: Number(r.id),
    status: Number(r.status),
    solo: Boolean(r.solo),
    refund: Boolean(r.refund),
    humans: Number(r.humans),
    bots: Number(r.bots),
    clearTarget: Number(r.clearTarget),
    clearPoints: Number(r.clearPoints),
    deadline: Number(r.deadline),
    pot: BigInt(r.pot as bigint),
    pointValue: BigInt(r.pointValue as bigint),
  };
}

export async function getRound(id: number) {
  return toRound(await gameRead.getRound(id));
}

export async function recentRounds(count = 30): Promise<RoundView[]> {
  const list = (await gameRead.recentRounds(count)) as (Record<string, unknown> & unknown[])[];
  return list.map(toRound);
}

/** Sepolia makes one block every 12 seconds. */
const BLOCK_TIME = 12;
/** setLiveDuration caps a live round at 1 hour, so a live round opened at most this long before its deadline. */
const MAX_LIVE_DURATION = 3600;

/** Block number close to a timestamp: a guess from the block time, corrected with a few block reads. */
async function blockNear(timestamp: number): Promise<number> {
  const latest = await readProvider.getBlock("latest");
  if (!latest) throw new Error("Could not read the latest block");
  let guess = latest.number - Math.max(0, Math.ceil((latest.timestamp - timestamp) / BLOCK_TIME));
  for (let i = 0; i < 3; i++) {
    const b = await readProvider.getBlock(Math.max(0, guess));
    if (!b) break;
    const off = Math.round((b.timestamp - timestamp) / BLOCK_TIME);
    if (Math.abs(off) <= 2) break;
    guess -= off;
  }
  return Math.max(0, Math.min(guess, latest.number));
}

export type RoundTxs = { close?: string; settle?: string };

/**
 * The transactions that closed a round (RoundClosed: the encrypted ball was drawn there) and settled it
 * (RoundSettled: the KMS proof was checked there). The contract does not store block numbers, so the search starts
 * near the round's opening time (from its deadline) and reads logs in windows, smaller ones if the RPC limits ranges.
 */
export async function roundTxs(round: RoundView): Promise<RoundTxs> {
  const closed = gameRead.interface.getEvent("RoundClosed")!.topicHash;
  const settled = gameRead.interface.getEvent("RoundSettled")!.topicHash;
  const idTopic = zeroPadValue(toBeHex(round.id), 32);
  const want = round.status >= Status.Settled ? 2 : 1;
  const opened = round.solo ? round.deadline : round.deadline - MAX_LIVE_DURATION;
  const [latest, start] = await Promise.all([readProvider.getBlockNumber(), blockNear(opened)]);
  const out: RoundTxs = {};
  let from = Math.max(0, start - 20);
  let span = 5000;
  for (let reads = 0; reads < 12 && from <= latest; reads++) {
    const to = Math.min(latest, from + span - 1);
    let logs: Log[];
    try {
      logs = await readProvider.getLogs({
        address: GAME_ADDRESS,
        topics: [[closed, settled], idTopic],
        fromBlock: from,
        toBlock: to,
      });
    } catch (e) {
      if (span <= 500) throw e;
      span = Math.floor(span / 5); // the RPC limits the block range: ask again with a smaller window
      continue;
    }
    for (const log of logs) {
      if (log.topics[0] === closed) out.close ??= log.transactionHash;
      else if (log.topics[0] === settled) out.settle ??= log.transactionHash;
    }
    if (Object.keys(out).length >= want) break;
    from = to + 1;
  }
  return out;
}

const ERROR_INTERFACES = [new Interface(GameAbi), new Interface(ChipAbi)];

/** Name of the contract's custom error, if any. ethers v6 does not decode them on sends, so decode the data. */
export function revertName(e: unknown): string | undefined {
  const err = e as { revert?: { name?: string } | null; data?: unknown; info?: { error?: { data?: unknown } } };
  if (err?.revert?.name) return err.revert.name;
  const data =
    typeof err?.data === "string"
      ? err.data
      : typeof err?.info?.error?.data === "string"
        ? err.info.error.data
        : undefined;
  if (!data || data.length < 10) return undefined;
  for (const iface of ERROR_INTERFACES) {
    try {
      const parsed = iface.parseError(data);
      if (parsed) return parsed.name;
    } catch {
      /* not this contract's error */
    }
  }
  return undefined;
}

/** Turn ethers / wallet errors into one readable line. */
export function explain(e: unknown): string {
  const err = e as { shortMessage?: string; reason?: string; message?: string; code?: string | number };
  if (err?.code === "ACTION_REJECTED" || err?.code === 4001) return "You rejected the request in your wallet.";
  const name = revertName(e);
  const friendly: Record<string, string> = {
    FaucetCooldown: "Faucet cooldown: you can claim again within the hour.",
    AlreadyJoined: "You already joined this round.",
    RoundExpired: "This live round has ended. Press Close round first, then start the next one.",
    RoundStillRunning: "The round is still running. Wait for the timer to end and try again in a few seconds.",
    RoundNotOpen: "Someone already closed this round.",
    NotSettled: "The round is not settled yet.",
    AlreadyClaimed: "You already claimed this round.",
    RoundFull: "This round is full.",
    NotAPlayer: "You did not play this round.",
    NotRevealing: "This round's result is already published.",
    EmptyProof: "The encrypted pick is missing its proof. Reload the page and try again.",
  };
  if (name && friendly[name]) return friendly[name];
  const text = err?.shortMessage ?? err?.reason ?? err?.message ?? String(e);
  if (/insufficient funds/i.test(text)) return "Not enough Sepolia ETH for gas. Grab some from a Sepolia faucet.";
  return text.length > 220 ? text.slice(0, 220) + "…" : text;
}
