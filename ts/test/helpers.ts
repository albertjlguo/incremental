/** Wraps [f] so that a test can see how many times it ran. */
export function counted<A extends unknown[], R>(f: (...args: A) => R) {
  const wrapped = (...args: A): R => {
    wrapped.calls++;
    return f(...args);
  };
  wrapped.calls = 0;
  return wrapped;
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A small deterministic PRNG, so that failures reproduce. */
export function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}
