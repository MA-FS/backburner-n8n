// A bound on how long the caller waits for a promise. The work itself is not cancelled: it settles on its own,
// and its result is then ignored.

/** What `within` rejects with when the time runs out (as opposed to the work's own failure). */
export class Timeout extends Error {}

/** `work`, or a rejection with a Timeout once `ms` have passed. */
export function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Timeout(`no answer within ${ms} ms`)), Math.max(0, ms));
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
