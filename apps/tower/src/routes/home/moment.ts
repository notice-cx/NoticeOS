/** An instant on the reader's own clock, with the year only when it is not
 * this one: "Dec 13, 9:12 AM". */
export function momentLabel(at: string, nowMs: number): string {
  const then = new Date(at);
  return new Intl.DateTimeFormat("en-US", {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
    ...(then.getFullYear() === new Date(nowMs).getFullYear() ? {} : { year: "numeric" }),
  }).format(then);
}

/** The day something comes back: "Tue, Dec 29". */
export function dayLabel(at: string): string {
  return new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric" }).format(new Date(at));
}
