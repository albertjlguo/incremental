// Port of the parts of [src/node.ml] and [src/kind.ml] needed by the core.
//
// A [Node<T>] is a vertex in the computation graph. Nodes point down to their children
// (the nodes they read) at all times, and children point up to their parents only while
// the parent is necessary. That asymmetry is what makes unobserved subgraphs free: a
// change never reaches a node nobody is looking at.

import { physEqual, type Cutoff } from "./cutoff.ts";
import type { Observer } from "./observer.ts";
import type { State } from "./state.ts";

/** OCaml's [Stabilization_num.none]. */
export const NONE = -1;

type AnyNode = Node<any>;

/** Port of [Types.Var]. */
export interface VarInternal<T> {
  value: T;
  /** Set when the var is set during stabilization; applied when stabilization ends. */
  valueSetDuringStabilization: { value: T } | null;
  setAt: number;
  watch: Node<T>;
}

export type Kind<T> =
  | { type: "const"; value: T }
  | { type: "var"; var: VarInternal<T> }
  | { type: "map"; f: (...values: any[]) => T }
  | { type: "mapAsync"; f: (...values: any[]) => Promise<T> };

/** Port of [On_update_handler.Node_update]. */
export type NodeUpdate<T> =
  | { type: "necessary"; value: T }
  | { type: "changed"; oldValue: T; newValue: T }
  | { type: "invalidated" }
  | { type: "unnecessary" };

type PreviousUpdateKind =
  | "neverBeenUpdated"
  | "necessary"
  | "changed"
  | "invalidated"
  | "unnecessary";

/** Port of [src/on_update_handler.ml]. */
export class OnUpdateHandler<T> {
  private previousUpdateKind: PreviousUpdateKind = "neverBeenUpdated";

  constructor(
    private readonly f: (update: NodeUpdate<T>) => void,
    private readonly createdAt: number,
  ) {}

  private reallyRun(update: NodeUpdate<T>): void {
    this.previousUpdateKind = update.type;
    this.f(update);
  }

  run(update: NodeUpdate<T>, now: number): void {
    // Only run handlers created in an earlier stabilization cycle. One created by another
    // handler during this cycle runs at the next stabilization instead.
    if (this.createdAt >= now) return;
    const prev = this.previousUpdateKind;
    // Once a node is invalidated there is never anything further to report.
    if (prev === "invalidated") return;
    // The node was handled because of some other handler; nothing new for this one.
    if (update.type === "necessary" && (prev === "changed" || prev === "necessary")) return;
    if (update.type === "unnecessary" && prev === "unnecessary") return;
    // A handler that has not yet seen the node treats a change as an initialization.
    if (update.type === "changed" && (prev === "neverBeenUpdated" || prev === "unnecessary")) {
      this.reallyRun({ type: "necessary", value: update.newValue });
      return;
    }
    this.reallyRun(update);
  }
}

let nextNodeId = 1;

export class Node<T> {
  readonly id = nextNodeId++;

  /** The stabilization at which this node was last recomputed, or [NONE]. */
  recomputedAt = NONE;
  /** The stabilization at which this node's value last changed, or [NONE]. */
  changedAt = NONE;

  hasValue = false;
  value: T | undefined = undefined;
  /** The value before the most recent change, kept only for on-update handlers. */
  hasOldValue = false;
  oldValue: T | undefined = undefined;

  cutoff: Cutoff<T> = physEqual as Cutoff<T>;

  /** Used to visit nodes in topological order. [-1] iff the node is not necessary. */
  height = -1;
  heightInRecomputeHeap = -1;
  prevInRecomputeHeap: AnyNode | null = null;
  nextInRecomputeHeap: AnyNode | null = null;

  /** Present only while the parent is necessary. */
  readonly parents: AnyNode[] = [];
  /** [children[i].parents[myParentIndexInChildAtIndex[i]] === this], or [-1]. */
  readonly myParentIndexInChildAtIndex: number[];
  /** [parents[i].children[myChildIndexInParentAtIndex[i]] === this]. */
  readonly myChildIndexInParentAtIndex: number[] = [];

  readonly observers = new Set<Observer<T>>();
  onUpdateHandlers: OnUpdateHandler<T>[] = [];
  /** Handlers on this node plus handlers on its in-use observers. */
  numOnUpdateHandlers = 0;
  isInHandleAfterStabilization = false;

  constructor(
    readonly state: State,
    readonly kind: Kind<T>,
    readonly children: readonly AnyNode[],
  ) {
    this.myParentIndexInChildAtIndex = new Array(children.length).fill(-1);
  }

  isInRecomputeHeap(): boolean {
    return this.heightInRecomputeHeap >= 0;
  }

  /** A node is necessary if something is looking at it: a parent or an observer. */
  isNecessary(): boolean {
    return this.parents.length > 0 || this.observers.size > 0;
  }

  /** Port of [Node.is_stale]. */
  isStale(): boolean {
    switch (this.kind.type) {
      case "const":
        return this.recomputedAt === NONE;
      case "var":
        return this.kind.var.setAt > this.recomputedAt;
      case "map":
      case "mapAsync": {
        if (this.recomputedAt === NONE) return true;
        for (const child of this.children) {
          if (child.changedAt > this.recomputedAt) return true;
        }
        return false;
      }
    }
  }

  needsToBeComputed(): boolean {
    return this.isNecessary() && this.isStale();
  }

  valueExn(): T {
    if (!this.hasValue) throw new Error(`attempt to get value of node ${this.id} with no value`);
    return this.value as T;
  }

  /** Port of [Node.add_parent]. */
  static addParent(child: AnyNode, parent: AnyNode, childIndex: number): void {
    const parentIndex = child.parents.length;
    child.parents.push(parent);
    child.myChildIndexInParentAtIndex.push(childIndex);
    parent.myParentIndexInChildAtIndex[childIndex] = parentIndex;
  }

  /** Port of [Node.remove_parent]. O(1): the last parent is swapped into the hole. */
  static removeParent(child: AnyNode, parent: AnyNode, childIndex: number): void {
    const parentIndex = parent.myParentIndexInChildAtIndex[childIndex];
    if (child.parents[parentIndex] !== parent) {
      throw new Error(`node ${parent.id} is not a parent of node ${child.id}`);
    }
    const lastIndex = child.parents.length - 1;
    if (parentIndex < lastIndex) {
      const moved = child.parents[lastIndex];
      const movedChildIndex = child.myChildIndexInParentAtIndex[lastIndex];
      child.parents[parentIndex] = moved;
      child.myChildIndexInParentAtIndex[parentIndex] = movedChildIndex;
      moved.myParentIndexInChildAtIndex[movedChildIndex] = parentIndex;
    }
    child.parents.pop();
    child.myChildIndexInParentAtIndex.pop();
    parent.myParentIndexInChildAtIndex[childIndex] = -1;
  }

  /** Port of [Node.run_on_update_handlers]. */
  runOnUpdateHandlers(update: NodeUpdate<T>, now: number): void {
    for (const handler of [...this.onUpdateHandlers]) handler.run(update, now);
    for (const observer of [...this.observers]) {
      for (const handler of [...observer.onUpdateHandlers]) {
        // Tested before each handler: a handler may disallow its own observer, which
        // must stop that observer's remaining handlers from running.
        if (observer.state === "inUse") handler.run(update, now);
      }
    }
  }

  // Convenience wrappers; the implementations live in [State].

  map<R>(f: (value: T) => R): Node<R> {
    return this.state.map(this, f);
  }

  mapAsync<R>(f: (value: T) => Promise<R>): Node<R> {
    return this.state.mapAsync([this as Node<T>], f);
  }

  observe(): Observer<T> {
    return this.state.observe(this);
  }

  /** Registers [f] to run after each stabilization in which this node's status changed. */
  onUpdate(f: (update: NodeUpdate<T>) => void): void {
    this.state.nodeOnUpdate(this, f);
  }

  setCutoff(cutoff: Cutoff<T>): this {
    this.cutoff = cutoff;
    return this;
  }
}
