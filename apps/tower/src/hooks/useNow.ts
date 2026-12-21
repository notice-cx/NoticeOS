import { createContext, useContext, useEffect, useLayoutEffect, useState } from "react";

/** Sample reports and their age indicators share one observation time. */
export const ObservationTime = createContext<number | undefined>(undefined);

/** A slow clock so age badges keep ticking on a static TV between 60s polls —
 * without it a frozen Wall would never cross the amber threshold on screen.
 * `seen` is the time stamped on the data being aged: the clock is read again
 * when it changes, so a fresh answer is never dated after the last tick. */
export function useNow(intervalMs: number | false = 30_000, seen?: string | null): number {
  const fixed = useContext(ObservationTime);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (fixed !== undefined || intervalMs === false) return;
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs, fixed]);
  useLayoutEffect(() => {
    if (seen) setNow(Date.now());
  }, [seen]);
  return fixed ?? now;
}
