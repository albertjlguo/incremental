// Port of [step_function/src/incremental_step_function.ml].
//
// A step function has an initial value and then a sequence of steps, each of which takes
// effect at a given time. Times are plain numbers in whatever unit the clock uses.

export interface StepFunction<T> {
  readonly init: T;
  /** Steps in nondecreasing time order. May be lazy or infinite. */
  readonly steps: Iterable<readonly [number, T]>;
}

export function constant<T>(init: T): StepFunction<T> {
  return { init, steps: [] };
}

/** Builds a step function from an array of steps, checking that times do not decrease. */
export function createExn<T>(init: T, steps: readonly (readonly [number, T])[]): StepFunction<T> {
  for (let i = 1; i < steps.length; i++) {
    if (steps[i][0] < steps[i - 1][0]) {
      throw new Error("StepFunction.createExn got unsorted times");
    }
  }
  return { init, steps };
}

/** The value of the step function at [at]. Linear in the number of steps before [at]. */
export function value<T>(stepFunction: StepFunction<T>, at: number): T {
  let result = stepFunction.init;
  for (const [stepAt, stepValue] of stepFunction.steps) {
    if (at < stepAt) break;
    result = stepValue;
  }
  return result;
}
