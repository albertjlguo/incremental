// Port of [src/cutoff.ml].
//
// A cutoff decides whether a node's parents need to be recomputed after the node itself
// was recomputed. If [cutoff(old, new)] is true, the new value is dropped and propagation
// stops at this node.

export type Cutoff<T> = (oldValue: T, newValue: T) => boolean;

/** The default. OCaml's [phys_equal]; [Object.is] so that NaN cuts off against NaN. */
export const physEqual: Cutoff<unknown> = (a, b) => Object.is(a, b);

/** Never cut off: parents are recomputed whenever this node is. */
export const never: Cutoff<unknown> = () => false;

/** Always cut off: parents see only the first value. */
export const always: Cutoff<unknown> = () => true;

export const create = <T>(f: (oldValue: T, newValue: T) => boolean): Cutoff<T> => f;

export const ofEqual = <T>(equal: (a: T, b: T) => boolean): Cutoff<T> => equal;

export const ofCompare = <T>(compare: (a: T, b: T) => number): Cutoff<T> =>
  (a, b) => compare(a, b) === 0;

export const shouldCutoff = <T>(cutoff: Cutoff<T>, oldValue: T, newValue: T): boolean =>
  cutoff(oldValue, newValue);
