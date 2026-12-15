// End-to-end check against the live Sepolia deployment, using the same Zama SDK as the frontend.
//
// Default: plays two solo rounds with the given account:
// faucet -> encrypt pick -> playSolo -> public-decrypt ball + total points (KMS proof) -> settleAndClaim -> user-decrypt result.
//
// --live: plays one live round with two humans, accounts 0 and 1 of the same hardhat-vars mnemonic:
// both join the live round -> wait for the deadline -> close (bots fill the crowd, the ball drops) ->
// public-decrypt ball + total points (KMS proof) -> settle -> both claim -> each user-decrypts only their own result.
//   - This script never sends ETH. If account 0 or 1 has less Sepolia ETH than one live round can need at the current
//     gas price (LIVE_GAS_BUDGET, twice over), it prints the account's address and the amount, and exits: send
//     Sepolia ETH to that address yourself, then run it again.
//   - If account 0 owns the game, it first calls setLiveDuration(60) so the round lasts 60 s instead of 5 min,
//     then sets the old length back as soon as the round is open (the open round keeps its 60 s deadline).
//     If account 0 is not the owner, the round runs for the current length.
//   - If the live round is still open but past its deadline and neither account is in it, nobody can join it,
//     so the script closes it first and then joins a new round.
//
// Usage: node scripts/e2e-sepolia.mjs [accountIndex]
//        node scripts/e2e-sepolia.mjs --live
//
// The mnemonic is read from hardhat vars and is never printed.
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Contract, HDNodeWallet, JsonRpcProvider, formatEther } from "ethers";
import { ZamaSDK } from "@zama-fhe/sdk";
import { createConfig } from "@zama-fhe/sdk/ethers";
import { node, sepolia } from "@zama-fhe/sdk/node";

const RPC = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
const args = process.argv.slice(2);
const LIVE = args.includes("--live");
const accountIndex = Number(args.find((a) => !a.startsWith("--")) ?? 0);
// Gas one live round can use per account: account 0 joins, may close a stale round first, closes, settles and claims,
// and sets the round length twice; account 1 claims from the faucet, joins and claims. The script needs twice that at
// the current max fee per gas.
const LIVE_GAS_BUDGET = [26_000_000n, 8_000_000n];
// A join that becomes the 13th closes the round in the same transaction (about 13M gas instead of about 3M).
const JOIN_AND_CLOSE_GAS = 15_000_000n;

function mnemonic() {
  for (const f of [
    join(homedir(), "Library/Preferences/hardhat-nodejs/vars.json"),
    join(homedir(), ".config/hardhat-nodejs/vars.json"),
  ]) {
    if (existsSync(f)) return JSON.parse(readFileSync(f, "utf8")).vars.MNEMONIC.value;
  }
  throw new Error("MNEMONIC not found in hardhat vars");
}

const dep = (name) => JSON.parse(readFileSync(`deployments/sepolia/${name}.json`, "utf8"));
const gameDep = dep("Outguess");
const chipDep = dep("Chip");

const provider = new JsonRpcProvider(RPC, 11155111, { staticNetwork: true });
const PHRASE = mnemonic();

/** One account of the mnemonic, with its own contracts and its own SDK (permits are per account). */
function makePlayer(index, tag = "") {
  const wallet = HDNodeWallet.fromPhrase(PHRASE, undefined, `m/44'/60'/0'/0/${index}`).connect(provider);
  return {
    index,
    tag,
    wallet,
    game: new Contract(gameDep.address, gameDep.abi, wallet),
    chip: new Contract(chipDep.address, chipDep.abi, wallet),
    sdk: new ZamaSDK(
      createConfig({ chains: [sepolia], signer: wallet, relayers: { [sepolia.id]: node() }, telemetry: "off" }),
    ),
  };
}

const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const colour = (pick) => (pick % 2 ? "RED" : "GREEN");

async function retry(fn, label, attempts = 45, delay = 4000) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= attempts) throw e;
      if (i % 3 === 0) log(`  ${label} not ready yet (${String(e.message ?? e).slice(0, 90)}), retrying…`);
      await sleep(delay);
    }
  }
}

/**
 * The round's reveal handles [ball, total points]. The read node can trail the node that mined the close and still
 * return zero handles for a moment, so wait until both are set.
 */
async function revealHandlesOf(game, id) {
  return retry(
    async () => {
      const hs = [...(await game.revealHandles(id))];
      if (hs.length !== 2 || hs.some((h) => /^0x0+$/.test(h))) throw new Error("reveal handles not set yet");
      return hs;
    },
    "reveal handles",
    20,
    3000,
  );
}

async function roundIdFrom(game, rc) {
  for (const l of rc.logs) {
    try {
      const p = game.interface.parseLog(l);
      if (p?.name === "RoundClosed" || p?.name === "Joined") return Number(p.args[0]);
    } catch {
      // a log from another contract (the token): skip it
    }
  }
  throw new Error("no round id");
}

const POINTS = (pick, ball) => {
  const d = Math.min(Math.abs(pick - ball), 10 - Math.abs(pick - ball));
  return d === 0 ? 4 : d === 2 ? 2 : d === 4 ? 1 : 0;
};

async function balance(p) {
  const h = await p.chip.confidentialBalanceOf(p.wallet.address);
  if (/^0x0+$/.test(h)) return 0n;
  const bal = await retry(
    () => p.sdk.decryption.decryptValues([{ encryptedValue: h, contractAddress: chipDep.address }]),
    "balance decrypt",
  );
  return BigInt(bal[h] ?? bal[h.toLowerCase()]);
}

/** One permit covers user decryption on both contracts (as in the frontend); the first faucet also authorizes the game. */
async function setup(p) {
  if (!(await p.sdk.permits.hasPermit([gameDep.address, chipDep.address])))
    await p.sdk.permits.grantPermit([gameDep.address, chipDep.address]);
  const [op, last] = await Promise.all([
    p.chip.isOperator(p.wallet.address, gameDep.address),
    p.chip.lastFaucetClaim(p.wallet.address),
  ]);
  if (!op || last === 0n) {
    const tx = await p.chip.faucet();
    await tx.wait();
    log(`${p.tag}faucet claimed (tx ${tx.hash}), game authorized as operator`);
  }
}

/** ERC-7984 moves 0 on a low balance (no revert) and the entry then scores 0, so top up before each stake. */
async function ensureStake(p) {
  const bal = await balance(p);
  if (bal >= 10_000_000n) return;
  const last = await p.chip.lastFaucetClaim(p.wallet.address);
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (last !== 0n && now < last + 3600n)
    throw new Error(
      `${p.tag}insufficient cCHIP (${Number(bal) / 1e6}); faucet available in ${(last + 3600n - now) / 60n} min`,
    );
  const tx = await p.chip.faucet();
  await tx.wait();
  log(`${p.tag}  balance ${Number(bal) / 1e6} cCHIP was below the stake: faucet claimed (tx ${tx.hash})`);
}

async function encryptPick(p, pick) {
  return p.sdk.encrypt({
    values: [{ type: "euint8", value: BigInt(pick) }],
    contractAddress: gameDep.address,
    userAddress: p.wallet.address,
  });
}

/** User-decrypts the player's own pick, points and payout (signed with the player's own permit). */
async function decryptMine(p, id) {
  const e = await p.game.getEntry(id, p.wallet.address);
  const items = [e.pick, e.points, e.payout].map((h) => ({ encryptedValue: h, contractAddress: gameDep.address }));
  const mine = await retry(() => p.sdk.decryption.decryptValues(items), "user decrypt");
  const get = (h) => mine[h] ?? mine[h.toLowerCase()];
  return { pick: get(e.pick), points: get(e.points), payout: get(e.payout) };
}

function checkPoints(p, got, want) {
  if (got === 0 && want > 0)
    throw new Error(`${p.tag}stake did not arrive (insufficient cCHIP?): got 0 points, want ${want}`);
  if (got !== want) throw new Error(`${p.tag}points mismatch: got ${got}, want ${want}`);
}

async function playOne(p, pick) {
  await ensureStake(p);
  log(`== solo round: encrypting pick ${pick} (${colour(pick)})`);
  const enc = await encryptPick(p, pick);
  const tx = await p.game.playSolo(enc.encryptedValues[0], enc.inputProof);
  log(`  playSolo tx ${tx.hash}`);
  const rc = await tx.wait();
  const id = await roundIdFrom(p.game, rc);
  log(
    `  round #${id}: joined, 6 bots added, encrypted ball dropped and every pick scored in one tx, gas ${rc.gasUsed}`,
  );

  await settleSolo(p, id, pick);
}

/** Reveal the ball with the KMS proof, settle and claim a closed round, then check the player's own points. */
async function settleSolo(p, id, pick) {
  const handles = await revealHandlesOf(p.game, id);
  const pub = await retry(() => p.sdk.decryption.decryptPublicValues(handles), "public decrypt");
  log(`  KMS revealed [ball, total points]:`, Object.values(pub.clearValues).map(String).join(", "));

  const tx2 = await p.game.settleAndClaim(id, pub.abiEncodedClearValues, pub.decryptionProof);
  const rc2 = await tx2.wait();
  log(`  settleAndClaim tx ${tx2.hash}, gas ${rc2.gasUsed}`);

  // The read node can trail the one that mined the claim: wait until it shows the round settled.
  const r = await retry(
    async () => {
      const v = await p.game.getRound(id);
      if (Number(v.status) !== 3) throw new Error("round not settled yet on the read node");
      return v;
    },
    "settled round",
    20,
    3000,
  );
  const mine = await decryptMine(p, id);
  log(
    `  RESULT ball=${r.clearTarget} totalPoints=${r.clearPoints} pointValue=${Number(r.pointValue) / 1e6} refund=${r.refund}`,
  );
  log(`  MINE pick=${mine.pick} points=${mine.points} payout=${Number(mine.payout) / 1e6} cCHIP`);
  if (pick !== undefined && Number(mine.pick) !== pick)
    throw new Error(`${p.tag}pick mismatch: got ${mine.pick}, want ${pick}`);
  checkPoints(p, Number(mine.points), POINTS(Number(mine.pick), Number(r.clearTarget)));
}

async function playSoloRounds() {
  const p = makePlayer(accountIndex);
  log(`player ${p.wallet.address}, game ${gameDep.address}, chip ${chipDep.address}`);
  await setup(p);
  // Finish solo rounds an earlier, interrupted run closed but never settled and claimed.
  for (const id of (await p.game.unclaimedRounds(p.wallet.address)).map(Number)) {
    const r = await p.game.getRound(id);
    if (!r.solo || Number(r.status) < 2) continue;
    log(`== round #${id} was left unclaimed by an earlier run: settling it now`);
    await settleSolo(p, id);
  }
  await playOne(p, 7); // RED
  await playOne(p, 4); // GREEN
  log(`cCHIP balance (decrypted): ${Number(await balance(p)) / 1e6}`);
}

/**
 * If the live round is still open but past its deadline, nobody can join it (joinLive reverts with RoundExpired).
 * When neither account is in it, close it so the next joinLive opens a new round. When an account is in it, leave it:
 * the script then plays that round (both accounts in it) or stops with a clear message (only one account in it).
 */
async function closeExpiredLiveRound(p0, players) {
  const open = Number(await p0.game.liveRound());
  if (open === 0) return;
  const r = await p0.game.getRound(open);
  if (Number(r.status) !== 1) return; // not Open: the next joinLive opens a new round
  const now = (await provider.getBlock("latest")).timestamp;
  if (now < Number(r.deadline)) return; // still running: the accounts can join it
  const inIt = [];
  for (const p of players) inIt.push((await p0.game.getEntry(open, p.wallet.address)).joined);
  if (inIt.every(Boolean)) return; // both accounts are in it: the steps below close and settle it
  if (inIt.some(Boolean)) {
    const p = players[inIt.indexOf(false)];
    throw new Error(
      `live round #${open} is past its deadline and only one account is in it, so ${p.tag.trim()} cannot join it. ` +
        `Close it, settle it and claim it first (close, then settleAndClaim), then run this again.`,
    );
  }
  log(`live round #${open} is past its deadline and neither account is in it: closing it so a new round can open`);
  try {
    const tx = await p0.game.close(open);
    log(`${p0.tag}close tx ${tx.hash}`);
    const rc = await tx.wait();
    log(`round #${open} closed, gas ${rc.gasUsed}`);
  } catch (e) {
    // Someone else may have closed it first (RoundNotOpen); otherwise it is a real error.
    const closedByOther = e?.revert?.name === "RoundNotOpen" || Number((await p0.game.getRound(open)).status) !== 1;
    if (!closedByOther) throw e;
    log(`round #${open} was already closed by someone else`);
  }
}

async function playLiveRound() {
  const players = [makePlayer(0, "[account 0] "), makePlayer(1, "[account 1] ")];
  const [p0] = players;
  const picks = [3, 8]; // account 0 plays RED, account 1 plays GREEN
  log(`== live round with 2 humans: account 0 ${players[0].wallet.address}, account 1 ${players[1].wallet.address}`);
  log(`game ${gameDep.address}, chip ${chipDep.address}`);

  // This script never sends ETH: stop with a clear message if an account cannot pay its gas.
  const fees = await provider.getFeeData();
  const feePerGas = fees.maxFeePerGas ?? fees.gasPrice ?? 0n;
  for (const [i, p] of players.entries()) {
    const eth = await provider.getBalance(p.wallet.address);
    const needed = LIVE_GAS_BUDGET[i] * feePerGas * 2n;
    if (eth < needed) {
      console.log(
        `\nAccount ${p.index} (${p.wallet.address}) has ${formatEther(eth)} Sepolia ETH.\n` +
          `At the current gas price it needs about ${formatEther(needed)} Sepolia ETH to pay gas in a live round.\n` +
          `Send Sepolia ETH to ${p.wallet.address} (from a Sepolia faucet or another account), then run this again.\n` +
          `This script does not send ETH.`,
      );
      process.exit(1);
    }
  }

  for (const p of players) await setup(p);
  for (const p of players) await ensureStake(p);

  // Encrypt both picks before the first join, so the second join lands well before a 60 s deadline.
  const encs = [];
  for (const [i, p] of players.entries()) {
    log(`${p.tag}encrypting pick ${picks[i]} (${colour(picks[i])})`);
    encs.push(await encryptPick(p, picks[i]));
  }

  // Owner only: make this round short. liveDuration is read when a round opens, so it can be set back right after.
  let oldDuration = null;
  if ((await p0.game.owner()).toLowerCase() === p0.wallet.address.toLowerCase()) {
    const current = await p0.game.liveDuration();
    if (current !== 60n) {
      const tx = await p0.game.setLiveDuration(60);
      await tx.wait();
      oldDuration = current;
      log(`${p0.tag}owns the game: live round length set from ${current} s to 60 s (setLiveDuration tx ${tx.hash})`);
    }
  } else {
    log(`account 0 does not own the game: the round runs for the current length (${await p0.game.liveDuration()} s)`);
  }

  let id;
  const joinedNow = [];
  try {
    // joinLive reverts with RoundExpired while an expired live round is still open. If neither account is in it,
    // close it first (anyone can), so the first join below opens a new round.
    await closeExpiredLiveRound(p0, players);

    for (const [i, p] of players.entries()) {
      // A run that stopped early may have left this account in the open live round already.
      const open = Number(await p.game.liveRound());
      if (open !== 0 && (await p.game.getEntry(open, p.wallet.address)).joined) {
        log(`${p.tag}already in live round #${open}, not joining again`);
        joinedNow.push(false);
        id ??= open;
        if (id !== open) throw new Error(`the two accounts are in different rounds (#${id} and #${open})`);
        continue;
      }
      // Headroom like the frontend: a join can open a new round, or become the 13th and close it, depending on what
      // lands first.
      const handle = encs[i].encryptedValues[0];
      const estimate = await p.game.joinLive.estimateGas(handle, encs[i].inputProof);
      const humans = open === 0 ? 0 : Number((await p.game.getRound(open)).humans);
      const headroom = (estimate * 5n) / 4n;
      const gasLimit = humans >= 9 && headroom < JOIN_AND_CLOSE_GAS ? JOIN_AND_CLOSE_GAS : headroom;
      const tx = await p.game.joinLive(handle, encs[i].inputProof, { gasLimit });
      log(`${p.tag}joinLive tx ${tx.hash}`);
      const rc = await tx.wait();
      const joined = await roundIdFrom(p.game, rc);
      log(`${p.tag}joined live round #${joined}, gas ${rc.gasUsed}`);
      joinedNow.push(true);
      id ??= joined;
      if (id !== joined) throw new Error(`the two accounts are in different rounds (#${id} and #${joined})`);
    }
  } finally {
    if (oldDuration !== null) {
      const tx = await p0.game.setLiveDuration(oldDuration);
      await tx.wait();
      log(`${p0.tag}live round length set back to ${oldDuration} s for later rounds (setLiveDuration tx ${tx.hash})`);
    }
  }

  // Wait for the deadline, then close: bots fill the crowd and the encrypted ball drops.
  const deadline = Number((await p0.game.getRound(id)).deadline);
  for (;;) {
    if (Number((await p0.game.getRound(id)).status) !== 1) {
      log(`round #${id} is already closed`);
      break;
    }
    const now = (await provider.getBlock("latest")).timestamp;
    if (now >= deadline) {
      try {
        const tx = await p0.game.close(id);
        log(`${p0.tag}close tx ${tx.hash}`);
        const rc = await tx.wait();
        log(`round #${id} closed: bots added, encrypted ball dropped and every pick scored, gas ${rc.gasUsed}`);
        break;
      } catch (e) {
        // Someone else may have closed it first; otherwise it is a real error.
        if (Number((await p0.game.getRound(id)).status) === 1) throw e;
        continue;
      }
    }
    log(`  round #${id}: waiting for the deadline (${deadline - now} s left)…`);
    await sleep(Math.min(15, deadline - now + 2) * 1000);
  }

  // Settle: the KMS publicly decrypts [ball, total points] with a proof the contract checks.
  let cleartexts = "0x";
  let proof = "0x";
  if (Number((await p0.game.getRound(id)).status) === 2) {
    const handles = await revealHandlesOf(p0.game, id);
    const pub = await retry(() => p0.sdk.decryption.decryptPublicValues([...handles]), "public decrypt");
    log(`KMS revealed [ball, total points]:`, Object.values(pub.clearValues).map(String).join(", "));
    cleartexts = pub.abiEncodedClearValues;
    proof = pub.decryptionProof;
  }

  // Account 0 settles and claims in one tx (as the app does); account 1 then only claims (the round is settled).
  for (const p of players) {
    if ((await p.game.getEntry(id, p.wallet.address)).claimed) {
      log(`${p.tag}already claimed round #${id}`);
      continue;
    }
    const tx = await p.game.settleAndClaim(id, cleartexts, proof);
    const rc = await tx.wait();
    log(`${p.tag}settleAndClaim tx ${tx.hash}, gas ${rc.gasUsed}`);
  }

  // The read node can trail the one that mined the claims: wait until it shows the round settled.
  const r = await retry(
    async () => {
      const v = await p0.game.getRound(id);
      if (Number(v.status) !== 3) throw new Error("round not settled yet on the read node");
      return v;
    },
    "settled round",
    20,
    3000,
  );
  log(
    `RESULT round #${id} humans=${r.humans} bots=${r.bots} ball=${r.clearTarget} totalPoints=${r.clearPoints} pointValue=${Number(r.pointValue) / 1e6} refund=${r.refund}`,
  );

  // Each account user-decrypts only its own entry.
  for (const [i, p] of players.entries()) {
    const mine = await decryptMine(p, id);
    log(`${p.tag}MINE pick=${mine.pick} points=${mine.points} payout=${Number(mine.payout) / 1e6} cCHIP`);
    if (joinedNow[i] && Number(mine.pick) !== picks[i])
      throw new Error(`${p.tag}pick mismatch: got ${mine.pick}, want ${picks[i]}`);
    checkPoints(p, Number(mine.points), POINTS(Number(mine.pick), Number(r.clearTarget)));
  }
}

if (LIVE) await playLiveRound();
else await playSoloRounds();

log("E2E OK");
process.exit(0);
