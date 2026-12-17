/** Shared by the Home draft and dispatcher. Wall times encode local fields as
 * UTC for date arithmetic only. A missing DST minute has no matching instant. */
export function botWallClock(zone: string) {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone, hourCycle: 'h23', month: '2-digit', year: 'numeric', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  });
  const wall = (epoch: number) => {
    const parts = Object.fromEntries(formatter.formatToParts(epoch).map((p) => [p.type, Number(p.value)]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  };
  function instant(target: number) {
    if (!Number.isFinite(target)) return NaN;
    let candidate = target;
    for (let pass = 0; pass < 3; pass++) candidate += target - wall(candidate);
    return wall(candidate) === target ? candidate : NaN;
  }
  return { wall, instant };
}

/** Return the next calendar occurrence, skipping missing local times and a repeated DST hour. */
export function nextCalendarRun(schedule: string, now: number): number {
  const { time, zone, days, hours } = JSON.parse(schedule);
  if (Array.isArray(hours)) {
    return Math.min(...hours.map((hour) => nextCalendarRun(JSON.stringify({
      time: String(hour).padStart(2, '0') + ':00', zone, days,
    }), now)));
  }
  const [hour, minute] = time.split(':').map(Number);
  const { wall, instant } = botWallClock(zone);
  const local = wall(now);
  const date = new Date(local);
  date.setUTCHours(hour, minute, 0, 0);
  for (let i = 0; i <= 14; i++, date.setUTCDate(date.getUTCDate() + 1)) {
    const target = date.getTime();
    if (target <= local || !days.includes(date.getUTCDay())) continue;
    const candidate = instant(target);
    if (candidate > now) return candidate;
  }
  throw new Error('Invalid calendar schedule');
}
