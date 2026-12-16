/** Formats a millisecond duration as '2h 5m'. */
export function humanizeMs(ms: number, opts?: { short: boolean }): string {
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return opts?.short ? `${h}h ${m}m` : `${h} hours ${m} minutes`;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export const clock = (d: Date): string => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
