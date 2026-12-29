const DEFAULT_MINUTES = 30;

export function report(entries) {
  const totals = new Map();
  for (const entry of entries) {
    if (entry.status !== "approved") continue;
    const duration = entry.minutes || DEFAULT_MINUTES;
    const previous = totals.get(entry.team) ?? 0;
    totals.set(entry.team, previous + duration);
  }
  return Array.from(totals.keys()).sort().map(team => ({
    team,
    minutes: totals.get(team),
  }));
}
