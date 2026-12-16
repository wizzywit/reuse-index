import { useCallback, useState } from 'react';

/** Boolean state with a function that flips it. */
export function useToggle(initial?: boolean): [boolean, () => void] {
  const [on, setOn] = useState(initial ?? false);
  const toggle = useCallback(() => setOn((v) => !v), []);
  return [on, toggle];
}
