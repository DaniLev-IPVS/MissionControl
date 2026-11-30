// Task lengths come in fixed steps: fine-grained up to an hour, then coarser up to four hours.
// Anything longer should be split into separate tasks. Shared by the browser and the server.

export const LENGTH_STEPS = [5, 10, 15, 30, 45, 60, 75, 90, 120, 150, 180, 210, 240] as const;
export const MAX_LENGTH = 240;
/** What a task with no length counts as when planning and adding up missions. */
export const DEFAULT_LENGTH = 60;

/** The nearest step (ties go up), capped at four hours. */
export function snapLength(min: number): number {
  if (!Number.isFinite(min) || min <= 0) return LENGTH_STEPS[0];
  let best: number = LENGTH_STEPS[0];
  for (const s of LENGTH_STEPS) if (Math.abs(s - min) <= Math.abs(best - min)) best = s;
  return best;
}

export function stepUp(min: number | null): number {
  if (min === null) return DEFAULT_LENGTH;
  return LENGTH_STEPS.find((s) => s > min) ?? MAX_LENGTH;
}

export function stepDown(min: number | null): number {
  if (min === null) return DEFAULT_LENGTH;
  return [...LENGTH_STEPS].reverse().find((s) => s < min) ?? LENGTH_STEPS[0];
}

/** Minutes a task counts for: its own length, or the default. */
export const lengthOf = (estMin: number | null | undefined) => (estMin && estMin > 0 ? estMin : DEFAULT_LENGTH);
