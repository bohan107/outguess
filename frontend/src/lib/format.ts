import { formatUnits } from "ethers";
import { CHIP_DECIMALS } from "./config";

export const chips = (v: bigint) => {
  const s = formatUnits(v, CHIP_DECIMALS);
  const [i, d = ""] = s.split(".");
  const dd = d.replace(/0+$/, "").slice(0, 2);
  return dd ? `${i}.${dd}` : i;
};

export const short = (a: string) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");
export const shortHandle = (h: string) => `${h.slice(0, 10)}…${h.slice(-6)}`;

export const SLOTS = Array.from({ length: 10 }, (_, i) => i + 1);
export type Colour = "red" | "green";
/** Odd slots are RED, even slots are GREEN. */
export const colourOf = (slot: number): Colour => (slot % 2 === 1 ? "red" : "green");
export const COLOUR_NAME: Record<Colour, string> = { red: "RED", green: "GREEN" };

/** Distance around the wheel (10 sits next to 1). */
export const wheelDistance = (a: number, b: number) => {
  const d = Math.abs(a - b);
  return Math.min(d, 10 - d);
};

/** Same colour: 4 on the ball, 2 at two slots, 1 at four slots. Other colour: 0. */
export const pointsFor = (pick: number, ball: number) => {
  const d = wheelDistance(pick, ball);
  return d === 0 ? 4 : d === 2 ? 2 : d === 4 ? 1 : 0;
};

export const POINTS_LABEL: Record<number, string> = { 4: "Bullseye", 2: "Close", 1: "On colour", 0: "Wrong colour" };

export function countdown(deadline: number, now: number) {
  const s = Math.max(0, deadline - now);
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}
