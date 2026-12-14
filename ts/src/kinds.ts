// Ports of the per-kind helpers in [src/expert.ml], [src/unordered_array_fold.ml],
// [src/array_fold.ml] and [src/step_function_node.ml]. These only touch the kind's own
// record; anything that touches the graph lives in [State].

import type {
  ArrayFold,
  Expert,
  ExpertEdge,
  StepFunctionNode,
  UnorderedArrayFold,
} from "./node.ts";

// -------------------------------------------------------------------------------------
// Array fold

export function arrayFoldCompute<A, Acc>(fold: ArrayFold<A, Acc>): Acc {
  let result = fold.init;
  for (const child of fold.children) result = fold.f(result, child.valueExn());
  return result;
}

// -------------------------------------------------------------------------------------
// Unordered array fold

function uafFullCompute<A, Acc>(fold: UnorderedArrayFold<A, Acc>): Acc {
  let result = fold.init;
  for (const child of fold.children) result = fold.f(result, child.valueExn());
  return result;
}

export function uafCompute<A, Acc>(fold: UnorderedArrayFold<A, Acc>): Acc {
  if (fold.numChangesSinceLastFullCompute === fold.fullComputeEveryNChanges) {
    fold.numChangesSinceLastFullCompute = 0;
    fold.foldValue = { value: uafFullCompute(fold) };
  }
  return fold.foldValue!.value;
}

export function uafForceFullCompute(fold: UnorderedArrayFold<any, any>): void {
  fold.foldValue = null;
  fold.numChangesSinceLastFullCompute = fold.fullComputeEveryNChanges;
}

/**
 * Called when a child's value changes while the fold is necessary. Applies the change to
 * the running fold value directly, so that recomputing the fold node is O(1) per changed
 * child instead of O(number of children).
 */
export function uafChildChanged<A, Acc>(
  fold: UnorderedArrayFold<A, Acc>,
  hadOldValue: boolean,
  oldValue: A | undefined,
  newValue: A,
): void {
  if (fold.numChangesSinceLastFullCompute < fold.fullComputeEveryNChanges - 1) {
    fold.numChangesSinceLastFullCompute++;
    // We only get here after a full compute, so the fold and the child both have values.
    if (fold.foldValue === null || !hadOldValue) {
      throw new Error("UnorderedArrayFold.childChanged without a previous value");
    }
    fold.foldValue = { value: fold.update(fold.foldValue.value, oldValue as A, newValue) };
  } else if (fold.numChangesSinceLastFullCompute < fold.fullComputeEveryNChanges) {
    uafForceFullCompute(fold);
  }
}

// -------------------------------------------------------------------------------------
// Expert

export function expertCreate<T>(
  f: () => T,
  onObservabilityChange: (isNowObservable: boolean) => void,
): Expert<T> {
  return {
    f,
    onObservabilityChange,
    children: [],
    forceStale: false,
    numInvalidChildren: 0,
    willFireAllCallbacks: true,
  };
}

/** Returns false if the node was already forced stale. */
export function expertMakeStale(e: Expert<any>): boolean {
  if (e.forceStale) return false;
  e.forceStale = true;
  return true;
}

export function expertAddChildEdge(e: Expert<any>, edge: ExpertEdge<any>): number {
  if (edge.index !== null) throw new Error("Expert dependency is already attached to a node");
  const newChildIndex = e.children.length;
  edge.index = newChildIndex;
  e.children.push(edge);
  e.forceStale = true;
  return newChildIndex;
}

export function expertSwapChildren(e: Expert<any>, i: number, j: number): void {
  const edge1 = e.children[i];
  const edge2 = e.children[j];
  edge1.index = j;
  edge2.index = i;
  e.children[i] = edge2;
  e.children[j] = edge1;
}

export function expertRemoveLastChildEdge(e: Expert<any>): void {
  const edge = e.children.pop();
  if (edge === undefined) throw new Error("Expert node has no children to remove");
  e.forceStale = true;
  edge.index = null;
}

/** Returns false if the node has an invalid child and so must itself be invalidated. */
export function expertBeforeMainComputation(e: Expert<any>): boolean {
  if (e.numInvalidChildren > 0) return false;
  e.forceStale = false;
  const willFireAllCallbacks = e.willFireAllCallbacks;
  e.willFireAllCallbacks = false;
  if (willFireAllCallbacks) {
    for (const edge of [...e.children]) edge.onChange(edge.child.valueExn());
  }
  return true;
}

export function expertObservabilityChange(e: Expert<any>, isNowObservable: boolean): void {
  e.onObservabilityChange(isNowObservable);
  if (!isNowObservable) {
    e.willFireAllCallbacks = true;
    // Reset so that reconnecting to an invalid child does not count it twice.
    e.numInvalidChildren = 0;
  }
}

export function expertRunEdgeCallback(e: Expert<any>, childIndex: number): void {
  if (e.willFireAllCallbacks) return;
  const edge = e.children[childIndex];
  // The child may not have a value yet: this also runs when first connecting to it.
  if (edge.child.hasValue) edge.onChange(edge.child.value);
}

// -------------------------------------------------------------------------------------
// Step function

export function stepFunctionSetSteps<T>(
  sf: StepFunctionNode<T>,
  steps: Iterable<readonly [number, T]>,
): void {
  sf.upcomingSteps = steps[Symbol.iterator]();
  const first = sf.upcomingSteps.next();
  sf.nextStep = first.done ? null : first.value;
}

/** Consumes every step at or before [to], leaving [value] as of [to]. */
export function stepFunctionAdvance<T>(sf: StepFunctionNode<T>, to: number): void {
  while (sf.nextStep !== null && to >= sf.nextStep[0]) {
    sf.value = { value: sf.nextStep[1] };
    const next = sf.upcomingSteps.next();
    sf.nextStep = next.done ? null : next.value;
  }
}
