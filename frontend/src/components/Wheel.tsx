import { useEffect, useState } from "react";
import { COLOUR_NAME, colourOf, pointsFor, SLOTS } from "../lib/format";

const R = 150; // outer radius of the slots
const r = 80; // inner radius
const TRACK = 163; // the ball rolls on this circle
const STEP = 36; // degrees per slot

const rad = (deg: number) => (deg * Math.PI) / 180;
const pt = (radius: number, deg: number) => [radius * Math.cos(rad(deg)), radius * Math.sin(rad(deg))];
/** Slot 1 at the top, then clockwise. */
const centre = (slot: number) => -90 + (slot - 1) * STEP;

function segment(slot: number) {
  const a1 = centre(slot) - STEP / 2;
  const a2 = centre(slot) + STEP / 2;
  const [x1, y1] = pt(R, a1);
  const [x2, y2] = pt(R, a2);
  const [x3, y3] = pt(r, a2);
  const [x4, y4] = pt(r, a1);
  return `M ${x1} ${y1} A ${R} ${R} 0 0 1 ${x2} ${y2} L ${x3} ${y3} A ${r} ${r} 0 0 0 ${x4} ${y4} Z`;
}

type Props = {
  picked: number | null;
  /** A past round's pick, shown with that round's ball (dashed), separate from the next play's selection. */
  pastPick?: number | null;
  onPick?: (slot: number) => void;
  ball: number | null;
  spinning: boolean;
  disabled?: boolean;
};

/** The 10-slot wheel: odd = RED (ring mark), even = GREEN (dot mark), 10 next to 1. Click a slot to pick it. */
export function Wheel({ picked, pastPick, onPick, ball, spinning, disabled }: Props) {
  // Ball landing: jump back to 0 without animation, then roll 3 turns plus the slot angle.
  const [rot, setRot] = useState(0);
  const [animate, setAnimate] = useState(false);
  useEffect(() => {
    if (ball == null || spinning) return;
    setAnimate(false);
    setRot(0);
    const id = requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        setAnimate(true);
        setRot(3 * 360 + (ball - 1) * STEP);
      }),
    );
    return () => cancelAnimationFrame(id);
  }, [ball, spinning]);

  const landed = ball != null && !spinning;
  const showBall = spinning || ball != null;

  return (
    <svg
      className={`wheel ${disabled ? "wheel-disabled" : ""}`}
      viewBox="-178 -178 356 356"
      role="group"
      aria-label="Wheel with slots 1 to 10"
    >
      <circle r={TRACK} className="wheel-track" />
      {SLOTS.map((slot) => {
        const colour = colourOf(slot);
        const pts = landed ? pointsFor(slot, ball!) : null;
        const [lx, ly] = pt((R + r) / 2, centre(slot));
        const [px, py] = pt(r + 14, centre(slot));
        // Shape cue for colour-blind players: a solid dot on GREEN (even) slots, a ring on RED (odd) ones.
        const [mx, my] = pt(R - 13, centre(slot));
        const cls = [
          "slot",
          `slot-${colour}`,
          picked === slot ? "slot-picked" : "",
          pastPick === slot && picked !== slot ? "slot-past" : "",
          landed && pts === 0 ? "slot-dim" : "",
          landed && ball === slot ? "slot-ball" : "",
        ].join(" ");
        return (
          <g
            key={slot}
            className={cls}
            role={onPick ? "button" : undefined}
            tabIndex={onPick && !disabled ? 0 : -1}
            aria-label={`Slot ${slot}, ${COLOUR_NAME[colour]}`}
            aria-pressed={picked === slot}
            onClick={() => !disabled && onPick?.(slot)}
            onKeyDown={(e) => {
              if (!disabled && (e.key === "Enter" || e.key === " ")) {
                e.preventDefault();
                onPick?.(slot);
              }
            }}
          >
            <path d={segment(slot)} />
            <text x={lx} y={ly} className="slot-num" dominantBaseline="central" textAnchor="middle">
              {slot}
            </text>
            <circle cx={mx} cy={my} r={3.6} className="slot-mark" />
            {pts != null && pts > 0 && (
              <text x={px} y={py} className="slot-pts" dominantBaseline="central" textAnchor="middle">
                +{pts}
              </text>
            )}
          </g>
        );
      })}

      <circle r={r - 8} className="wheel-hub" />
      <g className="wheel-centre">
        {spinning ? (
          <>
            <text y={-6} className="hub-big hub-pulse" textAnchor="middle" dominantBaseline="central">
              ?
            </text>
            <text y={34} className="hub-small" textAnchor="middle">
              encrypted ball
            </text>
          </>
        ) : landed ? (
          <>
            <text y={-6} className={`hub-big hub-${colourOf(ball!)}`} textAnchor="middle" dominantBaseline="central">
              {ball}
            </text>
            <text y={34} className="hub-small" textAnchor="middle">
              ball · {COLOUR_NAME[colourOf(ball!)]}
            </text>
          </>
        ) : picked != null ? (
          <>
            <text y={-6} className={`hub-big hub-${colourOf(picked)}`} textAnchor="middle" dominantBaseline="central">
              {picked}
            </text>
            <text y={34} className="hub-small" textAnchor="middle">
              your pick · {COLOUR_NAME[colourOf(picked)]}
            </text>
          </>
        ) : (
          <text className="hub-small" textAnchor="middle" dominantBaseline="central">
            pick a slot
          </text>
        )}
      </g>

      {showBall && (
        <g
          className={`ball-orbit ${spinning ? "ball-spinning" : animate ? "ball-landing" : ""}`}
          style={spinning ? undefined : { transform: `rotate(${rot}deg)` }}
        >
          <circle cx={0} cy={-TRACK} r={9} className="ball" />
        </g>
      )}
    </svg>
  );
}
