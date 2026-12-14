// Port of [src/types.ml], [src/node.ml], [src/kind.ml], [src/scope.ml] and
// [src/on_update_handler.ml].
//
// A [Node<T>] is a vertex in the computation graph. Nodes point down to their children
// (the nodes they read) at all times, and children point up to their parents only while
// the parent is necessary. That asymmetry is what makes unobserved subgraphs free: a
// change never reaches a node nobody is looking at.

import { physEqual, type Cutoff } from "./cutoff.ts";
import type { InternalObserver, Observer } from "./observer.ts";
import type { State } from "./state.ts";
import type { StepFunction } from "./step-function.ts";

/** OCaml's [Stabilization_num.none]. */
export const NONE = -1;

type AnyNode = Node<any>;

// -------------------------------------------------------------------------------------
// The records behind each kind of node. Comments on the fields are in the OCaml sources.

export interface VarInternal<T> {
  value: T;
  /** Set when the var is set during stabilization; applied when stabilization ends. */
  valueSetDuringStabilization: { value: T } | null;
  setAt: number;
  watch: Node<T>;
}

export interface Bind<A, B> {
  main: Node<B>;
  f: (a: A) => Node<B>;
  lhs: Node<A>;
  lhsChange: Node<void>;
  rhs: Node<B> | null;
  /** Head of the list of nodes created by the most recent call to [f]. */
  allNodesCreatedOnRhs: AnyNode | null;
}

/** [null] is the top scope; otherwise the bind whose right-hand side is running. */
export type Scope = Bind<any, any> | null;

export const scopeHeight = (scope: Scope): number =>
  scope === null ? -1 : scope.lhsChange.height;
export const scopeIsValid = (scope: Scope): boolean => scope === null || scope.main.isValid();
export const scopeIsNecessary = (scope: Scope): boolean =>
  scope === null || scope.main.isNecessary();

export interface IfThenElse<T> {
  main: Node<T>;
  test: Node<boolean>;
  testChange: Node<void>;
  currentBranch: Node<T> | null;
  then: Node<T>;
  else: Node<T>;
}

export interface Join<T> {
  main: Node<T>;
  lhs: Node<Node<T>>;
  lhsChange: Node<void>;
  rhs: Node<T> | null;
}

export interface Freeze<T> {
  child: Node<T>;
  onlyFreezeWhen: (value: T) => boolean;
}

export interface ArrayFold<A, Acc> {
  init: Acc;
  f: (acc: Acc, a: A) => Acc;
  children: readonly Node<A>[];
}

export interface UnorderedArrayFold<A, Acc> {
  main: Node<Acc>;
  init: Acc;
  f: (acc: Acc, a: A) => Acc;
  update: (acc: Acc, oldValue: A, newValue: A) => Acc;
  fullComputeEveryNChanges: number;
  children: readonly Node<A>[];
  foldValue: { value: Acc } | null;
  numChangesSinceLastFullCompute: number;
}

export interface ExpertEdge<T> {
  child: Node<T>;
  onChange: (value: T) => void;
  /** Position in the parent's [children] while the edge is attached, else [null]. */
  index: number | null;
}

export interface Expert<T> {
  f: () => T;
  onObservabilityChange: (isNowObservable: boolean) => void;
  children: ExpertEdge<any>[];
  /** Makes the node stale. Set whenever the set of children changes. */
  forceStale: boolean;
  numInvalidChildren: number;
  /** Whether every child's [onChange] should fire when the node next runs. */
  willFireAllCallbacks: boolean;
}

export interface ClockInternal {
  state: State;
  now: VarInternal<number>;
  /** Binary min-heap on [at]. Replaces OCaml's timing wheel. */
  alarms: Alarm[];
}

export type AlarmAction =
  | { type: "at"; at: At }
  | { type: "atIntervals"; atIntervals: AtIntervals }
  | { type: "snapshot"; snapshot: Snapshot<any> }
  | { type: "stepFunction"; stepFunction: StepFunctionNode<any> };

export interface Alarm {
  at: number;
  action: AlarmAction;
  /** Position in the clock's heap, or [-1] when not scheduled. */
  heapIndex: number;
}

export type BeforeOrAfter = "before" | "after";

export interface At {
  main: Node<BeforeOrAfter>;
  at: number;
  alarm: Alarm | null;
  clock: ClockInternal;
}

export interface AtIntervals {
  main: Node<void>;
  base: number;
  interval: number;
  alarm: Alarm | null;
  clock: ClockInternal;
}

export interface Snapshot<T> {
  main: Node<T>;
  at: number;
  before: T;
  valueAt: Node<T>;
  clock: ClockInternal;
}

export interface StepFunctionNode<T> {
  main: Node<T>;
  child: Node<StepFunction<T>> | null;
  extractedStepFunctionFromChildAt: number;
  value: { value: T } | null;
  /** The steps not yet reached, with one element of lookahead. */
  upcomingSteps: Iterator<readonly [number, T]>;
  nextStep: readonly [number, T] | null;
  alarm: Alarm | null;
  alarmAction: AlarmAction;
  clock: ClockInternal;
}

export type Kind<T> =
  | { type: "uninitialized" }
  | { type: "invalid" }
  | { type: "const"; value: T }
  | { type: "var"; var: VarInternal<T> }
  | { type: "map"; f: (...values: any[]) => T; children: readonly AnyNode[] }
  | { type: "mapAsync"; f: (...values: any[]) => Promise<T>; children: readonly AnyNode[] }
  | { type: "arrayFold"; fold: ArrayFold<any, T> }
  | { type: "unorderedArrayFold"; fold: UnorderedArrayFold<any, T> }
  | { type: "bindLhsChange"; bind: Bind<any, any> }
  | { type: "bindMain"; bind: Bind<any, T> }
  | { type: "ifTestChange"; ifThenElse: IfThenElse<any> }
  | { type: "ifThenElse"; ifThenElse: IfThenElse<T> }
  | { type: "joinLhsChange"; join: Join<any> }
  | { type: "joinMain"; join: Join<T> }
  | { type: "freeze"; freeze: Freeze<T> }
  | { type: "at"; at: At }
  | { type: "atIntervals"; atIntervals: AtIntervals }
  | { type: "snapshot"; snapshot: Snapshot<T> }
  | { type: "stepFunction"; stepFunction: StepFunctionNode<T> }
  | { type: "expert"; expert: Expert<T> };

export const BIND_RHS_CHILD_INDEX = 1;
export const FREEZE_CHILD_INDEX = 0;
export const IF_BRANCH_CHILD_INDEX = 1;
export const JOIN_RHS_CHILD_INDEX = 1;

const NO_CHILDREN: readonly AnyNode[] = [];

/**
 * Port of [Kind.iteri_children], returning the children as an array whose positions are
 * the child indexes. Time-based nodes have no children: they are woken by alarms rather
 * than by being parents of the clock.
 */
export function childrenOfKind(kind: Kind<any>): readonly AnyNode[] {
  switch (kind.type) {
    case "uninitialized":
    case "invalid":
    case "const":
    case "var":
    case "at":
    case "atIntervals":
    case "snapshot":
      return NO_CHILDREN;
    case "map":
    case "mapAsync":
      return kind.children;
    case "arrayFold":
      return kind.fold.children;
    case "unorderedArrayFold":
      return kind.fold.children;
    case "bindLhsChange":
      return [kind.bind.lhs];
    case "bindMain":
      // [lhsChange] must come before [rhs]; [State.becameNecessary] relies on it.
      return kind.bind.rhs === null ? [kind.bind.lhsChange] : [kind.bind.lhsChange, kind.bind.rhs];
    case "ifTestChange":
      return [kind.ifThenElse.test];
    case "ifThenElse":
      return kind.ifThenElse.currentBranch === null
        ? [kind.ifThenElse.testChange]
        : [kind.ifThenElse.testChange, kind.ifThenElse.currentBranch];
    case "joinLhsChange":
      return [kind.join.lhs];
    case "joinMain":
      return kind.join.rhs === null ? [kind.join.lhsChange] : [kind.join.lhsChange, kind.join.rhs];
    case "freeze":
      return [kind.freeze.child];
    case "stepFunction":
      return kind.stepFunction.child === null ? NO_CHILDREN : [kind.stepFunction.child];
    case "expert":
      return kind.expert.children.map((edge) => edge.child);
  }
}

// -------------------------------------------------------------------------------------
// On-update handlers

/** Port of [On_update_handler.Node_update]. */
export type NodeUpdate<T> =
  | { type: "necessary"; value: T }
  | { type: "changed"; oldValue: T; newValue: T }
  | { type: "invalidated" }
  | { type: "unnecessary" };

/** Port of [Observer.Update]. An observer never sees [unnecessary]. */
export type ObserverUpdate<T> =
  | { type: "initialized"; value: T }
  | { type: "changed"; oldValue: T; newValue: T }
  | { type: "invalidated" };

type PreviousUpdateKind =
  | "neverBeenUpdated"
  | "necessary"
  | "changed"
  | "invalidated"
  | "unnecessary";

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

/** Port of [Incremental.Node_value]. */
export type NodeValue<T> =
  | { type: "invalid" }
  | { type: "necessaryMaybeStale"; value: T | undefined; hasValue: boolean }
  | { type: "unnecessaryMaybeStale"; value: T | undefined; hasValue: boolean };

// -------------------------------------------------------------------------------------
// Node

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

  /**
   * Used to visit nodes in topological order. If the node is necessary then
   * [height > scopeHeight(createdIn)] and [height > child.height] for every child;
   * otherwise [height === -1].
   */
  height = -1;
  heightInRecomputeHeap = -1;
  prevInRecomputeHeap: AnyNode | null = null;
  nextInRecomputeHeap: AnyNode | null = null;
  heightInAdjustHeightsHeap = -1;
  nextInAdjustHeightsHeap: AnyNode | null = null;

  /** The scope the node was created in. Mutable only for rescoping. */
  createdIn: Scope;
  /** Links the nodes created on the right-hand side of the same bind. */
  nextNodeInSameScope: AnyNode | null = null;

  /** Present only while the parent is necessary. */
  readonly parents: AnyNode[] = [];
  /** [child_i.parents[myParentIndexInChildAtIndex[i]] === this], or [-1]. */
  myParentIndexInChildAtIndex: number[] = [];
  /** [parents[i]]'s child at [myChildIndexInParentAtIndex[i]] is this node. */
  readonly myChildIndexInParentAtIndex: number[] = [];

  readonly observers = new Set<InternalObserver<T>>();
  onUpdateHandlers: OnUpdateHandler<T>[] = [];
  /** Handlers on this node plus handlers on its in-use observers. */
  numOnUpdateHandlers = 0;
  isInHandleAfterStabilization = false;

  /** Temporarily set by [State.changeChild]. */
  forceNecessary = false;

  /** Free-form label, shown by [saveDot]. */
  userInfo: string | undefined = undefined;

  kind!: Kind<T>;

  constructor(
    readonly state: State,
    createdIn: Scope,
    kind: Kind<T>,
  ) {
    this.createdIn = createdIn;
    this.setKind(kind);
    // Port of [Scope.add_node].
    if (createdIn !== null) {
      this.nextNodeInSameScope = createdIn.allNodesCreatedOnRhs;
      createdIn.allNodesCreatedOnRhs = this;
    }
  }

  /** Port of [Node.set_kind]. */
  setKind(kind: Kind<T>): void {
    this.kind = kind;
    this.myParentIndexInChildAtIndex = new Array(childrenOfKind(kind).length).fill(-1);
  }

  children(): readonly AnyNode[] {
    return childrenOfKind(this.kind);
  }

  isValid(): boolean {
    return this.kind.type !== "invalid";
  }

  isConst(): boolean {
    return this.kind.type === "const";
  }

  isInRecomputeHeap(): boolean {
    return this.heightInRecomputeHeap >= 0;
  }

  /** A node is necessary if something is looking at it: a parent or an observer. */
  isNecessary(): boolean {
    return (
      this.parents.length > 0 ||
      this.observers.size > 0 ||
      this.kind.type === "freeze" ||
      this.forceNecessary
    );
  }

  private isStaleWithRespectToAChild(): boolean {
    for (const child of this.children()) {
      if (child.changedAt > this.recomputedAt) return true;
    }
    return false;
  }

  /** Port of [Node.is_stale]. */
  isStale(): boolean {
    const kind = this.kind;
    switch (kind.type) {
      case "uninitialized":
        throw new Error("isStale on an uninitialized node");
      // Never stale: invalidity is propagated to ancestors immediately.
      case "invalid":
        return false;
      // Stale only at initialization, or when an alarm clears [recomputedAt].
      case "const":
      case "at":
      case "atIntervals":
      case "snapshot":
        return this.recomputedAt === NONE;
      case "var":
        return kind.var.setAt > this.recomputedAt;
      case "expert":
        return (
          kind.expert.forceStale ||
          this.recomputedAt === NONE ||
          this.isStaleWithRespectToAChild()
        );
      default:
        return this.recomputedAt === NONE || this.isStaleWithRespectToAChild();
    }
  }

  needsToBeComputed(): boolean {
    return this.isNecessary() && this.isStale();
  }

  /**
   * Port of [Node.should_be_invalidated]. A node with a fixed set of children is invalid
   * as soon as one child is. The main nodes of [bind], [if_] and [join] are invalid only
   * if their change node is: their other child may be swapped for a valid one.
   */
  shouldBeInvalidated(): boolean {
    const kind = this.kind;
    switch (kind.type) {
      case "uninitialized":
        throw new Error("shouldBeInvalidated on an uninitialized node");
      case "invalid":
      case "const":
      case "var":
      case "at":
      case "atIntervals":
      case "snapshot":
      // An expert node can drop an invalid child, so it is only checked when it runs.
      case "expert":
        return false;
      case "bindMain":
        return !kind.bind.lhsChange.isValid();
      case "ifThenElse":
        return !kind.ifThenElse.testChange.isValid();
      case "joinMain":
        return !kind.join.lhsChange.isValid();
      default:
        return this.children().some((child) => !child.isValid());
    }
  }

  valueExn(): T {
    if (!this.hasValue) throw new Error(`attempt to get value of an invalid node (node ${this.id})`);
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

  /** Port of [Node.swap_children_except_in_kind]. */
  static swapChildrenExceptInKind(
    parent: AnyNode,
    child1: AnyNode,
    childIndex1: number,
    child2: AnyNode,
    childIndex2: number,
  ): void {
    const indexOfParentInChild1 = parent.myParentIndexInChildAtIndex[childIndex1];
    const indexOfParentInChild2 = parent.myParentIndexInChildAtIndex[childIndex2];
    child1.myChildIndexInParentAtIndex[indexOfParentInChild1] = childIndex2;
    child2.myChildIndexInParentAtIndex[indexOfParentInChild2] = childIndex1;
    parent.myParentIndexInChildAtIndex[childIndex1] = indexOfParentInChild2;
    parent.myParentIndexInChildAtIndex[childIndex2] = indexOfParentInChild1;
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

  // -----------------------------------------------------------------------------------
  // Convenience methods; the implementations live in [State].

  map<R>(f: (value: T) => R): Node<R> {
    return this.state.map(this, f);
  }

  mapAsync<R>(f: (value: T) => Promise<R>): Node<R> {
    return this.state.mapAsync([this as Node<T>], f);
  }

  bind<R>(f: (value: T) => Node<R>): Node<R> {
    return this.state.bind(this, f);
  }

  freeze(when?: (value: T) => boolean): Node<T> {
    return this.state.freeze(this, when);
  }

  dependOn(dependOn: AnyNode): Node<T> {
    return this.state.dependOn(this, dependOn);
  }

  observe(options?: { shouldFinalize?: boolean }): Observer<T> {
    return this.state.observe(this, options);
  }

  /** Registers [f] to run after each stabilization in which this node's status changed. */
  onUpdate(f: (update: NodeUpdate<T>) => void): void {
    this.state.nodeOnUpdate(this, f);
  }

  setCutoff(cutoff: Cutoff<T>): this {
    this.cutoff = cutoff;
    return this;
  }

  getCutoff(): Cutoff<T> {
    return this.cutoff;
  }

  setUserInfo(info: string | undefined): this {
    this.userInfo = info;
    return this;
  }

  /** The node's current value and status, without requiring an observer. For debugging. */
  nodeValue(): NodeValue<T> {
    if (!this.isValid()) return { type: "invalid" };
    return {
      type: this.isNecessary() ? "necessaryMaybeStale" : "unnecessaryMaybeStale",
      value: this.value,
      hasValue: this.hasValue,
    };
  }
}
