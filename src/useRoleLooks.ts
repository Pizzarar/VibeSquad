import { useEffect, useState } from "react";
import { ROLE_LOOK_CHANGED_EVENT } from "./cast";

/** Re-renders the caller when Gallery changes a saved role look. */
export function useRoleLookTick(): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const onChange = () => setTick((n) => n + 1);
    window.addEventListener(ROLE_LOOK_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(ROLE_LOOK_CHANGED_EVENT, onChange);
  }, []);
  return tick;
}
