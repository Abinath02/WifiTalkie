/** "just now", "3 min ago", "2 h ago" for an SOS claimed time (seconds). */
export function formatAgo(claimedAtSec: number, nowSec: number): string {
  const d = Math.max(0, nowSec - claimedAtSec);
  if (d < 60) return 'just now';
  if (d < 3600) return `${Math.floor(d / 60)} min ago`;
  return `${Math.floor(d / 3600)} h ago`;
}

/** Whole seconds left in a countdown, never negative. */
export function secondsLeft(deadlineMs: number, nowMs: number): number {
  return Math.max(0, Math.ceil((deadlineMs - nowMs) / 1000));
}
