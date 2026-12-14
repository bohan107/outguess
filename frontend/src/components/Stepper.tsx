import type { Step } from "../lib/flows";
import { EXPLORER } from "../lib/config";

export function Stepper({ steps, error }: { steps: Step[]; error?: string | null }) {
  return (
    <div className="stepper">
      {steps.map((s, i) => (
        <div key={i} className={`step step-${s.state}`}>
          <div className="step-dot">{s.state === "done" ? "✓" : s.state === "error" ? "!" : i + 1}</div>
          <div className="step-body">
            <div className="step-label">{s.label}</div>
            {s.detail && <div className="step-detail">{s.detail}</div>}
            {s.tx && (
              <a className="step-tx" href={`${EXPLORER}/tx/${s.tx}`} target="_blank" rel="noreferrer">
                view tx ↗
              </a>
            )}
          </div>
        </div>
      ))}
      {error && <div className="flow-error">{error}</div>}
    </div>
  );
}
