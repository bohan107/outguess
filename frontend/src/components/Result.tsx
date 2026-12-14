import type { RoundView } from "../lib/chain";
import type { MyResult } from "../lib/flows";
import { chips, COLOUR_NAME, colourOf, pointsFor, POINTS_LABEL, SLOTS } from "../lib/format";

type Props = {
  round: RoundView;
  mine: MyResult | null;
  /** Did the connected player join this round (null = unknown / not connected). */
  played: boolean | null;
  /** Has the connected player claimed this round (null = unknown). */
  claimed: boolean | null;
  connected: boolean;
  decryptError?: boolean;
  busy?: boolean;
  onClaim?: () => void;
};

/** A stake that never arrived scores 0 whatever the pick: spot it so we never call it "wrong colour". */
function stakeMissing(round: RoundView, mine: MyResult | null) {
  if (!mine || mine.pick < 1) return false;
  // Points are 0 although the pick had the ball's colour: only a missing stake does that (refund rounds too).
  const scoredZeroOnColour = mine.points === 0 && pointsFor(mine.pick, round.clearTarget) > 0;
  if (round.refund) return scoredZeroOnColour || (mine.claimed && mine.payout === 0n);
  return scoredZeroOnColour;
}

/** A settled round: where the ball landed, what every slot scored, and (for you only) your result. */
export function Result({ round, mine, played, claimed, connected, decryptError, busy, onClaim }: Props) {
  const ball = round.clearTarget;
  const crowd = round.humans + round.bots;
  const myPts = mine?.points ?? null;
  const missing = stakeMissing(round, mine);
  const isClaimed = mine?.claimed ?? claimed;

  // A player who has not claimed yet claims first and sees the result after. Everyone claims, win or lose, so
  // winners and losers look the same onchain. (A refund round has one outcome for everyone: show it.)
  const loading = connected && played === null && !decryptError;
  if (loading || (played && isClaimed === false && !round.refund))
    return (
      <div className="result">
        <div className="result-hero">
          <div className="result-kicker">Round #{round.id} · settled</div>
          <div className="result-ball result-hidden">?</div>
          <div className="result-sub">
            {loading ? "Loading your entry…" : "You played this round. Claim first, then see your result."}
          </div>
        </div>
        {!loading && (
          <>
            <div className="verdict verdict-neutral">
              Everyone claims, win or lose
              <span>
                your payout is an encrypted amount (your share, or 0), so nobody can tell winners from losers onchain
              </span>
            </div>
            {onClaim && (
              <div className="claim-row">
                <button className="btn" disabled={busy} onClick={onClaim}>
                  Claim to see your result
                </button>
              </div>
            )}
          </>
        )}
      </div>
    );

  return (
    <div className="result">
      <div className="result-hero">
        <div className="result-kicker">Round #{round.id} · the ball landed on</div>
        <div className={`result-ball ball-${colourOf(ball)}`}>
          {ball} <span>{COLOUR_NAME[colourOf(ball)]}</span>
        </div>
        <div className="result-sub">
          Crowd of {crowd} ({round.humans} human{round.humans === 1 ? "" : "s"}, {round.bots} bot
          {round.bots === 1 ? "" : "s"}) · total {round.clearPoints} point{round.clearPoints === 1 ? "" : "s"}
        </div>
      </div>

      <div className="strip" aria-label="Points of every slot for this ball">
        {SLOTS.map((slot) => {
          const pts = pointsFor(slot, ball);
          return (
            <div
              key={slot}
              className={`strip-slot strip-${colourOf(slot)} ${pts === 0 ? "strip-dim" : ""} ${slot === ball ? "strip-ball" : ""} ${
                mine?.pick === slot ? "strip-mine" : ""
              }`}
            >
              <div className="strip-num">{slot}</div>
              <div className="strip-pts">{pts > 0 ? `+${pts}` : "0"}</div>
              {mine?.pick === slot && <div className="strip-you">you</div>}
            </div>
          );
        })}
      </div>
      <div className="strip-note">
        The wheel is a circle (10 sits next to 1) and the ball has no favourite slot. Only the bots lean a little toward
        3 and 7.
      </div>

      <div className="result-grid">
        <Stat
          label="Your pick"
          value={mine && mine.pick >= 1 ? `${mine.pick} ${COLOUR_NAME[colourOf(mine.pick)]}` : "—"}
          hint={
            mine
              ? "decrypted only for you"
              : !connected
                ? "connect to see yours"
                : played === false
                  ? "you did not play this round"
                  : decryptError
                    ? "could not decrypt"
                    : played === null
                      ? "loading…"
                      : claimed === false
                        ? "claim to reveal"
                        : "decrypting…"
          }
        />
        <Stat
          label="Your points"
          value={myPts == null ? "—" : String(myPts)}
          hint={myPts == null ? undefined : missing ? "your stake did not arrive" : POINTS_LABEL[myPts]}
        />
        <Stat
          label="1 point is worth"
          value={round.refund ? "—" : `${chips(round.pointValue)} cCHIP`}
          hint={
            round.refund
              ? "nobody scored"
              : `pot ${chips(round.pot)} ÷ ${round.clearPoints} points, if every stake arrived`
          }
        />
        <Stat label="Pot" value={`${chips(round.pot)} cCHIP`} hint={`${crowd} × 10 cCHIP`} />
      </div>
      <Verdict
        round={round}
        mine={mine}
        points={myPts}
        played={played}
        claimed={isClaimed}
        missing={missing}
        connected={connected}
        decryptError={!!decryptError}
      />
      {played && isClaimed === false && onClaim && (
        <div className="claim-row">
          <button className="btn" disabled={busy} onClick={onClaim}>
            Claim your refund
          </button>
        </div>
      )}
    </div>
  );
}

function Verdict({
  round,
  mine,
  points,
  played,
  claimed,
  missing,
  connected,
  decryptError,
}: {
  round: RoundView;
  mine: MyResult | null;
  points: number | null;
  played: boolean | null;
  claimed: boolean | null;
  missing: boolean;
  connected: boolean;
  decryptError: boolean;
}) {
  const colour = COLOUR_NAME[colourOf(round.clearTarget)];
  if (!connected)
    return <div className="verdict verdict-neutral">Connect your wallet to see your own result for this round.</div>;
  if (played === false)
    return (
      <div className="verdict verdict-neutral">
        You did not play this round.{round.refund ? ` Nobody picked ${colour}, so every stake was refunded.` : ""}
      </div>
    );
  if (missing)
    return (
      <div className="verdict verdict-lose">
        Your 10 cCHIP stake did not arrive, so this entry could not score
        <span>
          your encrypted balance was below the stake when you played. Claim free cCHIP with “+100 free” at the top.
        </span>
      </div>
    );
  if (round.refund) {
    if (claimed === false)
      return (
        <div className="verdict verdict-neutral">Nobody picked {colour}: claim to get your 10 cCHIP stake back.</div>
      );
    if (!mine && decryptError)
      return (
        <div className="verdict verdict-neutral">
          Nobody picked {colour}: every stake is refunded. Could not decrypt your amount; open the round again to retry.
        </div>
      );
    return (
      <div className="verdict verdict-neutral">
        Nobody picked {colour}: every stake is refunded
        {mine?.payout != null ? ` (${chips(mine.payout)} cCHIP back to you)` : ""}.
      </div>
    );
  }
  if (!mine || points == null) {
    if (decryptError)
      return (
        <div className="verdict verdict-neutral">Could not decrypt your result. Open the round again to retry.</div>
      );
    return (
      <div className="verdict verdict-neutral">
        {played === null ? "Loading your entry…" : "Decrypting your result…"}
      </div>
    );
  }
  if (points === 0)
    return (
      <div className="verdict verdict-lose">
        Wrong colour this time
        <span>your payout was an encrypted 0, indistinguishable from a win onchain</span>
      </div>
    );
  if (mine.payout == null)
    return (
      <div className="verdict verdict-win">
        {POINTS_LABEL[points]}! {points} point{points === 1 ? "" : "s"} · up to{" "}
        {chips(round.pointValue * BigInt(points))} cCHIP
        <span>your share was paid as an encrypted amount nobody else can read</span>
      </div>
    );
  return (
    <div className="verdict verdict-win">
      {POINTS_LABEL[points]}! {points} point{points === 1 ? "" : "s"} · +{chips(mine.payout)} cCHIP
      <span>sent as an encrypted amount nobody else can read</span>
    </div>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {hint && <div className="stat-hint">{hint}</div>}
    </div>
  );
}
