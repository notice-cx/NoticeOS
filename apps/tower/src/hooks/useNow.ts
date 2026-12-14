import { createContext, useContext, useEffect, useState } from "react";

/** Sample reports and their age indicators share one observation time. */
export const ObservationTime = createContext<number | undefined>(undefined);

/** A slow clock so age badges keep ticking on a static TV between 60s polls —
 * without it a frozen Wall would never cross the amber threshold on screen. */
export function useNow(intervalMs: number | false = 30_000): number {
  const fixed = useContext(ObservationTime);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (fixed !== undefined || intervalMs === false) return;
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs, fixed]);
  return fixed ?? now;
}
