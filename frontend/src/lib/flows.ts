import { AbiCoder, type ContractTransactionReceipt, type Contract } from "ethers";
import { chipRead, chipWrite, gameRead, gameWrite, getRound, revertName, Status, toRound } from "./chain";
import { CHIP_ADDRESS, ENTRY_FEE, GAME_ADDRESS } from "./config";
import { decryptAggregate, decryptMine, encryptMove } from "./fhe";

export type StepState = "todo" | "active" | "done" | "error";
export type Step = { label: string; detail?: string; state: StepState; tx?: string };
export type Progress = (index: number, patch: Partial<Step>) => void;

/** Reveal and claim. The claim is sent before the ball is shown: everyone claims, win or lose, which is what
 *  makes winners and losers look the same onchain. */
export const SETTLE_STEPS = [
  "Reveal the ball: the KMS decrypts only the ball and the total points",
  "Claim your encrypted share: everyone claims, win or lose",
  "See where the ball landed and your result, privately",
];

export const PLAY_STEPS = [
  "Encrypt your pick in the browser",
  "Submit the ciphertext to Sepolia",
  "Drop an encrypted ball, score every pick on ciphertexts",
  ...SETTLE_STEPS,
];

const CLOSE_STEP = "Close the round: bots join and the encrypted ball drops";

export const LIVE_STEPS = [
  "Encrypt your pick in the browser",
  "Submit the ciphertext to Sepolia",
  "Wait for the timer to end",
  CLOSE_STEP,
  ...SETTLE_STEPS,
];
/** Index of the close step in LIVE_STEPS: the reveal and claim steps follow it. */
export const LIVE_CLOSE_INDEX = 3;

/** Close a live round that has ended, then reveal and claim. */
export const CLOSE_STEPS = [CLOSE_STEP, ...SETTLE_STEPS];

function roundIdFrom(game: Contract, rc: ContractTransactionReceipt | null): number {
  for (const log of rc?.logs ?? []) {
    try {
      const parsed = game.interface.parseLog(log);
      if (parsed?.name === "Joined" || parsed?.name === "RoundClosed") return Number(parsed.args[0]);
    } catch {
      /* not ours */
    }
  }
  throw new Error("Could not find the round id in the transaction logs");
}

const FAUCET_COOLDOWN = 3600n;

export type StakeCheck = { faucet: boolean; balance: bigint | null };

/**
 * Makes sure the next stake will actually arrive. ERC-7984 transfers never revert on a low balance (they move 0),
 * and an entry whose stake did not arrive scores nothing, so check the encrypted balance first:
 * first visit -> faucet (100 cCHIP + game authorized as operator); balance below the stake -> faucet if it is off
 * cooldown, otherwise stop with a clear message. If the balance cannot be decrypted (relayer down, signature
 * declined), play anyway: the contract stays safe either way.
 */
export async function ensureStake(player: string, onStatus?: (msg: string) => void): Promise<StakeCheck> {
  // Read through the wallet's own node: right after a faucet claim the public read RPC can still show the old state.
  const chip = await chipWrite();
  const [operator, last] = await Promise.all([
    chip.isOperator(player, GAME_ADDRESS) as Promise<boolean>,
    chip.lastFaucetClaim(player) as Promise<bigint>,
  ]);
  if (!operator || last === 0n) {
    onStatus?.("Claiming 100 free cCHIP…");
    await faucetUnlessJustClaimed(chip, player, last);
    return { faucet: true, balance: null };
  }
  let balance: bigint;
  try {
    onStatus?.("Checking your encrypted cCHIP balance (sign once, it's free)…");
    // Short budget: if the relayer is slow, play anyway rather than keep the player waiting.
    balance = await revealBalance(player, chip, { attempts: 4, delayMs: 3000, timeoutMs: 25_000 });
  } catch {
    return { faucet: false, balance: null };
  }
  if (balance >= ENTRY_FEE) return { faucet: false, balance };
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (now >= last + FAUCET_COOLDOWN) {
    onStatus?.("Balance below the 10 cCHIP stake: claiming 100 free cCHIP…");
    try {
      await faucetUnlessJustClaimed(chip, player, last);
    } catch (e) {
      if (revertName(e) === "FaucetCooldown" || /revert/i.test(String((e as Error)?.message ?? e)))
        throw new Error(
          "Your encrypted balance is below the 10 cCHIP stake and the faucet is still cooling down. Try again in a minute.",
        );
      throw e;
    }
    return { faucet: true, balance: null };
  }
  const mins = Number((last + FAUCET_COOLDOWN - now + 59n) / 60n);
  throw new Error(
    `Your encrypted balance is below the 10 cCHIP stake, so this entry could not score. The faucet refills in ${mins} min.`,
  );
}

/**
 * Claim the faucet. If that fails because another claim landed meanwhile (for example the header's "+100 free"
 * clicked just before Play), the chips are there and that is fine: detect it by re-reading lastFaucetClaim through
 * the wallet's node and comparing with the value read before. Anything else is rethrown.
 */
async function faucetUnlessJustClaimed(chip: Contract, player: string, lastBefore: bigint): Promise<void> {
  try {
    await claimFaucet();
  } catch (e) {
    if ((e as { code?: unknown })?.code === "ACTION_REJECTED" || (e as { code?: unknown })?.code === 4001) throw e;
    for (let i = 0; i < 5; i++) {
      try {
        if (((await chip.lastFaucetClaim(player)) as bigint) !== lastBefore) return;
      } catch {
        /* try again */
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    throw e;
  }
}

export async function claimFaucet(onTx?: (hash: string) => void) {
  const chip = await chipWrite();
  const tx = await chip.faucet();
  onTx?.(tx.hash);
  await tx.wait();
}

export type MyResult = { pick: number; points: number | null; payout: bigint | null; claimed: boolean };

/**
 * User-decrypts the player's own pick, points and payout (nobody else can).
 * `knownClaimed`: the claim is mined (or was already done). The public read RPC can still show the entry before the
 * claim, so wait until it shows the claim (the payout handle is set by the claim), and report it as claimed.
 */
export async function readMyResult(roundId: number, player: string, knownClaimed = false): Promise<MyResult> {
  const e = knownClaimed
    ? await poll(
        () => gameRead.getEntry(roundId, player),
        (v) => Boolean(v.claimed),
        "your claim to show up",
      )
    : await gameRead.getEntry(roundId, player);
  const dec = await decryptMine([
    { handle: e.pick, contract: GAME_ADDRESS },
    { handle: e.points, contract: GAME_ADDRESS },
    { handle: e.payout, contract: GAME_ADDRESS },
  ]);
  const get = (h: string) => dec[String(h).toLowerCase()];
  const points = get(e.points);
  const payout = get(e.payout);
  return {
    pick: Number(get(e.pick) ?? 0),
    points: points === undefined ? null : Number(points),
    payout: payout === undefined ? null : BigInt(payout as bigint),
    claimed: knownClaimed || Boolean(e.claimed),
  };
}

/** Poll a read until it satisfies `ok`. The public read RPC can trail the wallet's RPC by a block or two. */
async function poll<T>(
  read: () => Promise<T>,
  ok: (v: T) => boolean,
  what: string,
  attempts = 25,
  delayMs = 1500,
): Promise<T> {
  for (let i = 0; i < attempts; i++) {
    try {
      const v = await read();
      if (ok(v)) return v;
    } catch {
      /* lagging node, try again */
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  throw new Error(`Timed out waiting for ${what}. The RPC may be lagging, try again in a moment.`);
}

/**
 * The last three steps of a round: public-decrypt the aggregate (ball + total points), settleAndClaim, then
 * user-decrypt the player's own result. The ball is handed to `onBall` only once the claim is mined, so a player
 * commits to claiming before seeing the outcome (everyone claims, so winners and losers look the same onchain).
 * Someone who did not play the round can still publish its result (finalize); they get `null` back.
 */
export async function settleClaimReveal(
  roundId: number,
  player: string,
  progress: Progress,
  offset = 0,
  knownPlayer = false,
  onBall?: (ball: number) => void,
): Promise<MyResult | null> {
  const game = await gameWrite();
  progress(offset, { state: "active", detail: "Waiting for the KMS to decrypt the ball and the total points…" });
  const round = await poll(
    () => gameRead.getRound(roundId),
    (r) => Number(r.status) >= 2,
    "the round to close",
  );
  const status = Number(round.status);
  // knownPlayer: we just played this round ourselves, so don't let a lagging node say otherwise.
  const entry = knownPlayer
    ? await poll(
        () => gameRead.getEntry(roundId, player),
        (e) => Boolean(e.joined),
        "your entry to show up",
      )
    : await gameRead.getEntry(roundId, player);
  const joined = Boolean(entry.joined);
  const mustClaim = joined && !entry.claimed;
  let cleartexts = "0x";
  let proof = "0x";
  let ball = Number(round.clearTarget);
  if (status === 2) {
    const handles = await poll(
      async () => (await gameRead.revealHandles(roundId)) as string[],
      (hs) => hs.length > 0 && hs.every((h) => !/^0x0+$/.test(h)),
      "the round's aggregate handles",
    );
    const res = await decryptAggregate(handles);
    cleartexts = res.abiEncodedClearValues;
    proof = res.decryptionProof;
    const [b] = AbiCoder.defaultAbiCoder().decode(["uint256", "uint256"], cleartexts);
    ball = Number(b);
  }
  const later = mustClaim ? ". The ball is shown once your claim is mined." : "";
  progress(offset, {
    state: "done",
    detail: (status === 2 ? "KMS proof ready" : "Already revealed onchain") + later,
  });

  if (!joined) {
    // Not a player: publish the result for everyone if nobody has yet. There is nothing to claim.
    if (status === 2) {
      progress(offset + 1, { state: "active", detail: "Confirm in your wallet" });
      const tx = await game.finalize(roundId, cleartexts, proof);
      progress(offset + 1, { detail: "Verifying the KMS proof onchain…", tx: tx.hash });
      await tx.wait();
      await poll(
        () => gameRead.getRound(roundId),
        (r) => Number(r.status) === 3,
        "the result to show up",
      );
      progress(offset + 1, { state: "done", detail: "Result published for everyone (you did not play this round)" });
    } else {
      progress(offset + 1, { state: "done", detail: "Nothing to claim: you did not play this round" });
    }
    onBall?.(ball);
    progress(offset + 2, { state: "done", detail: "No private result: you did not play this round" });
    return null;
  }

  if (mustClaim) {
    progress(offset + 1, { state: "active", detail: "Confirm in your wallet. Everyone claims, win or lose." });
    const tx = await game.settleAndClaim(roundId, cleartexts, proof);
    progress(offset + 1, { detail: "Verifying the KMS proof onchain…", tx: tx.hash });
    await tx.wait();
    onBall?.(ball); // claimed: now the ball can land
    progress(offset + 1, { state: "done", detail: "Payout sent as an encrypted amount" });
  } else {
    onBall?.(ball);
    progress(offset + 1, { state: "done", detail: "Already claimed" });
  }

  progress(offset + 2, { state: "active", detail: "Sign once to decrypt your own values" });
  // The claim is mined (or was already done): never let a lagging read RPC report it as unclaimed.
  const mine = await readMyResult(roundId, player, true);
  progress(offset + 2, { state: "done", detail: "Only you can see this" });
  return mine;
}

export async function playSolo(pick: number, player: string, progress: Progress, onBall?: (ball: number) => void) {
  progress(0, { state: "active", detail: "Generating ciphertext + ZK proof" });
  const enc = await encryptMove(pick, player);
  progress(0, { state: "done", detail: "Encrypted locally, the plaintext never leaves your browser" });

  const game = await gameWrite();
  progress(1, { state: "active", detail: "Confirm in your wallet" });
  const tx = await game.playSolo(enc.handle, enc.inputProof);
  progress(1, { detail: "Waiting for confirmation…", tx: tx.hash });
  progress(2, { state: "active", detail: "6 house bots join with FHE-random picks, then the ball drops" });
  const rc = await tx.wait();
  const roundId = roundIdFrom(game, rc);
  progress(1, { state: "done", detail: `Round #${roundId}` });
  progress(2, { state: "done", detail: "Every pick scored on ciphertexts, nobody knows where the ball is" });

  const mine = await settleClaimReveal(roundId, player, progress, 3, true, onBall);
  return { roundId, mine };
}

/** Wait until the public read RPC shows the round at least at `minStatus` (it can trail the wallet's node). */
export async function waitRound(roundId: number, minStatus: number) {
  const r = await poll(
    () => gameRead.getRound(roundId),
    (v) => Number(v.status) >= minStatus,
    "the round to update",
  );
  return toRound(r);
}

/** A join that becomes the 13th closes the round in the same transaction: about 13M gas instead of about 3M. */
const JOIN_AND_CLOSE_GAS = 15_000_000n;
/** From this many humans already in the round, other joins landing first could make this one the 13th. */
const NEAR_FULL_HUMANS = 9;
/** 2^24, the per-transaction gas cap of EIP-7825: stay under it in case Sepolia enforces it. */
const TX_GAS_CAP = 16_777_216n;

/**
 * Gas limit for joinLive. Its cost depends on the round when the transaction lands, not when it was estimated: if
 * other players join first, this entry can be the 13th and close the round (JOIN_AND_CLOSE_GAS), and if the round
 * closes first, this join opens a new one (a little more than a plain join). The wallet would otherwise get the bare
 * estimate, so add headroom, and cover the auto-close near a full round. Gas a transaction does not use is not charged.
 */
async function joinGasLimit(game: Contract, handle: string, inputProof: string): Promise<bigint> {
  const estimate: bigint = await game.joinLive.estimateGas(handle, inputProof);
  let limit = (estimate * 5n) / 4n;
  try {
    const open = Number(await game.liveRound());
    if (open !== 0 && (await getRound(open)).humans >= NEAR_FULL_HUMANS && limit < JOIN_AND_CLOSE_GAS)
      limit = JOIN_AND_CLOSE_GAS;
  } catch {
    // Could not read the round: the estimate plus headroom still covers a join that does not close it.
  }
  if (limit > TX_GAS_CAP) limit = estimate > TX_GAS_CAP ? estimate : TX_GAS_CAP;
  return limit;
}

export async function joinLive(pick: number, player: string, progress: Progress) {
  progress(0, { state: "active", detail: "Generating ciphertext + ZK proof" });
  const enc = await encryptMove(pick, player);
  progress(0, { state: "done", detail: "Encrypted locally" });
  const game = await gameWrite();
  const gasLimit = await joinGasLimit(game, enc.handle, enc.inputProof);
  progress(1, { state: "active", detail: "Confirm in your wallet" });
  const tx = await game.joinLive(enc.handle, enc.inputProof, { gasLimit });
  progress(1, { detail: "Waiting for confirmation…", tx: tx.hash });
  const rc = await tx.wait();
  const roundId = roundIdFrom(game, rc);
  progress(1, { state: "done", detail: `Joined round #${roundId}` });
  // The 13th player's join closes a full round in the same transaction.
  const closed = (rc?.logs ?? []).some((log: Parameters<Contract["interface"]["parseLog"]>[0]) => {
    try {
      return game.interface.parseLog(log)?.name === "RoundClosed";
    } catch {
      return false;
    }
  });
  if (closed) {
    progress(2, { state: "done", detail: "The round filled up with your entry" });
    progress(LIVE_CLOSE_INDEX, { state: "done", detail: "Your join closed the full round", tx: tx.hash });
  } else
    progress(2, {
      state: "active",
      detail: "Your pick is locked in. When the timer ends, press Close & reveal.",
    });
  return { roundId, closed };
}

/**
 * Close a live round whose timer has ended (anyone can). If someone else closed it first (RoundNotOpen, or a
 * reverted race), that is fine: the round is closed either way, so carry on. Returns the tx hash, or null.
 */
export async function closeRound(roundId: number, progress?: Progress, index = 0): Promise<string | null> {
  const game = await gameWrite();
  for (let attempt = 0; ; attempt++) {
    progress?.(index, { state: "active", detail: "Confirm in your wallet" });
    try {
      const tx = await game.close(roundId);
      progress?.(index, { detail: "Bots join and the encrypted ball drops…", tx: tx.hash });
      await tx.wait();
      progress?.(index, { state: "done", detail: "Closed: the ball is drawn, still encrypted" });
      return tx.hash as string;
    } catch (e) {
      const code = (e as { code?: unknown })?.code;
      if (code === "ACTION_REJECTED" || code === 4001) throw e;
      // The last block can be a few seconds behind the clock: wait for the next one.
      if (revertName(e) === "RoundStillRunning" && attempt < 5) {
        progress?.(index, { detail: "Waiting for the next block…" });
        await new Promise((r) => setTimeout(r, 6000));
        continue;
      }
      // Read through the wallet's node: it already has the other player's close.
      let status = 0;
      try {
        status = Number((await game.getRound(roundId)).status);
      } catch {
        /* keep the original error */
      }
      if (status >= Status.Revealing) {
        progress?.(index, { state: "done", detail: "Someone already closed this round." });
        return null;
      }
      throw e;
    }
  }
}

export type RevealCheck = {
  kmsBall: number;
  kmsTotal: number;
  chainBall: number;
  chainTotal: number;
  match: boolean;
};

/**
 * Anyone can check a settled round: ask the KMS again for the public decryption of the round's two reveal handles
 * and compare it with the cleartexts the contract stored after FHE.checkSignatures accepted the KMS proof.
 */
export async function verifyReveal(roundId: number): Promise<RevealCheck> {
  const [handles, round] = await Promise.all([gameRead.revealHandles(roundId) as Promise<string[]>, getRound(roundId)]);
  if (round.status !== Status.Settled) throw new Error("This round is not settled yet.");
  const res = await decryptAggregate(handles, 3);
  const [ball, total] = AbiCoder.defaultAbiCoder().decode(["uint256", "uint256"], res.abiEncodedClearValues);
  const kmsBall = Number(ball);
  const kmsTotal = Number(total);
  return {
    kmsBall,
    kmsTotal,
    chainBall: round.clearTarget,
    chainTotal: round.clearPoints,
    match: kmsBall === round.clearTarget && kmsTotal === round.clearPoints,
  };
}

export async function revealBalance(
  player: string,
  chip: Contract = chipRead,
  budget?: { attempts: number; delayMs: number; timeoutMs: number },
) {
  const handle = (await chip.confidentialBalanceOf(player)) as string;
  if (/^0x0+$/.test(handle)) return 0n;
  const dec = await decryptMine([{ handle, contract: CHIP_ADDRESS }], budget);
  return BigInt((dec[handle.toLowerCase()] as bigint) ?? 0n);
}
