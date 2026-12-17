import { overrideHandsOff } from '../src/not-ready.ts';

/** Runs a test body with no PR counted hands-off, so the draft flows (mark ready, stuck draft, draft events) are still exercised. */
export const draftsAllowed = (body: () => Promise<void> | void) => async (): Promise<void> => {
  overrideHandsOff(() => null);
  try { await body(); } finally { overrideHandsOff(null); }
};
export const withoutHandsOff = async <T>(body: () => Promise<T>): Promise<T> => {
  overrideHandsOff(() => null);
  try { return await body(); } finally { overrideHandsOff(null); }
};
