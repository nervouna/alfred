function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function localDate(d = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** The local month, YYYY-MM. */
export function localMonth(d = new Date()): string {
  return localDate(d).slice(0, 7);
}

export function localTime(d = new Date()): string {
  return `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** A moment in the process's time zone, which is the owner's (see src/tasks/schedule.ts), as "2026-10-27 09:01". */
export function localStamp(d: Date): string {
  return `${localDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
