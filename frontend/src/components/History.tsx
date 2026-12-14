import { Status, type RoundView } from "../lib/chain";
import { chips, colourOf } from "../lib/format";

export function History({ rounds, onOpen }: { rounds: RoundView[]; onOpen: (r: RoundView) => void }) {
  const balls = rounds.filter((r) => r.status === Status.Settled).slice(0, 16);
  return (
    <div className="history">
      <div className="history-head">
        <h3>Recent rounds</h3>
      </div>
      {balls.length > 0 && (
        <div className="ball-strip" aria-label="Where the last balls landed">
          {balls.map((r) => (
            <button
              key={r.id}
              className={`mini-ball mini-${colourOf(r.clearTarget)}`}
              onClick={() => onOpen(r)}
              title={`Round #${r.id}`}
            >
              {r.clearTarget}
            </button>
          ))}
        </div>
      )}
      {rounds.length === 0 ? (
        <p className="muted">No rounds yet. Be the first.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Type</th>
              <th>Crowd</th>
              <th>Pot</th>
              <th>Result</th>
            </tr>
          </thead>
          <tbody>
            {rounds.map((r) => (
              <tr key={r.id} onClick={() => onOpen(r)} className="clickable">
                <td>{r.id}</td>
                <td>{r.solo ? "solo" : "live"}</td>
                <td>
                  {r.humans}
                  {r.bots ? <span className="muted"> +{r.bots} bots</span> : null}
                </td>
                <td>{chips(r.pot)}</td>
                <td>{outcome(r)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function outcome(r: RoundView) {
  if (r.status === Status.Open) return <span className="tag tag-open">open</span>;
  if (r.status === Status.Revealing) return <span className="tag tag-reveal">ball hidden</span>;
  return (
    <span>
      ball <b className={`t-${colourOf(r.clearTarget)}`}>{r.clearTarget}</b>
      {r.refund ? " · refund" : ` · ${r.clearPoints} pts`}
    </span>
  );
}
