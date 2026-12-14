import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  chipRead,
  chipWrite,
  connectWallet,
  currentAccount,
  explain,
  gameRead,
  getRound,
  hasWallet,
  onWalletChange,
  recentRounds,
  Status,
  type RoundView,
} from "./lib/chain";
import {
  CHIP_ADDRESS,
  DISCLAIMER,
  ENTRY_FEE,
  GAME_ADDRESS,
  ONCHAIN_DISCLAIMER,
  REPO_URL,
  SOURCE_EXPLORER,
} from "./lib/config";
import {
  claimFaucet,
  CLOSE_STEPS,
  closeRound,
  ensureStake,
  joinLive,
  LIVE_CLOSE_INDEX,
  LIVE_STEPS,
  PLAY_STEPS,
  playSolo,
  readMyResult,
  revealBalance,
  SETTLE_STEPS,
  settleClaimReveal,
  waitRound,
  type MyResult,
  type Step,
} from "./lib/flows";
import { chips, COLOUR_NAME, colourOf, countdown, short } from "./lib/format";
import { Stepper } from "./components/Stepper";
import { Result } from "./components/Result";
import { ChainView } from "./components/ChainView";
import { History } from "./components/History";
import { Wheel } from "./components/Wheel";

type Mine = { round: RoundView; joined: boolean; claimed: boolean };

const newSteps = (labels: string[]): Step[] => labels.map((label) => ({ label, state: "todo" }));

export default function App() {
  const [account, setAccount] = useState<string | null>(null);
  // The account as of the last render, for the wallet listener (registered once).
  const accountRef = useRef<string | null>(null);
  accountRef.current = account;
  const [pick, setPick] = useState<number | null>(null);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [onboarded, setOnboarded] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  busyRef.current = busy;
  const [toast, setToast] = useState<string | null>(null);

  // The big wheel: a ball rolls while the encrypted result is computed, then lands where the KMS says.
  const [rolling, setRolling] = useState(false);
  const [ball, setBall] = useState<number | null>(null);
  // The slot a past round's player picked, shown with that round's ball. Never changes the next play's pick.
  const [highlight, setHighlight] = useState<{ slot: number; round: number } | null>(null);
  // Status line while getting ready to play (faucet / balance check), before the stepper exists.
  const [prep, setPrep] = useState<string | null>(null);

  const [steps, setStepsState] = useState<Step[] | null>(null);
  // Mirrors whether a stepper is on screen, so errors raised before it exists still reach the user.
  const stepsShown = useRef(false);
  const setSteps = (next: Step[] | null | ((prev: Step[] | null) => Step[] | null)) => {
    if (typeof next !== "function") stepsShown.current = next !== null;
    setStepsState(next);
  };
  // Bumped whenever the focused round changes, so a slow decryption never lands on another round.
  const focusReq = useRef(0);
  const [flowError, setFlowError] = useState<string | null>(null);
  const [flowTitle, setFlowTitle] = useState("");
  // A live round joined in the stepper on screen, waiting for its timer: then "Close & reveal" continues the flow.
  const [liveWait, setLiveWait] = useState<{ roundId: number; deadline: number } | null>(null);

  const [focus, setFocus] = useState<RoundView | null>(null);
  const [focusMine, setFocusMine] = useState<MyResult | null>(null);
  const [focusPlayed, setFocusPlayed] = useState<boolean | null>(null);
  const [focusClaimed, setFocusClaimed] = useState<boolean | null>(null);
  const [focusDecryptError, setFocusDecryptError] = useState(false);

  const [live, setLive] = useState<RoundView | null>(null);
  const [rounds, setRounds] = useState<RoundView[]>([]);
  const [mine, setMine] = useState<Mine[]>([]);
  const [now, setNow] = useState(Math.floor(Date.now() / 1000));

  const deployed = !/^0x0+$/.test(GAME_ADDRESS);

  // Read the disclaimer back from the deployed contract, so the page shows it is really onchain.
  const [onchain, setOnchain] = useState<"idle" | "ok" | "mismatch" | "error">("idle");
  useEffect(() => {
    if (!deployed) return;
    Promise.all([gameRead.DISCLAIMER() as Promise<string>, chipRead.DISCLAIMER() as Promise<string>])
      .then((texts) => {
        const ok = texts.every((t) => t === ONCHAIN_DISCLAIMER);
        if (!ok) console.warn("Onchain DISCLAIMER() differs from the app's copy", texts);
        setOnchain(ok ? "ok" : "mismatch");
      })
      .catch(() => setOnchain("error"));
  }, [deployed]);
  const onchainNote =
    onchain === "ok" ? (
      <>
        {" "}
        (just read from{" "}
        <a href={`${SOURCE_EXPLORER}/address/${GAME_ADDRESS}?tab=read_write_contract`} target="_blank" rel="noreferrer">
          the game
        </a>{" "}
        and{" "}
        <a href={`${SOURCE_EXPLORER}/address/${CHIP_ADDRESS}?tab=read_write_contract`} target="_blank" rel="noreferrer">
          cCHIP
        </a>{" "}
        contracts ✓).
      </>
    ) : onchain === "mismatch" ? (
      " (the deployed contracts return a different text than this page expects)."
    ) : onchain === "error" ? (
      " (could not read it from Sepolia right now)."
    ) : (
      "."
    );

  // ---------------------------------------------------------------- data
  const refresh = useCallback(async () => {
    if (!deployed) return;
    try {
      const [liveId, recent] = await Promise.all([gameRead.liveRound() as Promise<bigint>, recentRounds(25)]);
      setLive(liveId === 0n ? null : await getRound(Number(liveId)));
      setRounds(recent);
      if (account) {
        // The last 8 rounds, plus every round still waiting to be claimed (so winnings are never stranded).
        const [all, pending] = await Promise.all([
          gameRead.playerRounds(account) as Promise<bigint[]>,
          gameRead.unclaimedRounds(account) as Promise<bigint[]>,
        ]);
        const ids = [...new Set([...all.map(Number).slice(-8), ...pending.map(Number)])].sort((a, b) => b - a);
        const list = await Promise.all(
          ids.map(async (id) => {
            const [round, entry] = await Promise.all([getRound(id), gameRead.getEntry(id, account)]);
            return { round, joined: Boolean(entry.joined), claimed: Boolean(entry.claimed) };
          }),
        );
        if (accountRef.current !== account) return; // the wallet switched account meanwhile
        setMine(list);
        const [op, last] = await Promise.all([
          chipRead.isOperator(account, GAME_ADDRESS),
          chipRead.lastFaucetClaim(account),
        ]);
        setOnboarded(Boolean(op) && BigInt(last) > 0n);
      }
    } catch (e) {
      console.warn("refresh failed", e);
    }
  }, [account, deployed]);

  useEffect(() => {
    currentAccount()
      .then(setAccount)
      .catch(() => undefined);
    onWalletChange(() => {
      setBalance(null);
      currentAccount()
        .then((next) => {
          // Another account (not just another network): the focused entry, the live stepper and its
          // "Close & reveal" belong to the previous one, so drop them. A network switch (which the app itself asks
          // for before a decryption) keeps them, because the [account] effect would not reload them.
          // A flow still running keeps its stepper, so its error stays visible.
          if ((next ?? "").toLowerCase() !== (accountRef.current ?? "").toLowerCase()) {
            focusReq.current++; // drop any decryption still running for the previous account
            setFocusMine(null);
            setFocusPlayed(null);
            setFocusClaimed(null);
            setFocusDecryptError(false);
            setHighlight(null);
            setBall(null);
            setLiveWait(null);
            setMine([]);
            setOnboarded(null);
            if (!busyRef.current) {
              setSteps(null);
              setFlowError(null);
            }
          }
          setAccount(next);
        })
        .catch(() => undefined);
    });
  }, []);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 12_000);
    return () => clearInterval(t);
  }, [refresh]);

  // When the wallet connects or switches, reload the focused round's entry for the new account.
  const focusRef = useRef<RoundView | null>(null);
  focusRef.current = focus;
  useEffect(() => {
    const f = focusRef.current;
    if (!account || !f || busyRef.current) return;
    setFocusMine(null);
    setFocusPlayed(null);
    setFocusClaimed(null);
    setFocusDecryptError(false);
    loadMine(f, ++focusReq.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account]);

  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(t);
  }, []);

  // ---------------------------------------------------------------- flows
  const progress = (i: number, patch: Partial<Step>) =>
    setSteps((prev) => (prev ? prev.map((s, j) => (j === i ? { ...s, ...patch } : s)) : prev));

  const failActive = (e: unknown) => {
    setRolling(false);
    if (!stepsShown.current) setToast(explain(e));
    setFlowError(explain(e));
    setSteps((prev) => (prev ? prev.map((s) => (s.state === "active" ? { ...s, state: "error" } : s)) : prev));
  };

  async function withAccount(): Promise<string> {
    if (account) return account;
    const a = await connectWallet();
    setAccount(a);
    return a;
  }

  /** Faucet on the first visit, and never send a stake the balance cannot cover (it would silently score 0). */
  async function onboardIfNeeded(player: string) {
    try {
      const res = await ensureStake(player, setPrep);
      if (res.faucet) {
        setToast("100 cCHIP claimed. Balance is encrypted, reveal it any time.");
        setOnboarded(true);
      }
    } finally {
      setPrep(null);
    }
  }

  function choose(slot: number) {
    if (busy) return;
    setPick(slot);
    setBall(null);
    setHighlight(null);
  }

  function beginFlow(keepSteps = false) {
    focusReq.current++;
    if (!keepSteps) setSteps(null);
    setLiveWait(null);
    setBusy(true);
    setFlowError(null);
    setFocus(null);
    setFocusMine(null);
    setFocusPlayed(null);
    setFocusClaimed(null);
    setFocusDecryptError(false);
    // The wheel only ever shows the ball of the round being played or settled right now.
    setBall(null);
    setHighlight(null);
    setRolling(false);
  }

  async function startSolo() {
    if (pick === null) return setToast("Pick a slot on the wheel first.");
    beginFlow();
    try {
      const player = await withAccount();
      await onboardIfNeeded(player);
      setFlowTitle(`Solo round vs 6 bots · your pick ${pick} ${COLOUR_NAME[colourOf(pick)]}`);
      setSteps(newSteps(PLAY_STEPS));
      const soloProgress = (i: number, patch: Partial<Step>) => {
        // Step 2 is the closing transaction: the encrypted ball is rolling from here until the KMS reveals it.
        if (i === 2 && patch.state === "active") setRolling(true);
        progress(i, patch);
      };
      const { roundId, mine: res } = await playSolo(pick, player, soloProgress, (b) => {
        setRolling(false);
        setBall(b);
      });
      setFocus(await waitRound(roundId, Status.Settled));
      setFocusMine(res);
      setFocusPlayed(true);
      setFocusClaimed(res?.claimed ?? true);
      refresh();
    } catch (e) {
      failActive(e);
    } finally {
      setBalance(null); // a stake may have been taken even if a later step failed
      setBusy(false);
    }
  }

  async function startLive() {
    if (pick === null) return setToast("Pick a slot on the wheel first.");
    beginFlow();
    try {
      const player = await withAccount();
      await onboardIfNeeded(player);
      setFlowTitle(`Live round · your pick ${pick} ${COLOUR_NAME[colourOf(pick)]}`);
      setSteps(newSteps(LIVE_STEPS));
      const { roundId, closed } = await joinLive(pick, player, progress);
      refresh();
      if (closed) {
        // Our join filled the round and closed it: go straight on to the reveal and the claim.
        setRolling(true);
        await revealAndClaim(roundId, player, LIVE_CLOSE_INDEX + 1);
      } else {
        const round = await waitRound(roundId, Status.Open);
        // Only offer "Close & reveal" here if the wallet is still on the account that joined.
        if (accountRef.current?.toLowerCase() === player.toLowerCase())
          setLiveWait({ roundId, deadline: round.deadline });
      }
    } catch (e) {
      failActive(e);
    } finally {
      setBalance(null);
      setBusy(false);
    }
  }

  /** Reveal the ball (KMS), claim, and only then land the ball and decrypt the player's own result. */
  async function revealAndClaim(roundId: number, player: string, offset: number, knownPlayer = true) {
    const res = await settleClaimReveal(roundId, player, progress, offset, knownPlayer, (b) => {
      setRolling(false);
      setBall(b);
    });
    if (res && res.pick >= 1) setHighlight({ slot: res.pick, round: roundId }); // the slot picked in that round
    setFocus(await waitRound(roundId, Status.Settled));
    setFocusMine(res);
    setFocusPlayed(res !== null);
    setFocusClaimed(res?.claimed ?? null);
    refresh();
  }

  async function settle(round: RoundView) {
    beginFlow();
    try {
      const player = await withAccount();
      setFlowTitle(`Round #${round.id} · reveal and claim`);
      setSteps(newSteps(SETTLE_STEPS));
      // Roll the ball on the big wheel until the claim is mined: the player sees it only after claiming.
      setRolling(true);
      await revealAndClaim(round.id, player, 0, false);
    } catch (e) {
      failActive(e);
    } finally {
      setBalance(null); // a claim may have been paid even if a later step failed
      setBusy(false);
    }
  }

  /**
   * "Close & reveal": close a live round you joined once its timer has ended, then go straight on to the reveal
   * and the claim. Continues the live stepper on screen if it belongs to this round, otherwise starts a new one.
   */
  async function closeAndReveal(roundId: number) {
    if (busyRef.current) return setToast("Wait for the current round to finish first.");
    const continuing = liveWait?.roundId === roundId && stepsShown.current;
    beginFlow(continuing);
    try {
      const player = await withAccount();
      let offset = 0;
      if (continuing) {
        progress(2, { state: "done", detail: "Time is up" });
        offset = LIVE_CLOSE_INDEX;
      } else {
        setFlowTitle(`Round #${roundId} · close and reveal`);
        setSteps(newSteps(CLOSE_STEPS));
      }
      await closeRound(roundId, progress, offset);
      refresh();
      setRolling(true);
      await revealAndClaim(roundId, player, offset + 1);
    } catch (e) {
      failActive(e);
    } finally {
      setBalance(null);
      setBusy(false);
    }
  }

  /** Close a live round you did not join (anyone can). Its result can then be revealed with "Reveal the ball". */
  async function closeOnly(round: RoundView) {
    if (busyRef.current) return setToast("Wait for the current round to finish first.");
    setBusy(true);
    let closed: RoundView | null = null;
    try {
      await withAccount();
      setToast(`Closing round #${round.id}: bots join and the encrypted ball drops…`);
      await closeRound(round.id);
      closed = await waitRound(round.id, Status.Revealing);
      setToast(
        closed.status === Status.Revealing
          ? `Round #${round.id} is closed. Press “Reveal the ball” below to publish the result.`
          : `Round #${round.id} is already settled.`,
      );
      refresh();
    } catch (e) {
      setToast(explain(e));
    } finally {
      setBusy(false);
    }
    if (closed) await showRound(closed);
  }

  async function open(round: RoundView) {
    if (busy) return setToast("Wait for the current round to finish first.");
    await showRound(round);
  }

  async function showRound(round: RoundView) {
    const req = ++focusReq.current;
    setSteps(null);
    setLiveWait(null);
    setFocus(round);
    setFocusMine(null);
    setFocusPlayed(null);
    setFocusClaimed(null);
    setFocusDecryptError(false);
    setBall(null);
    setHighlight(null);
    document.getElementById("result")?.scrollIntoView({ behavior: "smooth" });
    await loadMine(round, req);
  }

  /**
   * Loads the connected player's entry in the focused round, and decrypts it once claimed. Before the claim the
   * player's own points stay hidden: everyone claims, win or lose, so winners and losers look the same onchain.
   */
  async function loadMine(round: RoundView, req: number) {
    if (!account) return;
    try {
      const entry = await gameRead.getEntry(round.id, account);
      if (focusReq.current !== req) return;
      setFocusPlayed(Boolean(entry.joined));
      setFocusClaimed(Boolean(entry.claimed));
      if (!entry.joined || !entry.claimed || round.status !== Status.Settled) return;
      const res = await readMyResult(round.id, account, true);
      if (focusReq.current === req) setFocusMine(res);
    } catch (e) {
      if (focusReq.current === req) {
        setFocusDecryptError(true);
        setToast(explain(e));
      }
    }
  }

  async function onReveal() {
    try {
      const player = await withAccount();
      setToast("Sign once to decrypt your balance (the signature is free).");
      // Read the handle through the wallet's node: the public RPC can trail it right after a faucet claim.
      setBalance(await revealBalance(player, await chipWrite()));
      setToast(null);
    } catch (e) {
      setToast(explain(e));
    }
  }

  async function onFaucet() {
    if (busy) return setToast("Wait for the current round to finish first.");
    setBusy(true); // never race a play's own faucet claim
    try {
      await withAccount();
      setToast("Claiming 100 free cCHIP…");
      await claimFaucet();
      setBalance(null);
      setOnboarded(true);
      setToast("100 cCHIP claimed.");
    } catch (e) {
      setToast(explain(e));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 7000);
    return () => clearTimeout(t);
  }, [toast]);

  const liveExpired = live ? now >= live.deadline : false;
  const joinedLive = useMemo(() => !!live && mine.some((m) => m.round.id === live.id), [live, mine]);
  const liveDue = !!liveWait && now >= liveWait.deadline;

  // The live stepper's timer step ends when the round's deadline passes.
  useEffect(() => {
    if (liveDue) progress(2, { state: "done", detail: "Time is up: press Close & reveal." });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveDue]);

  // ---------------------------------------------------------------- view
  return (
    <div className="app">
      <div className="notice-bar" role="note">
        <span className="notice-tag">Unofficial</span>
        <span>
          Independent community project, not affiliated with Zama. {DISCLAIMER} <a href="#about">Details</a>
        </span>
      </div>

      <header className="topbar">
        <div className="brand">
          <span className="logo" />
          OUTGUESS
        </div>
        <div className="topbar-right">
          <span className="net">Sepolia</span>
          {account && (
            <div className="wallet-chips">
              <span className="chip-label">cCHIP</span>
              {balance === null ? (
                <button className="link" onClick={onReveal} title="Your balance is encrypted onchain">
                  ●●●● reveal
                </button>
              ) : (
                <b>{chips(balance)}</b>
              )}
              <button className="link" onClick={onFaucet}>
                +100 free
              </button>
            </div>
          )}
          {account ? (
            <span className="addr">{short(account)}</span>
          ) : (
            <button className="btn btn-small" onClick={() => withAccount().catch((e) => setToast(explain(e)))}>
              {hasWallet() ? "Connect wallet" : "Install a wallet"}
            </button>
          )}
        </div>
      </header>

      <section className="hero">
        <h1>
          Red or green? <em>Pick a slot.</em>
        </h1>
        <p className="lede">
          A wheel of 10 slots, an encrypted ball, and a pot split by how close you get. Your pick, the ball and your
          winnings are encrypted with fully homomorphic encryption (FHE): nobody can copy you, nobody can rig the ball,
          and nobody can see who won.
        </p>
        {!deployed && (
          <div className="warn">Contracts not configured: set VITE_GAME_ADDRESS and VITE_CHIP_ADDRESS.</div>
        )}
      </section>

      <section className="play">
        <div className="play-wheel">
          <Wheel
            picked={pick}
            pastPick={highlight?.slot ?? null}
            onPick={choose}
            ball={ball}
            spinning={rolling}
            disabled={busy}
          />
          {highlight && highlight.slot !== pick && (
            <div className="past-note">
              Dashed: your pick in round #{highlight.round}. Click a slot to choose your next pick.
            </div>
          )}
          <div className="secret-note">
            🔒 Your pick is encrypted in your browser before it leaves. Entry: {chips(ENTRY_FEE)} cCHIP.
          </div>
        </div>

        <div className="play-side">
          <div className="rules-card">
            <h3>How it works</h3>
            <ol className="rules">
              <li>
                Secretly pick a slot. <b className="t-red">Odd = RED</b>, <b className="t-green">even = GREEN</b>.
              </li>
              <li>The contract drops a ball on a random slot. It stays encrypted until the round is scored.</li>
              <li>
                <b>Wrong colour: 0.</b> Right colour: <span className="pts">4</span> on the ball,{" "}
                <span className="pts">2</span> two slots away, <span className="pts">1</span> four slots away.
              </li>
              <li>The pot is split by points, so a bullseye gets the biggest share.</li>
            </ol>
          </div>

          <div className="play-actions">
            <div className="action">
              <h3>Solo vs the bots</h3>
              <p>
                Instant round against 6 house bots whose picks come from onchain FHE randomness. Nobody, not even the
                deployer, knows what they picked. The bots lean a little toward 3 and 7 (10.8% each, 9.8% for every
                other slot), so a pick away from them shares the pot with fewer bot points on average.
              </p>
              <button className="btn" disabled={busy || !deployed} onClick={startSolo}>
                {pick === null ? "Pick a slot to play" : `Play ${pick} ${COLOUR_NAME[colourOf(pick)]}`}
              </button>
            </div>
            <div className="action">
              <h3>Live round</h3>
              {live ? (
                liveExpired ? (
                  joinedLive ? (
                    <>
                      <p>
                        Round #{live.id} has ended with {live.humans} player{live.humans === 1 ? "" : "s"}. Close it: at
                        least 3 bots join (up to a crowd of 7) and the encrypted ball drops. Then claim to see your
                        result.
                      </p>
                      <button className="btn" disabled={busy} onClick={() => closeAndReveal(live.id)}>
                        Close &amp; reveal
                      </button>
                    </>
                  ) : (
                    <>
                      <p>
                        Round #{live.id} ended with {live.humans} player{live.humans === 1 ? "" : "s"}. Anyone can close
                        it: at least 3 bots join (up to a crowd of 7) and the encrypted ball drops.
                      </p>
                      <button className="btn btn-ghost" disabled={busy} onClick={() => closeOnly(live)}>
                        Close round #{live.id}
                      </button>
                    </>
                  )
                ) : (
                  <>
                    <p>
                      Round #{live.id}: <b>{live.humans}</b> player{live.humans === 1 ? "" : "s"} locked in · closes in{" "}
                      <b>{countdown(live.deadline, now)}</b>
                    </p>
                    <button className="btn btn-ghost" disabled={busy || joinedLive || !deployed} onClick={startLive}>
                      {joinedLive ? "You're in" : "Join live round"}
                    </button>
                  </>
                )
              ) : (
                <>
                  <p>
                    No round open. Your entry starts a 5-minute round up to 13 people can join, plus at least 3 bots,
                    all sharing one pot. Share the link.
                  </p>
                  <button className="btn btn-ghost" disabled={busy || !deployed} onClick={startLive}>
                    Start a live round
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      </section>

      {account && onboarded === false && (
        <div className="onboard">
          New here? Your first play claims 100 free cCHIP (an encrypted ERC-7984 token) in the same flow.
        </div>
      )}

      {busy && !steps && prep && (
        <section className="flow">
          <h3>Getting ready</h3>
          <p className="muted prep">{prep}</p>
        </section>
      )}

      {steps && (
        <section className="flow">
          <h3>{flowTitle}</h3>
          <Stepper steps={steps} error={flowError} />
          {liveWait && !busy && (
            <div className="flow-cta">
              {liveDue ? (
                <button className="btn" onClick={() => closeAndReveal(liveWait.roundId)}>
                  Close &amp; reveal
                </button>
              ) : (
                <span className="muted">
                  Round #{liveWait.roundId} closes in <b>{countdown(liveWait.deadline, now)}</b>. You can leave this
                  page: the round stays under “Your rounds”.
                </span>
              )}
            </div>
          )}
        </section>
      )}

      <div id="result" />
      {focus && (
        <section className="focus">
          {focus.status === Status.Settled ? (
            <Result
              round={focus}
              mine={focusMine}
              played={focusPlayed}
              claimed={focusClaimed}
              connected={!!account}
              decryptError={focusDecryptError}
              busy={busy}
              onClaim={() => settle(focus)}
            />
          ) : (
            <div className="result">
              <div className="result-kicker">Round #{focus.id}</div>
              <p>
                {focus.status === Status.Open
                  ? "Still open: picks are locked in as ciphertexts."
                  : "Closed. The ball has dropped but is still encrypted: reveal it to settle the round."}
              </p>
              {focus.status === Status.Revealing && (
                <button className="btn" disabled={busy} onClick={() => settle(focus)}>
                  Reveal the ball
                </button>
              )}
            </div>
          )}
          <ChainView
            key={`${focus.id}-${focus.status}-${focus.humans}`}
            round={focus}
            account={account}
            mine={focusMine}
            played={focusPlayed}
            claimed={focusClaimed}
          />
        </section>
      )}

      {account && mine.length > 0 && (
        <section className="mine">
          <h3>Your rounds</h3>
          <div className="mine-list">
            {mine.map(({ round, claimed }) => (
              <div key={round.id} className="mine-item">
                <div>
                  <b>#{round.id}</b> <span className="muted">{round.solo ? "solo" : "live"}</span>
                  {round.status === Status.Settled && (claimed || round.refund) && (
                    <span>
                      {" "}
                      · ball <b className={`t-${colourOf(round.clearTarget)}`}>{round.clearTarget}</b>
                    </span>
                  )}
                </div>
                <div className="mine-action">
                  {round.status === Status.Open &&
                    (now >= round.deadline ? (
                      <button className="btn btn-small" disabled={busy} onClick={() => closeAndReveal(round.id)}>
                        Close &amp; reveal
                      </button>
                    ) : (
                      <span className="muted">closes in {countdown(round.deadline, now)}</span>
                    ))}
                  {round.status === Status.Revealing && (
                    <button className="btn btn-small" disabled={busy} onClick={() => settle(round)}>
                      Reveal &amp; claim
                    </button>
                  )}
                  {round.status === Status.Settled && !claimed && (
                    <button className="btn btn-small" disabled={busy} onClick={() => settle(round)}>
                      {round.refund ? "Claim your refund" : "Claim to see your result"}
                    </button>
                  )}
                  {round.status === Status.Settled && claimed && (
                    <button className="btn btn-small btn-ghost" onClick={() => open(round)}>
                      View result
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="lower">
        <History rounds={rounds} onOpen={open} />
        <div className="how">
          <h3>Why this needs FHE</h3>
          <ol>
            <li>
              <b>Public chain:</b> picks are visible, so late players copy the crowd or dodge it. Onchain randomness can
              be predicted, and a losing transaction can simply be reverted.
            </li>
            <li>
              <b>Commit-reveal:</b> two transactions per player, and whoever reveals last can walk away after seeing the
              outcome.
            </li>
            <li>
              <b>FHE:</b> picks and the ball are ciphertexts. The contract draws the ball and scores every pick without
              decrypting anything, in the same transaction. Only the ball and the total points are revealed, with a KMS
              signature checked onchain.
            </li>
            <li>
              <b>Even payouts are private:</b> every player claims an encrypted ERC-7984 amount (their share or zero),
              so nobody can tell winners from losers.
            </li>
          </ol>
        </div>
      </section>

      <footer className="footer">
        <section className="about" id="about" aria-labelledby="about-title">
          <h3 id="about-title">Not an official Zama project</h3>
          <p>
            Outguess is an independent, community-built game, entered in the Zama Developer Program (Mainnet Season 5).
            It is not a Zama product: Zama did not build, audit, endorse or operate it, and it is not run by Zama. Zama,
            FHEVM and the Zama SDK are named here only to describe the open-source technology the game is built with.
          </p>
          <p>
            It runs on the Sepolia testnet only. cCHIP is free play money with no monetary value. Never send real funds
            to these contracts.
          </p>
          <p>
            The same statement is stored in both contracts and can be read from the verified source:{" "}
            <code>DISCLAIMER()</code>
            {onchainNote}
          </p>
          <p className="disclaimer">{DISCLAIMER}</p>
        </section>
        <div>
          Game{" "}
          <a href={`${SOURCE_EXPLORER}/address/${GAME_ADDRESS}?tab=contract`} target="_blank" rel="noreferrer">
            {short(GAME_ADDRESS)}
          </a>{" "}
          · cCHIP{" "}
          <a href={`${SOURCE_EXPLORER}/address/${CHIP_ADDRESS}?tab=contract`} target="_blank" rel="noreferrer">
            {short(CHIP_ADDRESS)}
          </a>{" "}
          ·{" "}
          <a href={REPO_URL} target="_blank" rel="noreferrer">
            Source
          </a>{" "}
          · Built with open-source tools: Zama FHEVM, OpenZeppelin ERC-7984 and the Zama SDK
        </div>
      </footer>

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
