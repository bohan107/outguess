import { useEffect, useRef, useState } from "react";
import {
  aclRead,
  ensureSepolia,
  gameRead,
  hasWallet,
  roundTxs,
  Status,
  type RoundTxs,
  type RoundView,
} from "../lib/chain";
import { ACL_ADDRESS, EXPLORER, GAME_ADDRESS } from "../lib/config";
import { pointsFor, short, shortHandle } from "../lib/format";
import {
  ensurePermit,
  getSdk,
  isAclRefusal,
  isDeclined,
  isSigningFailed,
  isUnreachable,
  publicDecryptOnce,
  userDecryptOnce,
} from "../lib/fhe";
import { verifyReveal, type MyResult } from "../lib/flows";

type Row = {
  who: string;
  addr: string;
  handle: string;
  isYou: boolean;
  isBot: boolean;
  isOwner: boolean;
  publicOk?: boolean;
  ownerOk?: boolean;
  youOk?: boolean;
};
type AggRow = { label: string; handle: string; publicOk?: boolean };
type Check = { state: "running" | "ok" | "bad" | "note"; text: string };

const errText = (e: unknown) => {
  const msg = String((e as Error)?.message ?? e);
  return msg.length > 140 ? msg.slice(0, 140) + "…" : msg;
};

/**
 * One decryption attempt on a value we should not be able to read. `run` is only the decryption call: the network
 * switch and the permit are done before, so their errors never count as a refusal. "Refused ✓" only when the call
 * itself threw a real ACL refusal (the SDK checks the ACL onchain before it asks the relayer). `aclAllows` is the
 * separate ACL read, only used to add context when the attempt could not finish.
 */
async function attemptLine(label: string, run: () => Promise<unknown>, aclAllows: boolean | null, why: string) {
  try {
    await run();
    return `${label}: unexpected, the value was decrypted.`;
  } catch (e) {
    if (isAclRefusal(e)) return `${label}: Refused ✓ ${why}`;
    if (isDeclined(e)) return `${label}: you declined the signature, so nothing was asked.`;
    if (isSigningFailed(e)) return `${label}: signing failed, so nothing was asked.`;
    const acl = aclAllows === false ? " The ACL contract says no, but this attempt did not finish." : "";
    if (isUnreachable(e))
      return `${label}: Could not reach the network or the relayer, try again (${errText(e)}).${acl}`;
    return `${label}: Could not finish the check (${errText(e)}).${acl}`;
  }
}

/** "What the chain sees": every pick is a ciphertext handle that only its own player can decrypt, not even the deployer. */
export function ChainView({
  round,
  account,
  mine,
  played,
  claimed,
}: {
  round: RoundView;
  account: string | null;
  /** The connected player's own decrypted entry, once claimed. */
  mine?: MyResult | null;
  /** Did the connected player join this round (null = unknown / not connected). */
  played?: boolean | null;
  /** Has the connected player claimed this round (null = unknown). */
  claimed?: boolean | null;
}) {
  const [rows, setRows] = useState<Row[]>([]);
  const [agg, setAgg] = useState<AggRow[]>([]);
  const [owner, setOwner] = useState<string>("");
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState(false);
  const [attempt, setAttempt] = useState<string[] | null>(null);
  const [verify, setVerify] = useState<Check | null>(null);
  const [txs, setTxs] = useState<RoundTxs | "loading" | "error">("loading");
  const [load, setLoad] = useState<"loading" | "ok" | "error">("loading");
  const [tick, setTick] = useState(0);
  const currentId = useRef(round.id);
  currentId.current = round.id;

  useEffect(() => {
    let live = true;
    // Never show the previous round's rows under this round's heading.
    setRows([]);
    setAgg([]);
    setChecked(false);
    setAttempt(null);
    setLoad("loading");
    (async () => {
      const [[players, picks], handles, ownerAddr] = await Promise.all([
        gameRead.entryPickHandles(round.id) as Promise<[string[], string[]]>,
        gameRead.revealHandles(round.id) as Promise<string[]>,
        gameRead.owner() as Promise<string>,
      ]);
      if (!live) return;
      let bot = 0;
      setRows(
        players.map((p, i) => {
          const isBot = /^0x0+$/.test(p);
          const isYou = !!account && p.toLowerCase() === account.toLowerCase();
          const isOwner = !isBot && p.toLowerCase() === ownerAddr.toLowerCase();
          return {
            addr: p,
            isBot,
            who: isBot
              ? `Bot ${++bot} · FHE-random pick`
              : isYou
                ? `You · ${short(p)}`
                : isOwner
                  ? `Deployer · ${short(p)}`
                  : short(p),
            handle: picks[i],
            isYou,
            isOwner,
          };
        }),
      );
      const labels = ["Where the ball landed", "Total points of the crowd"];
      setAgg(handles.map((h, i) => ({ label: labels[i], handle: h })));
      setOwner(ownerAddr);
      setLoad("ok");
    })().catch(() => {
      if (live) setLoad("error");
    });
    return () => {
      live = false;
    };
  }, [round.id, round.status, account, tick]);

  // Links to the close and settle transactions, found through the round's events.
  useEffect(() => {
    if (round.status < Status.Revealing) return;
    let live = true;
    setTxs("loading");
    roundTxs(round)
      .then((t) => live && setTxs(t))
      .catch(() => live && setTxs("error"));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [round.id, round.status]);

  async function runCheck() {
    const id = round.id;
    setChecking(true);
    try {
      const nextRows = await Promise.all(
        rows.map(async (r) => ({
          ...r,
          publicOk: (await aclRead.isAllowedForDecryption(r.handle)) as boolean,
          ownerOk: (await aclRead.isAllowed(r.handle, owner)) as boolean,
          youOk: account ? ((await aclRead.isAllowed(r.handle, account)) as boolean) : undefined,
        })),
      );
      const nextAgg = await Promise.all(
        agg.map(async (a) => ({ ...a, publicOk: (await aclRead.isAllowedForDecryption(a.handle)) as boolean })),
      );
      if (id !== currentId.current) return; // the user opened another round meanwhile
      setRows(nextRows);
      setAgg(nextAgg);
      setChecked(true);
    } finally {
      setChecking(false);
    }
  }

  async function tryDecryptSomeoneElse() {
    const id = round.id;
    // Prefer another human's pick; with only bots left, try a bot's.
    const human = rows.find((r) => !r.isYou && !r.isBot);
    const target = human ?? rows.find((r) => !r.isYou);
    if (!target) return setAttempt(["Nobody else is in this round yet: there is no other pick to try."]);
    const whose = human ? `the pick of ${short(target.addr)}` : "a bot's pick";
    const head = `Trying to decrypt ${whose} (${shortHandle(target.handle)})`;
    // The wallet must be on Sepolia first. If that fails, nothing was asked: say so, never "Refused".
    setAttempt([head + "…", "Checking that your wallet is on Sepolia…"]);
    try {
      await ensureSepolia();
      getSdk();
    } catch (e) {
      if (id !== currentId.current) return;
      return setAttempt([
        head,
        isDeclined(e)
          ? "Switch to Sepolia first: you declined the network switch, so nothing was asked."
          : `Switch to Sepolia first (${errText(e)}). Nothing was asked.`,
      ]);
    }
    if (id !== currentId.current) return;
    const asking = "asking for a decryption… the SDK checks the same ACL the KMS enforces.";
    setAttempt([head + "…", `Public decryption: ${asking}`]);
    // The ACL is the source of truth: the SDK reads it before any request, and the KMS enforces the same rule.
    const [publicOk, youOk] = await Promise.all([
      (aclRead.isAllowedForDecryption(target.handle) as Promise<boolean>).catch(() => null),
      account ? (aclRead.isAllowed(target.handle, account) as Promise<boolean>).catch(() => null) : null,
    ]);
    const pub = await attemptLine(
      "Public decryption",
      () => publicDecryptOnce(target.handle),
      publicOk,
      "the ACL does not mark this pick as public.",
    );
    if (id !== currentId.current) return;
    if (!account) return setAttempt([head, pub]);
    // Get the permit first and report its errors on their own: a declined or failed signature is not a refusal.
    setAttempt([head, pub, "With your own permit: getting your permit (sign once if your wallet asks, it is free)…"]);
    try {
      await ensurePermit();
    } catch (e) {
      if (id !== currentId.current) return;
      const label = "With your own permit";
      return setAttempt([
        head,
        pub,
        isDeclined(e)
          ? `${label}: you declined the signature, so nothing was asked.`
          : isSigningFailed(e)
            ? `${label}: signing failed, so nothing was asked.`
            : `${label}: Could not get a permit: ${errText(e)}. Nothing was asked.`,
      ]);
    }
    if (id !== currentId.current) return;
    setAttempt([head, pub, `With your own permit: ${asking}`]);
    const own = await attemptLine(
      "With your own permit",
      () => userDecryptOnce(target.handle, GAME_ADDRESS),
      youOk,
      "your address is not on this pick's ACL, and the KMS enforces the same rule.",
    );
    if (id !== currentId.current) return;
    setAttempt([head, pub, own]);
  }

  /** Ask the KMS again for the ball and the total, and compare with what the contract stored. */
  async function verifyBall() {
    const id = round.id;
    setVerify({ state: "running", text: "Asking the KMS to decrypt the ball and the total points again…" });
    try {
      const v = await verifyReveal(id);
      if (id !== currentId.current) return;
      setVerify(
        v.match
          ? {
              state: "ok",
              text: `✓ Ball = ${v.chainBall} and total points = ${v.chainTotal} match the KMS decryption. The contract stored them only after FHE.checkSignatures accepted the KMS proof.`,
            }
          : {
              state: "bad",
              text: `✗ Mismatch: the KMS decryption says ball = ${v.kmsBall} and total points = ${v.kmsTotal}, but the contract stored ball = ${v.chainBall} and total points = ${v.chainTotal}.`,
            },
      );
    } catch (e) {
      if (id !== currentId.current) return;
      setVerify({
        state: "bad",
        text: isUnreachable(e)
          ? `Could not reach the relayer, try again (${errText(e)})`
          : `Could not verify: ${errText(e)}`,
      });
    }
  }

  const settled = round.status === Status.Settled;
  // Same rule as the Result card: a player who has not claimed yet claims first, then sees the ball.
  const isClaimed = mine?.claimed ?? claimed;
  const claimFirst = !!played && isClaimed === false && !round.refund;
  const pickCheck = settled && mine && mine.pick >= 1 && mine.points != null ? myPointsLine(mine, round) : null;
  const txLink = (hash: string, text: string) => (
    <a href={`${EXPLORER}/tx/${hash}?tab=logs`} target="_blank" rel="noreferrer">
      {text}
    </a>
  );

  return (
    <div className="chainview">
      <div className="chainview-head">
        <div>
          <h3>What the chain sees · round #{round.id}</h3>
          <p>
            Every pick is a ciphertext handle. The ACL check below reads Zama's live{" "}
            <a href={`${EXPLORER}/address/${ACL_ADDRESS}?tab=read_write_proxy`} target="_blank" rel="noreferrer">
              ACL contract
            </a>{" "}
            on Sepolia (free, no wallet needed).
          </p>
        </div>
        <div className="chainview-actions">
          <button className="btn btn-ghost" onClick={runCheck} disabled={checking || rows.length === 0}>
            {checking ? "Checking…" : checked ? "Re-run ACL check" : "Verify ACL (0 gas)"}
          </button>
          {account && (
            <button className="btn btn-ghost" onClick={tryDecryptSomeoneElse} disabled={load !== "ok"}>
              Try to decrypt someone's pick
            </button>
          )}
        </div>
      </div>
      {attempt && (
        <div className="attempt">
          {attempt.map((line, i) => (
            <div key={i}>{line}</div>
          ))}
        </div>
      )}
      {load === "loading" && <div className="muted">Loading this round's entries…</div>}
      {load === "error" && (
        <div className="muted">
          Could not load this round's entries from the RPC.{" "}
          <button className="link" onClick={() => setTick((t) => t + 1)}>
            Retry
          </button>
        </div>
      )}
      <div className="handles-wrap">
        <table className="handles">
          <thead>
            <tr>
              <th>Player</th>
              <th>Encrypted pick</th>
              <th>Public</th>
              <th>Deployer</th>
              <th>You</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} className={r.isYou ? "row-you" : ""}>
                <td>{r.who}</td>
                <td className="mono">{shortHandle(r.handle)}</td>
                <td>{badge(r.publicOk, false)}</td>
                <td>
                  {r.isOwner ? (
                    <span className="muted">{r.ownerOk === undefined ? "·" : "own pick"}</span>
                  ) : (
                    badge(r.ownerOk, false)
                  )}
                </td>
                <td>{badge(r.youOk, r.isYou)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="agg">
        <div className="agg-title">Revealed by design (only the ball and the total)</div>
        {agg.map((a, i) => (
          <div key={i} className="agg-row">
            <span>{a.label}</span>
            <span className="mono">{shortHandle(a.handle)}</span>
            <span>
              {a.publicOk === undefined ? "·" : a.publicOk ? <b className="ok">publicly decryptable</b> : "not yet"}
            </span>
          </div>
        ))}
        {round.status >= Status.Revealing && (
          <div className="agg-txs">
            {txs === "loading" ? (
              <span className="muted">Looking up the close and settle transactions…</span>
            ) : txs === "error" || (!txs.close && !txs.settle) ? (
              <span className="muted">Could not find the close and settle transactions on this RPC.</span>
            ) : (
              <>
                {txs.close && (
                  <div>
                    {txLink(txs.close, "close tx")}{" "}
                    <span className="muted">· the ball was drawn here, encrypted, with FHE.randEuint16</span>
                  </div>
                )}
                {txs.settle && (
                  <div>
                    {txLink(txs.settle, "settle tx")}{" "}
                    <span className="muted">· FHE.checkSignatures checked the KMS proof here</span>
                  </div>
                )}
              </>
            )}
          </div>
        )}
        {settled && (
          <div className="verify">
            {claimFirst ? (
              <div className="verify-line verify-note">Claim first, then verify the ball.</div>
            ) : !hasWallet() ? (
              <div className="verify-line verify-note">
                Install a browser wallet to verify the ball against the KMS.
              </div>
            ) : (
              <>
                <button className="btn btn-ghost btn-small" onClick={verifyBall} disabled={verify?.state === "running"}>
                  {verify?.state === "running" ? "Verifying…" : "Verify the ball"}
                </button>
                {verify && <div className={`verify-line verify-${verify.state}`}>{verify.text}</div>}
              </>
            )}
            {pickCheck && <div className={`verify-line verify-${pickCheck.state}`}>{pickCheck.text}</div>}
          </div>
        )}
      </div>
    </div>
  );
}

/** Check the player's own decrypted points against the public rules for their pick and the ball. */
function myPointsLine(mine: MyResult, round: RoundView): Check {
  const ball = round.clearTarget;
  const expected = pointsFor(mine.pick, ball);
  const pts = (n: number) => `${n} point${n === 1 ? "" : "s"}`;
  if (mine.points === expected)
    return {
      state: "ok",
      text: `✓ Your pick ${mine.pick} with ball ${ball} scores ${pts(expected)} by the rules, the same as your decrypted points.`,
    };
  if (mine.points === 0)
    return {
      state: "note",
      text: `Your pick ${mine.pick} would score ${pts(expected)} with ball ${ball}, but your decrypted points are 0: your stake did not arrive, so the entry could not score.`,
    };
  return {
    state: "bad",
    text: `✗ Your pick ${mine.pick} should score ${pts(expected)} with ball ${ball}, but your decrypted points are ${mine.points}.`,
  };
}

function badge(value: boolean | undefined, expected: boolean) {
  if (value === undefined) return <span className="muted">·</span>;
  const good = value === expected;
  return <span className={good ? "pill pill-good" : "pill pill-bad"}>{value ? "can read" : "blocked"}</span>;
}
