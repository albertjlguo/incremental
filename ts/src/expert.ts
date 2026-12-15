// Port of [src/expert1.ml]: the public interface to expert nodes.
//
// An expert node is a node whose set of children can be changed by hand while the graph
// is running. It is the building block for incremental collections, where the number of
// dependencies varies with the data. [State.reduceBalanced] is built on it.
//
// The rules are the caller's to keep: dependencies may be added or removed, and the node
// made stale or invalid, only from one of the node's own children's callbacks during
// stabilization, or outside stabilization before the node has been used.

import type { ExpertEdge, Node } from "./node.ts";
import type { State } from "./state.ts";

/** An edge from an expert node to one of its children. */
export type Dependency<T> = ExpertEdge<T>;

/**
 * [onChange] runs when the child's value changes while the parent is necessary, and for
 * every child the first time the parent runs after becoming observable.
 */
export function createDependency<T>(
  child: Node<T>,
  onChange: (value: T) => void = () => {},
): Dependency<T> {
  return { child, onChange, index: null };
}

/** The child's current value. Only meaningful inside the parent's own function. */
export function dependencyValue<T>(dependency: Dependency<T>): T {
  return dependency.child.valueExn();
}

/**
 * [f] computes the node's value, typically from state that the dependencies' [onChange]
 * callbacks have been updating. [onObservabilityChange] is told when the node becomes
 * necessary or unnecessary.
 */
export function createNode<T>(
  state: State,
  f: () => T,
  options: { onObservabilityChange?: (isNowObservable: boolean) => void } = {},
): Node<T> {
  return state.expertCreate(f, options.onObservabilityChange);
}

/** Forces the node to be recomputed at the next opportunity. */
export function makeStale(node: Node<any>): void {
  node.state.expertMakeStale(node);
}

export function invalidate(node: Node<any>): void {
  node.state.expertInvalidate(node);
}

export function addDependency(node: Node<any>, dependency: Dependency<any>): void {
  node.state.expertAddDependency(node, dependency);
}

export function removeDependency(node: Node<any>, dependency: Dependency<any>): void {
  node.state.expertRemoveDependency(node, dependency);
}
