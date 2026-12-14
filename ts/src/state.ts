// Port of [src/state.ml].
//
// A [State] is one independent incremental world (OCaml: one call to [Incremental.Make]).
// It owns the recompute heap and implements every algorithm that touches more than one
// node: making nodes necessary and unnecessary, invalidation, restructuring the graph for
// [bind] / [if_] / [join], recomputing, cutoff, and stabilization.
//
// Deliberate differences from the OCaml version:
//   - [becameNecessary] and [becameUnnecessary] use explicit stacks instead of recursion,
//     and [maybeChangeValue] always queues parents on the recompute heap instead of
//     recomputing a lone parent directly, so that deep graphs cannot overflow the JS
//     stack. Values are identical; only the two "recomputed directly" stats are absent.
//   - There is no height limit by default (OCaml: 128), because the heaps here grow on
//     demand. Cycles are still detected. [setMaxHeightAllowed] restores a limit.
//   - Time is a plain number and alarms live in a binary heap, not a timing wheel.
//   - [mapAsync] and [stabilizeAsync] are additions; see [stabilizeAsync].

import { AdjustHeightsHeap } from "./adjust-heights-heap.ts";
import { BalancedReducer } from "./balanced-reducer.ts";
import { never as cutoffNever } from "./cutoff.ts";
import {
  arrayFoldCompute,
  expertAddChildEdge,
  expertBeforeMainComputation,
  expertCreate,
  expertMakeStale,
  expertObservabilityChange,
  expertRemoveLastChildEdge,
  expertRunEdgeCallback,
  expertSwapChildren,
  stepFunctionAdvance,
  stepFunctionSetSteps,
  uafChildChanged,
  uafCompute,
  uafForceFullCompute,
} from "./kinds.ts";
import {
  BIND_RHS_CHILD_INDEX,
  FREEZE_CHILD_INDEX,
  IF_BRANCH_CHILD_INDEX,
  JOIN_RHS_CHILD_INDEX,
  NONE,
  Node,
  OnUpdateHandler,
  scopeHeight,
  scopeIsNecessary,
  scopeIsValid,
  type Alarm,
  type AlarmAction,
  type At,
  type AtIntervals,
  type BeforeOrAfter,
  type Bind,
  type ClockInternal,
  type Expert,
  type ExpertEdge,
  type IfThenElse,
  type Join,
  type Kind,
  type NodeUpdate,
  type ObserverUpdate,
  type Scope,
  type Snapshot,
  type StepFunctionNode,
  type UnorderedArrayFold,
  type VarInternal,
} from "./node.ts";
import { InternalObserver, Observer } from "./observer.ts";
import { RecomputeHeap } from "./recompute-heap.ts";
import { createExn as stepFunctionCreateExn, type StepFunction } from "./step-function.ts";

type AnyNode = Node<any>;

type Status =
  | { type: "notStabilizing" }
  | { type: "stabilizing" }
  | { type: "runningOnUpdateHandlers" }
  | { type: "stabilizePreviouslyRaised"; error: unknown };

/** Maps a tuple of nodes to the tuple of their value types. */
export type Values<N extends readonly AnyNode[]> = {
  [K in keyof N]: N[K] extends Node<infer V> ? V : never;
};

export interface StateOptions {
  /** Defaults to no limit. */
  maxHeightAllowed?: number;
  /**
   * When a bind's left-hand side changes, whether to invalidate the nodes created by the
   * previous call to its function (the default), or to move them to the enclosing scope.
   */
  bindLhsChangeShouldInvalidateRhs?: boolean;
}

export interface Stats {
  maxNumParents: number;
  percentageOfNodesByNumParents: [numParents: number, percentage: number][];
}

/** How an unordered array fold accounts for one child changing. */
export type UnorderedArrayFoldUpdate<A, Acc> =
  | { type: "fInverse"; fInverse: (acc: Acc, a: A) => Acc }
  | { type: "update"; update: (acc: Acc, oldValue: A, newValue: A) => Acc };

export type StepResult = "keepGoing" | "done";

// -------------------------------------------------------------------------------------
// Var

/** A leaf of the graph whose value is set from outside. */
export class Var<T> {
  /** @internal */
  constructor(
    private readonly state: State,
    /** @internal */
    readonly internal: VarInternal<T>,
  ) {}

  /** The node to build computations on. */
  watch(): Node<T> {
    return this.internal.watch;
  }

  /**
   * Sets the var. Outside stabilization this takes effect at the next [stabilize]. During
   * stabilization the set is deferred until the current stabilization ends.
   */
  set(value: T): void {
    this.state.setVar(this.internal, value);
  }

  /** The value as of the most recent [set] made outside stabilization. */
  get value(): T {
    return this.internal.value;
  }

  /** Like [value], but also sees a [set] made during the current stabilization. */
  get latestValue(): T {
    const pending = this.internal.valueSetDuringStabilization;
    return pending !== null ? pending.value : this.internal.value;
  }

  replace(f: (value: T) => T): void {
    this.set(f(this.latestValue));
  }
}

// -------------------------------------------------------------------------------------
// Clock

/**
 * A source of time for [at], [atIntervals], [snapshot] and step functions. Time only
 * moves when [advanceClock] is called, and its effects are seen at the next stabilize.
 */
export class Clock {
  /** @internal */
  constructor(
    private readonly state: State,
    /** @internal */
    readonly internal: ClockInternal,
  ) {}

  get now(): number {
    return this.internal.now.value;
  }

  watchNow(): Node<number> {
    return this.internal.now.watch;
  }

  /** The number of alarms currently scheduled. */
  get alarmCount(): number {
    return this.internal.alarms.length;
  }

  advanceClock(to: number): void {
    this.state.advanceClock(this.internal, to);
  }

  advanceClockBy(span: number): void {
    this.advanceClock(this.now + span);
  }

  /** ["before"] until the clock reaches [time], then ["after"]. */
  at(time: number): Node<BeforeOrAfter> {
    return this.state.at(this.internal, time);
  }

  after(span: number): Node<BeforeOrAfter> {
    return this.at(this.now + span);
  }

  /** A node that changes each time the clock crosses a multiple of [interval]. */
  atIntervals(interval: number): Node<void> {
    return this.state.atIntervals(this.internal, interval);
  }

  stepFunction<T>(init: T, steps: readonly (readonly [number, T])[]): Node<T> {
    return this.incrementalStepFunction(this.state.const(stepFunctionCreateExn(init, steps)));
  }

  incrementalStepFunction<T>(child: Node<StepFunction<T>>): Node<T> {
    return this.state.incrementalStepFunction(this.internal, child);
  }

  /**
   * [before] until the clock reaches [at], then the value [valueAt] has at that moment,
   * forever. Throws if [at] is already in the past.
   */
  snapshot<T>(valueAt: Node<T>, options: { at: number; before: T }): Node<T> {
    return this.state.snapshot(this.internal, valueAt, options.at, options.before);
  }
}

// -------------------------------------------------------------------------------------
// State

export class State {
  private status: Status = { type: "notStabilizing" };
  /** Starts at zero and is incremented at the end of each stabilization. */
  private stabilizationNum = 0;
  private scope: Scope = null;
  private readonly recomputeHeap = new RecomputeHeap();
  private readonly adjustHeightsHeap: AdjustHeightsHeap;
  private readonly bindLhsChangeShouldInvalidateRhs: boolean;

  /**
   * Nodes with an invalid child that should be considered for invalidation. Used only
   * while the graph is being restructured.
   */
  private readonly propagateInvalidityStack: AnyNode[] = [];

  private numActiveObserversCount = 0;
  /** Observers whose state is [inUse] or [disallowed]. */
  private readonly allObservers = new Set<InternalObserver<any>>();
  /** Created since the start of the most recent stabilization; linked at the next one. */
  private readonly newObservers: InternalObserver<any>[] = [];
  /** Disallowed since the start of the most recent stabilization; unlinked at the next. */
  private readonly disallowedObservers: InternalObserver<any>[] = [];
  /** Observers whose wrapper was garbage collected; handled at the next stabilization. */
  private readonly finalizedObservers: InternalObserver<any>[] = [];
  private readonly observerFinalizer = new FinalizationRegistry<InternalObserver<any>>(
    (internal) => this.finalizedObservers.push(internal),
  );
  /** Vars set during stabilization; the sets are applied when stabilization ends. */
  private readonly setDuringStabilization: VarInternal<any>[] = [];
  /** Nodes whose on-update handlers should be considered at the end of stabilization. */
  private readonly handleAfterStabilizationStack: AnyNode[] = [];

  private numNodesCreatedCount = 0;
  private numNodesRecomputedCount = 0;
  private numNodesChangedCount = 0;
  private numNodesInvalidatedCount = 0;
  private numNodesBecameNecessaryCount = 0;
  private numNodesBecameUnnecessaryCount = 0;
  private numVarSetsCount = 0;

  constructor(options: StateOptions = {}) {
    this.adjustHeightsHeap = new AdjustHeightsHeap(options.maxHeightAllowed ?? Infinity);
    this.bindLhsChangeShouldInvalidateRhs = options.bindLhsChangeShouldInvalidateRhs ?? true;
  }

  // ---------------------------------------------------------------------------------
  // Counters

  get numStabilizes(): number {
    return this.stabilizationNum;
  }
  get numActiveObservers(): number {
    return this.numActiveObserversCount;
  }
  get numNodesCreated(): number {
    return this.numNodesCreatedCount;
  }
  get numNodesRecomputed(): number {
    return this.numNodesRecomputedCount;
  }
  get numNodesChanged(): number {
    return this.numNodesChangedCount;
  }
  get numNodesInvalidated(): number {
    return this.numNodesInvalidatedCount;
  }
  get numNodesBecameNecessary(): number {
    return this.numNodesBecameNecessaryCount;
  }
  get numNodesBecameUnnecessary(): number {
    return this.numNodesBecameUnnecessaryCount;
  }
  get numVarSets(): number {
    return this.numVarSetsCount;
  }
  get maxHeightSeen(): number {
    return this.adjustHeightsHeap.maxHeightSeen;
  }
  get maxHeightAllowed(): number {
    return this.adjustHeightsHeap.maxHeightAllowed;
  }
  get recomputeHeapLength(): number {
    return this.recomputeHeap.length;
  }

  setMaxHeightAllowed(height: number): void {
    this.ensureNotStabilizing("setMaxHeightAllowed", true);
    this.adjustHeightsHeap.setMaxHeightAllowed(height);
  }

  // ---------------------------------------------------------------------------------
  // Status

  private ensureNotStabilizing(name: string, allowInUpdateHandler: boolean): void {
    switch (this.status.type) {
      case "notStabilizing":
        return;
      case "runningOnUpdateHandlers":
        if (!allowInUpdateHandler) throw new Error(`cannot ${name} during on-update handlers`);
        return;
      case "stabilizePreviouslyRaised":
        throw new Error(`cannot ${name} -- stabilize previously raised`, {
          cause: this.status.error,
        });
      case "stabilizing":
        throw new Error(`cannot ${name} during stabilization`);
    }
  }

  amStabilizing(): boolean {
    switch (this.status.type) {
      case "stabilizing":
      case "runningOnUpdateHandlers":
        return true;
      case "notStabilizing":
        return false;
      case "stabilizePreviouslyRaised":
        throw new Error("cannot call amStabilizing -- stabilize previously raised", {
          cause: this.status.error,
        });
    }
  }

  // ---------------------------------------------------------------------------------
  // Scopes

  /** The scope new nodes are currently being created in. [null] is the top scope. */
  currentScope(): Scope {
    return this.scope;
  }

  private runWithScope<R>(scope: Scope, f: () => R): R {
    const saved = this.scope;
    this.scope = scope;
    try {
      return f();
    } finally {
      this.scope = saved;
    }
  }

  /** Runs [f] with [scope] as the current scope. */
  withinScope<R>(scope: Scope, f: () => R): R {
    if (!scopeIsValid(scope)) throw new Error("attempt to run within an invalid scope");
    return this.runWithScope(scope, f);
  }

  // ---------------------------------------------------------------------------------
  // Creating nodes

  private checkSameState(nodes: readonly AnyNode[]): void {
    for (const node of nodes) {
      if (!(node instanceof Node)) throw new Error("expected an incremental node");
      if (node.state !== this) throw new Error("cannot combine nodes from different States");
    }
  }

  private createNodeIn<T>(createdIn: Scope, kind: Kind<T>): Node<T> {
    this.numNodesCreatedCount++;
    return new Node<T>(this, createdIn, kind);
  }

  private createNode<T>(kind: Kind<T>): Node<T> {
    return this.createNodeIn(this.scope, kind);
  }

  /**
   * Creates a var. By default it lives in the top scope even when created on the
   * right-hand side of a bind, so that it survives the bind's left-hand side changing.
   */
  var<T>(value: T, options: { useCurrentScope?: boolean } = {}): Var<T> {
    const scope = options.useCurrentScope ? this.scope : null;
    const watch = this.createNodeIn<T>(scope, { type: "uninitialized" });
    const internal: VarInternal<T> = {
      value,
      valueSetDuringStabilization: null,
      setAt: this.stabilizationNum,
      watch,
    };
    watch.setKind({ type: "var", var: internal });
    return new Var(this, internal);
  }

  const<T>(value: T): Node<T> {
    return this.createNode<T>({ type: "const", value });
  }

  /** Alias of [const]. */
  return<T>(value: T): Node<T> {
    return this.const(value);
  }

  map<A, R>(a: Node<A>, f: (a: A) => R): Node<R> {
    this.checkSameState([a]);
    return this.createNode<R>({ type: "map", f, children: [a] });
  }

  map2<A, B, R>(a: Node<A>, b: Node<B>, f: (a: A, b: B) => R): Node<R> {
    this.checkSameState([a, b]);
    return this.createNode<R>({ type: "map", f, children: [a, b] });
  }

  map3<A, B, C, R>(a: Node<A>, b: Node<B>, c: Node<C>, f: (a: A, b: B, c: C) => R): Node<R> {
    this.checkSameState([a, b, c]);
    return this.createNode<R>({ type: "map", f, children: [a, b, c] });
  }

  /** [map] over any number of nodes. Stands in for OCaml's [map4] .. [map15]. */
  mapN<const N extends readonly AnyNode[], R>(nodes: N, f: (...values: Values<N>) => R): Node<R> {
    this.checkSameState(nodes);
    return this.createNode<R>({
      type: "map",
      f: f as (...values: any[]) => R,
      children: [...nodes],
    });
  }

  /**
   * Like [mapN], but [f] returns a promise. A graph containing such a node must be
   * stabilized with [stabilizeAsync].
   */
  mapAsync<const N extends readonly AnyNode[], R>(
    nodes: N,
    f: (...values: Values<N>) => Promise<R>,
  ): Node<R> {
    this.checkSameState(nodes);
    return this.createNode<R>({
      type: "mapAsync",
      f: f as (...values: any[]) => Promise<R>,
      children: [...nodes],
    });
  }

  both<A, B>(a: Node<A>, b: Node<B>): Node<[A, B]> {
    if (a.kind.type === "const" && b.kind.type === "const") {
      return this.const<[A, B]>([a.kind.value, b.kind.value]);
    }
    return this.map2(a, b, (x, y): [A, B] => [x, y]);
  }

  /**
   * A node whose value is the fold of [f] over the children's values, in order. Every
   * change to any child refolds from scratch; see [unorderedArrayFold] to avoid that.
   */
  arrayFold<A, Acc>(children: readonly Node<A>[], init: Acc, f: (acc: Acc, a: A) => Acc): Node<Acc> {
    this.checkSameState(children);
    if (children.length === 0) return this.const(init);
    return this.createNode<Acc>({ type: "arrayFold", fold: { init, f, children: [...children] } });
  }

  /** A node holding the values of all of [nodes], in order. */
  all<T>(nodes: readonly Node<T>[]): Node<T[]> {
    this.checkSameState(nodes);
    if (nodes.length === 0) return this.const<T[]>([]);
    return this.createNode<T[]>({
      type: "map",
      f: (...values: T[]) => values,
      children: [...nodes],
    });
  }

  /**
   * A fold that is updated in O(1) when one child changes, by undoing that child's old
   * contribution and applying its new one. [f] must not depend on the order of children.
   * A full refold happens every [fullComputeEveryNChanges] changes, which bounds the
   * drift of inexact operations such as floating-point addition.
   */
  unorderedArrayFold<A, Acc>(
    children: readonly Node<A>[],
    options: {
      init: Acc;
      f: (acc: Acc, a: A) => Acc;
      update: UnorderedArrayFoldUpdate<A, Acc>;
      fullComputeEveryNChanges?: number;
    },
  ): Node<Acc> {
    this.checkSameState(children);
    const { init, f } = options;
    const fullComputeEveryNChanges = options.fullComputeEveryNChanges ?? Number.MAX_SAFE_INTEGER;
    if (children.length === 0) return this.const(init);
    if (fullComputeEveryNChanges <= 0) {
      throw new Error(
        `unorderedArrayFold got non-positive fullComputeEveryNChanges: ${fullComputeEveryNChanges}`,
      );
    }
    const spec = options.update;
    const update =
      spec.type === "update"
        ? spec.update
        : (acc: Acc, oldValue: A, newValue: A) => f(spec.fInverse(acc, oldValue), newValue);
    const main = this.createNode<Acc>({ type: "uninitialized" });
    const fold: UnorderedArrayFold<A, Acc> = {
      main,
      init,
      f,
      update,
      fullComputeEveryNChanges,
      children: [...children],
      foldValue: null,
      // Equal to [fullComputeEveryNChanges] so that the first computation is a full one.
      numChangesSinceLastFullCompute: fullComputeEveryNChanges,
    };
    main.setKind({ type: "unorderedArrayFold", fold });
    return main;
  }

  /** Like [unorderedArrayFold], but the result is [null] while any child is [null]. */
  optUnorderedArrayFold<A, Acc>(
    children: readonly Node<A | null>[],
    options: {
      init: Acc;
      f: (acc: Acc, a: A) => Acc;
      fInverse: (acc: Acc, a: A) => Acc;
      fullComputeEveryNChanges?: number;
    },
  ): Node<Acc | null> {
    type Pair = readonly [acc: Acc, numNull: number];
    const fold = this.unorderedArrayFold<A | null, Pair>(children, {
      init: [options.init, 0],
      f: ([acc, numNull], x) => (x === null ? [acc, numNull + 1] : [options.f(acc, x), numNull]),
      update: {
        type: "fInverse",
        fInverse: ([acc, numNull], x) =>
          x === null ? [acc, numNull - 1] : [options.fInverse(acc, x), numNull],
      },
      fullComputeEveryNChanges: options.fullComputeEveryNChanges,
    });
    return this.map(fold, ([acc, numNull]) => (numNull === 0 ? acc : null));
  }

  atLeastKOf(nodes: readonly Node<boolean>[], k: number): Node<boolean> {
    const count = this.unorderedArrayFold<boolean, number>(nodes, {
      init: 0,
      f: (numTrue, b) => numTrue + (b ? 1 : 0),
      update: { type: "fInverse", fInverse: (numTrue, b) => numTrue - (b ? 1 : 0) },
    });
    return this.map(count, (numTrue) => numTrue >= k);
  }

  exists(nodes: readonly Node<boolean>[]): Node<boolean> {
    return this.atLeastKOf(nodes, 1);
  }

  forAll(nodes: readonly Node<boolean>[]): Node<boolean> {
    return this.atLeastKOf(nodes, nodes.length);
  }

  sum<A>(
    nodes: readonly Node<A>[],
    options: {
      zero: A;
      add: (a: A, b: A) => A;
      sub: (a: A, b: A) => A;
      fullComputeEveryNChanges?: number;
    },
  ): Node<A> {
    return this.unorderedArrayFold<A, A>(nodes, {
      init: options.zero,
      f: options.add,
      update: { type: "fInverse", fInverse: options.sub },
      fullComputeEveryNChanges: options.fullComputeEveryNChanges,
    });
  }

  optSum<A>(
    nodes: readonly Node<A | null>[],
    options: {
      zero: A;
      add: (a: A, b: A) => A;
      sub: (a: A, b: A) => A;
      fullComputeEveryNChanges?: number;
    },
  ): Node<A | null> {
    return this.optUnorderedArrayFold<A, A>(nodes, {
      init: options.zero,
      f: options.add,
      fInverse: options.sub,
      fullComputeEveryNChanges: options.fullComputeEveryNChanges,
    });
  }

  /** Exact for integers. */
  sumInt(nodes: readonly Node<number>[]): Node<number> {
    return this.sum(nodes, { zero: 0, add: (a, b) => a + b, sub: (a, b) => a - b });
  }

  /** Refolds from scratch every [nodes.length] changes to bound floating-point drift. */
  sumFloat(nodes: readonly Node<number>[]): Node<number> {
    return this.sum(nodes, {
      zero: 0,
      add: (a, b) => a + b,
      sub: (a, b) => a - b,
      fullComputeEveryNChanges: nodes.length,
    });
  }

  /**
   * Reduces [f(child)] over all children with an associative [reduce], arranged as a
   * balanced tree so that one child changing costs O(log n) calls to [reduce]. Returns
   * [null] for no children. Port of [src/reduce_balanced.ml].
   */
  reduceBalanced<A, B>(
    children: readonly Node<A>[],
    f: (a: A) => B,
    reduce: (a: B, b: B) => B,
  ): Node<B> | null {
    this.checkSameState(children);
    if (children.length === 0) return null;
    const reducer = new BalancedReducer<B>(children.length, reduce);
    const node = this.expertCreate(() => reducer.compute());
    children.forEach((child, i) => {
      this.expertAddDependency(node, {
        child,
        onChange: (a: A) => reducer.set(i, f(a)),
        index: null,
      });
    });
    return node;
  }

  /**
   * [output]'s cutoff becomes "cut off unless [input] changed in this stabilization", so
   * that [output] changes exactly when [input] does.
   */
  private preserveCutoff<T>(input: Node<T>, output: Node<T>): void {
    output.cutoff = () => input.changedAt === output.changedAt;
  }

  /** A node with [input]'s value that additionally keeps [dependOn] necessary. */
  dependOn<T>(input: Node<T>, dependOn: AnyNode): Node<T> {
    const output = this.map2(input, dependOn, (a) => a);
    this.preserveCutoff(input, output);
    return output;
  }

  /** A node with [input]'s value such that [input] is necessary while the result is reachable. */
  necessaryIfAlive<T>(input: Node<T>): Node<T> {
    const observer = this.observe(input);
    // The closure holds [observer], so the observer lives exactly as long as [output].
    const output = this.map(input, (a) => {
      void observer;
      return a;
    });
    this.preserveCutoff(input, output);
    return output;
  }

  /**
   * [bind(lhs, f)] is a node whose value is the value of the node [f] returns for [lhs]'s
   * current value. [f] is called again each time [lhs] changes, and may build a different
   * graph each time.
   */
  bind<A, B>(lhs: Node<A>, f: (a: A) => Node<B>): Node<B> {
    this.checkSameState([lhs]);
    const lhsChange = this.createNode<void>({ type: "uninitialized" });
    const main = this.createNode<B>({ type: "uninitialized" });
    const bind: Bind<A, B> = { main, f, lhs, lhsChange, rhs: null, allNodesCreatedOnRhs: null };
    // Never cut off, so that [main] is recomputed whenever [lhs] changes, even when [f]
    // returns an existing node that is already up to date.
    lhsChange.cutoff = cutoffNever;
    lhsChange.setKind({ type: "bindLhsChange", bind });
    main.setKind({ type: "bindMain", bind });
    return main;
  }

  bind2<A, B, R>(a: Node<A>, b: Node<B>, f: (a: A, b: B) => Node<R>): Node<R> {
    return this.bind(this.map2(a, b, (x, y): [A, B] => [x, y]), ([x, y]) => f(x, y));
  }

  bind3<A, B, C, R>(
    a: Node<A>,
    b: Node<B>,
    c: Node<C>,
    f: (a: A, b: B, c: C) => Node<R>,
  ): Node<R> {
    return this.bind(
      this.map3(a, b, c, (x, y, z): [A, B, C] => [x, y, z]),
      ([x, y, z]) => f(x, y, z),
    );
  }

  bindN<const N extends readonly AnyNode[], R>(
    nodes: N,
    f: (...values: Values<N>) => Node<R>,
  ): Node<R> {
    return this.bind(this.all(nodes as readonly AnyNode[]), (values) =>
      f(...(values as unknown as Values<N>)),
    );
  }

  /** The value of the node that [lhs] currently holds. */
  join<T>(lhs: Node<Node<T>>): Node<T> {
    this.checkSameState([lhs]);
    const lhsChange = this.createNode<void>({ type: "uninitialized" });
    const main = this.createNode<T>({ type: "uninitialized" });
    const join: Join<T> = { lhs, lhsChange, rhs: null, main };
    lhsChange.cutoff = cutoffNever;
    lhsChange.setKind({ type: "joinLhsChange", join });
    main.setKind({ type: "joinMain", join });
    return main;
  }

  /** Only the branch currently selected by [test] is necessary. */
  if<T>(test: Node<boolean>, then: Node<T>, else_: Node<T>): Node<T> {
    this.checkSameState([test, then, else_]);
    const testChange = this.createNode<void>({ type: "uninitialized" });
    const main = this.createNode<T>({ type: "uninitialized" });
    const ifThenElse: IfThenElse<T> = {
      test,
      then,
      else: else_,
      testChange,
      main,
      currentBranch: null,
    };
    testChange.cutoff = cutoffNever;
    testChange.setKind({ type: "ifTestChange", ifThenElse });
    main.setKind({ type: "ifThenElse", ifThenElse });
    return main;
  }

  private setFreeze<T>(node: Node<T>, child: Node<T>, onlyFreezeWhen: (value: T) => boolean): void {
    // Making the kind [freeze] makes the node necessary.
    const wasNecessary = node.isNecessary();
    node.setKind({ type: "freeze", freeze: { child, onlyFreezeWhen } });
    if (wasNecessary) this.addParent(child, node, FREEZE_CHILD_INDEX);
    else this.becameNecessary(node);
  }

  /**
   * Tracks [child] until [when] holds of its value, then keeps that value forever and
   * stops depending on [child]. Necessary from creation until it freezes.
   */
  freeze<T>(child: Node<T>, when: (value: T) => boolean = () => true): Node<T> {
    this.checkSameState([child]);
    const node = this.createNodeIn<T>(null, { type: "uninitialized" });
    this.setFreeze(node, child, when);
    return node;
  }

  /** A memoized thunk that runs [f] in the scope current now, whenever it is first called. */
  lazyFromFun<T>(f: () => T): () => T {
    const scope = this.scope;
    let result: { value: T } | null = null;
    return () => {
      if (result === null) result = { value: this.withinScope(scope, f) };
      return result.value;
    };
  }

  /**
   * Memoizes [f] by [projectKey(a)]. [f] runs in the scope current at the time of this
   * call, as if every result had been created up front.
   */
  memoizeFunByKey<A, K, B>(projectKey: (a: A) => K, f: (a: A) => B): (a: A) => B {
    const scope = this.scope;
    const table = new Map<K, B>();
    return (a) => {
      const key = projectKey(a);
      if (table.has(key)) return table.get(key) as B;
      const b = this.withinScope(scope, () => f(a));
      table.set(key, b);
      return b;
    };
  }

  memoizeFun<A, B>(f: (a: A) => B): (a: A) => B {
    return this.memoizeFunByKey((a) => a, f);
  }

  /** Like [memoizeFunByKey], but an entry is dropped once its result is garbage collected. */
  weakMemoizeFunByKey<A, K, B extends object>(projectKey: (a: A) => K, f: (a: A) => B): (a: A) => B {
    const scope = this.scope;
    const table = new Map<K, WeakRef<B>>();
    const registry = new FinalizationRegistry<K>((key) => {
      if (table.get(key)?.deref() === undefined) table.delete(key);
    });
    return (a) => {
      const key = projectKey(a);
      const existing = table.get(key)?.deref();
      if (existing !== undefined) return existing;
      const b = this.withinScope(scope, () => f(a));
      table.set(key, new WeakRef(b));
      registry.register(b, key);
      return b;
    };
  }

  weakMemoizeFun<A, B extends object>(f: (a: A) => B): (a: A) => B {
    return this.weakMemoizeFunByKey((a) => a, f);
  }

  // ---------------------------------------------------------------------------------
  // Heights

  private setHeight(node: AnyNode, height: number): void {
    this.adjustHeightsHeap.setHeight(node, height);
  }

  // ---------------------------------------------------------------------------------
  // Necessary / unnecessary

  private handleAfterStabilization(node: AnyNode): void {
    if (!node.isInHandleAfterStabilization) {
      node.isInHandleAfterStabilization = true;
      this.handleAfterStabilizationStack.push(node);
    }
  }

  private removeChildren(parent: AnyNode): void {
    const children = parent.children();
    for (let childIndex = 0; childIndex < children.length; childIndex++) {
      this.removeChild(children[childIndex], parent, childIndex);
    }
  }

  private removeChild(child: AnyNode, parent: AnyNode, childIndex: number): void {
    Node.removeParent(child, parent, childIndex);
    this.checkIfUnnecessary(child);
  }

  private checkIfUnnecessary(node: AnyNode): void {
    if (!node.isNecessary()) this.becameUnnecessary(node);
  }

  /** Port of [became_unnecessary], with the recursion through children made explicit. */
  private becameUnnecessary(root: AnyNode): void {
    const worklist: AnyNode[] = [root];
    while (worklist.length > 0) {
      const node = worklist.pop()!;
      this.numNodesBecameUnnecessaryCount++;
      if (node.numOnUpdateHandlers > 0) this.handleAfterStabilization(node);
      node.height = -1;
      const children = node.children();
      for (let childIndex = 0; childIndex < children.length; childIndex++) {
        const child = children[childIndex];
        Node.removeParent(child, node, childIndex);
        if (!child.isNecessary()) worklist.push(child);
      }
      if (node.kind.type === "unorderedArrayFold") uafForceFullCompute(node.kind.fold);
      else if (node.kind.type === "expert") expertObservabilityChange(node.kind.expert, false);
      if (node.isInRecomputeHeap()) this.recomputeHeap.remove(node);
    }
  }

  /**
   * Port of [became_necessary] and [add_parent_without_adjusting_heights], with the
   * recursion made explicit. Makes [root] and all its descendants necessary: adds parent
   * pointers from children, sets heights so that every parent is strictly above its
   * children and its scope, and puts stale nodes in the recompute heap.
   */
  private becameNecessaryWithoutPropagating(root: AnyNode): void {
    const stack: { node: AnyNode; children: readonly AnyNode[]; next: number }[] = [];
    const enter = (node: AnyNode) => {
      if (node.isValid() && !scopeIsNecessary(node.createdIn)) {
        throw new Error(
          `Trying to make a node necessary whose defining bind is not necessary (node ${node.id})`,
        );
      }
      this.numNodesBecameNecessaryCount++;
      if (node.numOnUpdateHandlers > 0) this.handleAfterStabilization(node);
      this.setHeight(node, scopeHeight(node.createdIn) + 1);
      stack.push({ node, children: node.children(), next: 0 });
    };
    // What the parent does once [child] is connected and necessary.
    const afterChild = (parent: AnyNode, child: AnyNode, childIndex: number) => {
      if (parent.kind.type === "expert") expertRunEdgeCallback(parent.kind.expert, childIndex);
      if (child.height >= parent.height) this.setHeight(parent, child.height + 1);
    };
    enter(root);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const node = frame.node;
      if (frame.next < frame.children.length) {
        const childIndex = frame.next++;
        const child = frame.children[childIndex];
        const wasNecessary = child.isNecessary();
        Node.addParent(child, node, childIndex);
        if (!child.isValid()) this.propagateInvalidityStack.push(node);
        if (!wasNecessary) enter(child);
        else afterChild(node, child, childIndex);
      } else {
        stack.pop();
        // [node] just became necessary, so it cannot already be in the recompute heap.
        if (node.isStale()) this.recomputeHeap.add(node);
        if (node.kind.type === "expert") expertObservabilityChange(node.kind.expert, true);
        if (stack.length > 0) {
          const parentFrame = stack[stack.length - 1];
          afterChild(parentFrame.node, node, parentFrame.next - 1);
        }
      }
    }
  }

  private becameNecessary(node: AnyNode): void {
    this.becameNecessaryWithoutPropagating(node);
    this.propagateInvalidity();
  }

  /**
   * Port of [add_parent]. Adds the edge, makes [child] necessary if it was not, raises
   * [parent] and its ancestors above [child] if needed (detecting a cycle if the edge
   * closed one), and queues [parent] if the new child makes it stale.
   */
  private addParent(child: AnyNode, parent: AnyNode, childIndex: number): void {
    const wasNecessary = child.isNecessary();
    Node.addParent(child, parent, childIndex);
    if (!child.isValid()) this.propagateInvalidityStack.push(parent);
    if (!wasNecessary) this.becameNecessaryWithoutPropagating(child);
    if (parent.kind.type === "expert") expertRunEdgeCallback(parent.kind.expert, childIndex);
    // Heights are adjusted before propagating invalidity so that cycles are found first.
    if (child.height >= parent.height) {
      this.adjustHeightsHeap.adjustHeights(this.recomputeHeap, child, parent);
    }
    this.propagateInvalidity();
    if (
      !parent.isInRecomputeHeap() &&
      (parent.recomputedAt === NONE || child.changedAt > parent.recomputedAt)
    ) {
      this.recomputeHeap.add(parent);
    }
  }

  /** Port of [change_child]. */
  private changeChild(
    parent: AnyNode,
    oldChild: AnyNode | null,
    newChild: AnyNode,
    childIndex: number,
  ): void {
    if (oldChild === null) {
      this.addParent(newChild, parent, childIndex);
    } else if (oldChild !== newChild) {
      // Removed first because the two share a child index.
      Node.removeParent(oldChild, parent, childIndex);
      // Kept necessary for the moment so that [addParent] cannot find it unnecessary and
      // make it necessary again, which would duplicate its edges.
      oldChild.forceNecessary = true;
      try {
        this.addParent(newChild, parent, childIndex);
      } finally {
        oldChild.forceNecessary = false;
      }
      // Checked last, to avoid making nodes unnecessary and then necessary again.
      this.checkIfUnnecessary(oldChild);
    }
  }

  // ---------------------------------------------------------------------------------
  // Invalidation
  //
  // A node becomes invalid when the left-hand side of the bind it was created under
  // changes, or when invalidity reaches it from a child. An invalid node is disconnected
  // from its children and is never computed again. Invalidity stops at the main nodes of
  // [bind], [if_] and [join], which can replace an invalid child with a valid one.

  private invalidateNode(node: AnyNode): void {
    if (!node.isValid()) return;
    if (node.numOnUpdateHandlers > 0) this.handleAfterStabilization(node);
    node.hasValue = false;
    node.value = undefined;
    node.changedAt = this.stabilizationNum;
    node.recomputedAt = this.stabilizationNum;
    this.numNodesInvalidatedCount++;
    if (node.isNecessary()) {
      this.removeChildren(node);
      // With no children left, lower the height as far as the scope allows.
      node.height = scopeHeight(node.createdIn) + 1;
    }
    const kind = node.kind;
    switch (kind.type) {
      case "at":
        this.removeAlarm(kind.at.clock, kind.at.alarm);
        break;
      case "atIntervals":
        this.removeAlarm(kind.atIntervals.clock, kind.atIntervals.alarm);
        break;
      case "stepFunction":
        this.removeAlarm(kind.stepFunction.clock, kind.stepFunction.alarm);
        break;
      case "bindMain":
        this.invalidateNodesCreatedOnRhs(kind.bind.allNodesCreatedOnRhs);
        break;
      default:
        break;
    }
    node.setKind({ type: "invalid" });
    // Parents are not handled here directly: doing so would modify the list of parents
    // while it is being walked.
    for (const parent of node.parents) this.propagateInvalidityStack.push(parent);
    if (node.isInRecomputeHeap()) this.recomputeHeap.remove(node);
  }

  private invalidateNodesCreatedOnRhs(first: AnyNode | null): void {
    let r = first;
    while (r !== null) {
      const nodeOnRhs = r;
      r = nodeOnRhs.nextNodeInSameScope;
      nodeOnRhs.nextNodeInSameScope = null;
      this.invalidateNode(nodeOnRhs);
    }
  }

  private rescopeNodesCreatedOnRhs(first: AnyNode | null, newScope: Scope): void {
    let r = first;
    while (r !== null) {
      const nodeOnRhs = r;
      r = nodeOnRhs.nextNodeInSameScope;
      nodeOnRhs.nextNodeInSameScope = null;
      nodeOnRhs.createdIn = newScope;
      if (newScope !== null) {
        nodeOnRhs.nextNodeInSameScope = newScope.allNodesCreatedOnRhs;
        newScope.allNodesCreatedOnRhs = nodeOnRhs;
      }
    }
  }

  private propagateInvalidity(): void {
    while (this.propagateInvalidityStack.length > 0) {
      const node = this.propagateInvalidityStack.pop()!;
      if (!node.isValid()) continue;
      if (node.shouldBeInvalidated()) {
        this.invalidateNode(node);
      } else {
        // The node survives with an invalid child, so it must run to deal with it.
        if (node.kind.type === "expert") node.kind.expert.numInvalidChildren++;
        if (!node.isInRecomputeHeap()) this.recomputeHeap.add(node);
      }
    }
  }

  // ---------------------------------------------------------------------------------
  // Recomputing

  private childValues(children: readonly AnyNode[]): unknown[] {
    const values = new Array(children.length);
    for (let i = 0; i < values.length; i++) values[i] = children[i].valueExn();
    return values;
  }

  /** Port of [recompute]. */
  private recompute(node: AnyNode): void {
    this.numNodesRecomputedCount++;
    node.recomputedAt = this.stabilizationNum;
    const kind = node.kind;
    switch (kind.type) {
      case "uninitialized":
        throw new Error("recompute on an uninitialized node");
      case "invalid":
        throw new Error("recompute on an invalid node");
      case "const":
        this.maybeChangeValue(node, kind.value);
        return;
      case "var":
        this.maybeChangeValue(node, kind.var.value);
        return;
      case "map":
        this.maybeChangeValue(node, kind.f(...this.childValues(kind.children)));
        return;
      case "mapAsync":
        throw new Error(`node ${node.id} is async; use stabilizeAsync instead of stabilize`);
      case "arrayFold":
        this.maybeChangeValue(node, arrayFoldCompute(kind.fold));
        return;
      case "unorderedArrayFold":
        this.maybeChangeValue(node, uafCompute(kind.fold));
        return;
      case "bindLhsChange": {
        const bind = kind.bind;
        const oldRhs = bind.rhs;
        const oldAllNodesCreatedOnRhs = bind.allNodesCreatedOnRhs;
        // Cleared so that it will hold just the nodes created by this call to [f].
        bind.allNodesCreatedOnRhs = null;
        const rhs = this.runWithScope(bind, () => bind.f(bind.lhs.valueExn()));
        this.checkSameState([rhs]);
        bind.rhs = rhs;
        // Anticipates [maybeChangeValue] below, so that the main node is stale already
        // when [changeChild] looks at it.
        node.changedAt = this.stabilizationNum;
        this.changeChild(bind.main, oldRhs, rhs, BIND_RHS_CHILD_INDEX);
        if (oldRhs !== null) {
          // Done after [changeChild]: the old nodes have typically just become
          // unnecessary, so we avoid queueing them only to remove them again.
          if (this.bindLhsChangeShouldInvalidateRhs) {
            this.invalidateNodesCreatedOnRhs(oldAllNodesCreatedOnRhs);
          } else {
            this.rescopeNodesCreatedOnRhs(oldAllNodesCreatedOnRhs, bind.main.createdIn);
          }
          this.propagateInvalidity();
        }
        this.maybeChangeValue(node, undefined);
        return;
      }
      case "bindMain":
        this.copyChild(node, kind.bind.rhs!);
        return;
      case "ifTestChange": {
        const ifThenElse = kind.ifThenElse;
        const oldBranch = ifThenElse.currentBranch;
        const desiredBranch = ifThenElse.test.valueExn() ? ifThenElse.then : ifThenElse.else;
        ifThenElse.currentBranch = desiredBranch;
        node.changedAt = this.stabilizationNum;
        this.changeChild(ifThenElse.main, oldBranch, desiredBranch, IF_BRANCH_CHILD_INDEX);
        this.maybeChangeValue(node, undefined);
        return;
      }
      case "ifThenElse":
        this.copyChild(node, kind.ifThenElse.currentBranch!);
        return;
      case "joinLhsChange": {
        const join = kind.join;
        const oldRhs = join.rhs;
        const rhs = join.lhs.valueExn();
        this.checkSameState([rhs]);
        join.rhs = rhs;
        node.changedAt = this.stabilizationNum;
        this.changeChild(join.main, oldRhs, rhs, JOIN_RHS_CHILD_INDEX);
        this.maybeChangeValue(node, undefined);
        return;
      }
      case "joinMain":
        this.copyChild(node, kind.join.rhs!);
        return;
      case "freeze": {
        const value = kind.freeze.child.valueExn();
        if (kind.freeze.onlyFreezeWhen(value)) {
          this.removeChildren(node);
          node.setKind({ type: "const", value });
          if (node.isNecessary()) this.setHeight(node, 0);
          else this.becameUnnecessary(node);
        }
        this.maybeChangeValue(node, value);
        return;
      }
      case "at":
        // [advanceClock] turns the node into a constant once the time is reached.
        this.maybeChangeValue(node, "before");
        return;
      case "atIntervals":
        this.maybeChangeValue(node, undefined);
        return;
      case "snapshot":
        // [advanceClock] turns the node into a freeze once the time is reached.
        this.maybeChangeValue(node, kind.snapshot.before);
        return;
      case "stepFunction": {
        const sf = kind.stepFunction;
        const child = sf.child;
        if (child !== null && child.changedAt > sf.extractedStepFunctionFromChildAt) {
          sf.extractedStepFunctionFromChildAt = child.changedAt;
          this.removeAlarm(sf.clock, sf.alarm);
          const stepFunction = child.valueExn();
          sf.value = { value: stepFunction.init };
          stepFunctionSetSteps(sf, stepFunction.steps);
          // A constant child is dropped, to avoid holding on to the whole step function.
          if (child.isConst()) {
            this.removeChildren(node);
            sf.child = null;
            this.setHeight(node, scopeHeight(node.createdIn) + 1);
          }
        }
        stepFunctionAdvance(sf, sf.clock.now.value);
        const value = sf.value!.value;
        if (sf.nextStep === null) {
          if (sf.child === null) node.setKind({ type: "const", value });
        } else {
          sf.alarm = this.addAlarm(sf.clock, sf.nextStep[0], sf.alarmAction);
        }
        this.maybeChangeValue(node, value);
        return;
      }
      case "expert":
        if (!expertBeforeMainComputation(kind.expert)) {
          this.invalidateNode(node);
          this.propagateInvalidity();
        } else {
          this.maybeChangeValue(node, kind.expert.f());
        }
        return;
    }
  }

  private copyChild<T>(parent: Node<T>, child: Node<T>): void {
    if (child.isValid()) {
      this.maybeChangeValue(parent, child.valueExn());
    } else {
      this.invalidateNode(parent);
      this.propagateInvalidity();
    }
  }

  /**
   * Port of [maybe_change_value]. This is where cutoff happens: if the new value is cut
   * off against the old one, the node keeps its old [changedAt], no parent becomes stale,
   * and propagation stops here.
   */
  private maybeChangeValue<T>(node: Node<T>, newValue: T): void {
    const hadOldValue = node.hasValue;
    const oldValue = node.value;
    if (hadOldValue && node.cutoff(oldValue as T, newValue)) return;
    node.hasValue = true;
    node.value = newValue;
    node.changedAt = this.stabilizationNum;
    this.numNodesChangedCount++;
    if (node.numOnUpdateHandlers > 0) {
      node.hasOldValue = hadOldValue;
      node.oldValue = oldValue;
      this.handleAfterStabilization(node);
    }
    for (let parentIndex = 0; parentIndex < node.parents.length; parentIndex++) {
      const parent = node.parents[parentIndex];
      const parentKind = parent.kind;
      if (parentKind.type === "expert") {
        expertRunEdgeCallback(parentKind.expert, node.myChildIndexInParentAtIndex[parentIndex]);
      } else if (parentKind.type === "unorderedArrayFold") {
        uafChildChanged(parentKind.fold, hadOldValue, oldValue, newValue);
      }
      if (!parent.isInRecomputeHeap()) this.recomputeHeap.add(parent);
    }
  }

  // ---------------------------------------------------------------------------------
  // Observers

  /**
   * Makes [node] necessary from the next stabilization on. With [shouldFinalize] (the
   * default), an observer that has no on-update handlers stops observing once the
   * returned object is garbage collected.
   */
  observe<T>(node: Node<T>, options: { shouldFinalize?: boolean } = {}): Observer<T> {
    this.checkSameState([node]);
    const internal = new InternalObserver(node);
    this.newObservers.push(internal);
    this.numActiveObserversCount++;
    const observer = new Observer(internal);
    if (options.shouldFinalize ?? true) this.observerFinalizer.register(observer, internal);
    return observer;
  }

  private disallowFinalizedObservers(): void {
    while (this.finalizedObservers.length > 0) {
      const internal = this.finalizedObservers.pop()!;
      if (internal.onUpdateHandlers.length === 0) this.disallowFutureUse(internal);
    }
  }

  /** Port of [add_new_observers]. */
  private addNewObservers(): void {
    while (this.newObservers.length > 0) {
      const observer = this.newObservers.pop()!;
      if (observer.state === "unlinked") continue;
      observer.state = "inUse";
      this.allObservers.add(observer);
      const observing = observer.observing;
      const wasNecessary = observing.isNecessary();
      observing.numOnUpdateHandlers += observer.onUpdateHandlers.length;
      observing.observers.add(observer);
      // The observer may have brought on-update handlers with it; give them a chance to
      // run after this stabilization.
      this.handleAfterStabilization(observing);
      if (!wasNecessary) this.becameNecessary(observing);
    }
  }

  /** Port of [unlink_disallowed_observers]. */
  private unlinkDisallowedObservers(): void {
    while (this.disallowedObservers.length > 0) {
      const observer = this.disallowedObservers.pop()!;
      observer.state = "unlinked";
      this.allObservers.delete(observer);
      const observing = observer.observing;
      observing.observers.delete(observer);
      observing.numOnUpdateHandlers -= observer.onUpdateHandlers.length;
      observer.onUpdateHandlers = [];
      this.checkIfUnnecessary(observing);
    }
  }

  /** @internal Port of [disallow_future_use]. */
  disallowFutureUse(observer: InternalObserver<any>): void {
    switch (observer.state) {
      case "disallowed":
      case "unlinked":
        return;
      case "created":
        this.numActiveObserversCount--;
        observer.state = "unlinked";
        observer.onUpdateHandlers = [];
        return;
      case "inUse":
        this.numActiveObserversCount--;
        observer.state = "disallowed";
        this.disallowedObservers.push(observer);
        return;
    }
  }

  /** @internal Port of [observer_value_exn]. */
  observerValueExn<T>(observer: InternalObserver<T>): T {
    switch (this.status.type) {
      case "stabilizePreviouslyRaised":
        throw new Error("Observer.value called after stabilize previously raised", {
          cause: this.status.error,
        });
      case "stabilizing":
        throw new Error("Observer.value called during stabilization");
      case "notStabilizing":
      case "runningOnUpdateHandlers":
        break;
    }
    switch (observer.state) {
      case "created":
        throw new Error("Observer.value called without stabilizing");
      case "disallowed":
      case "unlinked":
        throw new Error("Observer.value called after disallowFutureUse");
      case "inUse":
        return observer.observing.valueExn();
    }
  }

  /** @internal Port of [observer_on_update_exn]. */
  observerOnUpdateExn<T>(observer: InternalObserver<T>, f: (update: ObserverUpdate<T>) => void): void {
    if (observer.state === "disallowed" || observer.state === "unlinked") {
      throw new Error("onUpdate disallowed");
    }
    const handler = (update: NodeUpdate<T>) => {
      switch (update.type) {
        case "necessary":
          return f({ type: "initialized", value: update.value });
        case "changed":
        case "invalidated":
          return f(update);
        case "unnecessary":
          throw new Error("Incremental bug -- Observer.onUpdate got unexpected update Unnecessary");
      }
    };
    observer.onUpdateHandlers.unshift(new OnUpdateHandler(handler, this.stabilizationNum));
    // For a [created] observer the count is bumped when it is linked in.
    if (observer.state === "inUse") observer.observing.numOnUpdateHandlers++;
    this.handleAfterStabilization(observer.observing);
  }

  /** @internal Port of [node_on_update]. */
  nodeOnUpdate<T>(node: Node<T>, f: (update: NodeUpdate<T>) => void): void {
    node.onUpdateHandlers.unshift(new OnUpdateHandler(f, this.stabilizationNum));
    node.numOnUpdateHandlers++;
    this.handleAfterStabilization(node);
  }

  // ---------------------------------------------------------------------------------
  // Vars

  private setVarWhileNotStabilizing<T>(v: VarInternal<T>, value: T): void {
    this.numVarSetsCount++;
    v.value = value;
    if (v.setAt < this.stabilizationNum) {
      v.setAt = this.stabilizationNum;
      const watch = v.watch;
      if (watch.isNecessary() && !watch.isInRecomputeHeap()) this.recomputeHeap.add(watch);
    }
  }

  /** @internal Port of [set_var]. */
  setVar<T>(v: VarInternal<T>, value: T): void {
    switch (this.status.type) {
      case "runningOnUpdateHandlers":
      case "notStabilizing":
        this.setVarWhileNotStabilizing(v, value);
        return;
      case "stabilizePreviouslyRaised":
        throw new Error("cannot set var -- stabilization previously raised", {
          cause: this.status.error,
        });
      case "stabilizing":
        if (v.valueSetDuringStabilization === null) this.setDuringStabilization.push(v);
        v.valueSetDuringStabilization = { value };
        return;
    }
  }

  // ---------------------------------------------------------------------------------
  // Stabilization

  private stabilizeStart(): void {
    this.status = { type: "stabilizing" };
    this.disallowFinalizedObservers();
    // New observers are added before disallowed ones are removed, to avoid switching a
    // node from necessary to unnecessary and back.
    this.addNewObservers();
    this.unlinkDisallowedObservers();
  }

  private stabilizeEnd(): void {
    // Incremented before applying deferred sets, so that they count as set during the
    // new cycle, and before running handlers, so that handlers created by handlers wait.
    this.stabilizationNum++;
    while (this.setDuringStabilization.length > 0) {
      const v = this.setDuringStabilization.pop()!;
      const pending = v.valueSetDuringStabilization!;
      v.valueSetDuringStabilization = null;
      this.setVarWhileNotStabilizing(v, pending.value);
    }
    // Two passes. In the first, no user code has run yet, so every necessary node still
    // has exactly the value stabilization gave it. Only then do we run handlers, which
    // may themselves set vars or create and disallow observers.
    const toRun: { node: AnyNode; update: NodeUpdate<any> }[] = [];
    while (this.handleAfterStabilizationStack.length > 0) {
      const node = this.handleAfterStabilizationStack.pop()!;
      node.isInHandleAfterStabilization = false;
      const hadOldValue = node.hasOldValue;
      const oldValue = node.oldValue;
      node.hasOldValue = false;
      node.oldValue = undefined;
      let update: NodeUpdate<any>;
      if (!node.isValid()) update = { type: "invalidated" };
      else if (!node.isNecessary()) update = { type: "unnecessary" };
      else if (!hadOldValue) update = { type: "necessary", value: node.valueExn() };
      else update = { type: "changed", oldValue, newValue: node.valueExn() };
      toRun.push({ node, update });
    }
    this.status = { type: "runningOnUpdateHandlers" };
    const now = this.stabilizationNum;
    while (toRun.length > 0) {
      const { node, update } = toRun.pop()!;
      node.runOnUpdateHandlers(update, now);
    }
    this.status = { type: "notStabilizing" };
  }

  private raiseDuringStabilization(error: unknown): never {
    this.status = { type: "stabilizePreviouslyRaised", error };
    throw error;
  }

  /**
   * Recomputes everything that is both necessary and stale, lowest height first. After
   * it returns, every observer's value is consistent with the current values of the vars.
   *
   * As in OCaml, if a node's function throws, the exception propagates and the [State] is
   * unusable from then on.
   */
  stabilize(): void {
    this.ensureNotStabilizing("stabilize", false);
    try {
      this.stabilizeStart();
      const heap = this.recomputeHeap;
      while (heap.length > 0) this.recompute(heap.removeMin());
      this.stabilizeEnd();
    } catch (error) {
      this.raiseDuringStabilization(error);
    }
  }

  /**
   * Performs one step of a stabilization: the first call starts it, each later call
   * recomputes one node, and the call that finds nothing left finishes it and returns
   * ["done"]. Lets a long stabilization be interleaved with other work.
   */
  doOneStepOfStabilize(): StepResult {
    try {
      switch (this.status.type) {
        case "notStabilizing":
          this.stabilizeStart();
          return "keepGoing";
        case "stabilizing":
          if (this.recomputeHeap.length > 0) {
            this.recompute(this.recomputeHeap.removeMin());
            return "keepGoing";
          }
          this.stabilizeEnd();
          return "done";
        case "runningOnUpdateHandlers":
        case "stabilizePreviouslyRaised":
          this.ensureNotStabilizing("step", false);
          throw new Error("unreachable");
      }
    } catch (error) {
      if (this.status.type === "stabilizePreviouslyRaised") throw error;
      this.raiseDuringStabilization(error);
    }
  }

  /**
   * Like [stabilize], but supports [mapAsync] nodes. Nodes are taken from the recompute
   * heap one height at a time. Nodes at the same height cannot depend on each other, so
   * the async ones among them are started together and awaited together before moving
   * on.
   *
   * While this is awaiting, other code may run. That is safe for the same reason it is
   * safe for user code inside a node function in OCaml: [Var.set], [observe] and
   * [disallowFutureUse] are all deferred while the state is stabilizing.
   */
  async stabilizeAsync(): Promise<void> {
    this.ensureNotStabilizing("stabilize", false);
    try {
      this.stabilizeStart();
      const heap = this.recomputeHeap;
      while (heap.length > 0) {
        const height = heap.minHeight();
        const pending: Promise<{ node: AnyNode; value: unknown }>[] = [];
        // A synchronous node in this batch may restructure the graph and queue nodes
        // below [height]; the batch then ends early and the outer loop picks them up.
        while (heap.length > 0 && heap.minHeight() === height) {
          const node = heap.removeMin();
          const kind = node.kind;
          if (kind.type === "mapAsync") {
            this.numNodesRecomputedCount++;
            node.recomputedAt = this.stabilizationNum;
            pending.push(
              // [async] so that a synchronous throw from [f] becomes a rejection.
              (async () => ({ node, value: await kind.f(...this.childValues(kind.children)) }))(),
            );
          } else {
            this.recompute(node);
          }
        }
        if (pending.length > 0) {
          const results = await Promise.allSettled(pending);
          for (const result of results) {
            if (result.status === "rejected") throw result.reason;
          }
          for (const result of results) {
            if (result.status === "fulfilled" && result.value.node.isValid()) {
              this.maybeChangeValue(result.value.node, result.value.value);
            }
          }
        }
      }
      this.stabilizeEnd();
    } catch (error) {
      this.raiseDuringStabilization(error);
    }
  }

  // ---------------------------------------------------------------------------------
  // Time

  /** Creates a clock whose current time is [start]. */
  createClock(start: number): Clock {
    const now = this.var(start).internal;
    return new Clock(this, { state: this, now, alarms: [] });
  }

  private addAlarm(clock: ClockInternal, at: number, action: AlarmAction): Alarm {
    const alarm: Alarm = { at, action, heapIndex: clock.alarms.length };
    clock.alarms.push(alarm);
    this.alarmSiftUp(clock.alarms, alarm.heapIndex);
    return alarm;
  }

  private removeAlarm(clock: ClockInternal, alarm: Alarm | null): void {
    if (alarm === null || alarm.heapIndex < 0) return;
    const alarms = clock.alarms;
    const index = alarm.heapIndex;
    const last = alarms.pop()!;
    alarm.heapIndex = -1;
    if (last !== alarm) {
      alarms[index] = last;
      last.heapIndex = index;
      this.alarmSiftUp(alarms, index);
      this.alarmSiftDown(alarms, last.heapIndex);
    }
  }

  private alarmSiftUp(alarms: Alarm[], start: number): void {
    let i = start;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (alarms[parent].at <= alarms[i].at) break;
      this.alarmSwap(alarms, i, parent);
      i = parent;
    }
  }

  private alarmSiftDown(alarms: Alarm[], start: number): void {
    let i = start;
    for (;;) {
      const left = 2 * i + 1;
      const right = left + 1;
      let smallest = i;
      if (left < alarms.length && alarms[left].at < alarms[smallest].at) smallest = left;
      if (right < alarms.length && alarms[right].at < alarms[smallest].at) smallest = right;
      if (smallest === i) return;
      this.alarmSwap(alarms, i, smallest);
      i = smallest;
    }
  }

  private alarmSwap(alarms: Alarm[], i: number, j: number): void {
    const a = alarms[i];
    const b = alarms[j];
    alarms[i] = b;
    alarms[j] = a;
    b.heapIndex = i;
    a.heapIndex = j;
  }

  /** @internal Port of [at]. */
  at(clock: ClockInternal, time: number): Node<BeforeOrAfter> {
    if (time <= clock.now.value) return this.const<BeforeOrAfter>("after");
    const main = this.createNode<BeforeOrAfter>({ type: "uninitialized" });
    const at: At = { at: time, main, alarm: null, clock };
    main.setKind({ type: "at", at });
    at.alarm = this.addAlarm(clock, time, { type: "at", at });
    return main;
  }

  /** The first multiple of [interval] after [base] that is strictly after now. */
  private nextIntervalAlarmStrict(clock: ClockInternal, base: number, interval: number): number {
    const after = clock.now.value;
    let at = base + (Math.floor((after - base) / interval) + 1) * interval;
    // Guards against floating-point rounding landing on or before [after].
    while (at <= after) at += interval;
    return at;
  }

  /** @internal Port of [at_intervals]. */
  atIntervals(clock: ClockInternal, interval: number): Node<void> {
    if (!(interval > 0)) throw new Error(`atIntervals got too small interval: ${interval}`);
    const main = this.createNode<void>({ type: "uninitialized" });
    const base = clock.now.value;
    const atIntervals: AtIntervals = { main, base, interval, alarm: null, clock };
    main.setKind({ type: "atIntervals", atIntervals });
    // The value is always [undefined], so it must never cut off in order to change.
    main.cutoff = cutoffNever;
    atIntervals.alarm = this.addAlarm(
      clock,
      this.nextIntervalAlarmStrict(clock, base, interval),
      { type: "atIntervals", atIntervals },
    );
    return main;
  }

  /** @internal Port of [snapshot]. */
  snapshot<T>(clock: ClockInternal, valueAt: Node<T>, at: number, before: T): Node<T> {
    this.checkSameState([valueAt]);
    if (at < clock.now.value) throw new Error(`cannot take snapshot in the past: ${at}`);
    if (at === clock.now.value) return this.freeze(valueAt);
    // Created in the top scope, so it cannot be invalidated and its alarm never needs
    // to be removed early.
    const main = this.createNodeIn<T>(null, { type: "uninitialized" });
    const snapshot: Snapshot<T> = { main, at, before, valueAt, clock };
    main.setKind({ type: "snapshot", snapshot });
    this.addAlarm(clock, at, { type: "snapshot", snapshot });
    return main;
  }

  /** @internal Port of [incremental_step_function]. */
  incrementalStepFunction<T>(clock: ClockInternal, child: Node<StepFunction<T>>): Node<T> {
    this.checkSameState([child]);
    const main = this.createNode<T>({ type: "uninitialized" });
    const stepFunction = {
      main,
      value: null,
      child,
      extractedStepFunctionFromChildAt: NONE,
      upcomingSteps: [][Symbol.iterator](),
      nextStep: null,
      alarm: null,
      clock,
    } as unknown as StepFunctionNode<T>;
    stepFunction.alarmAction = { type: "stepFunction", stepFunction };
    main.setKind({ type: "stepFunction", stepFunction });
    return main;
  }

  /** Forces [node] to be stale, and queues it if it is necessary. */
  private makeStale(node: AnyNode): void {
    node.recomputedAt = NONE;
    if (node.needsToBeComputed() && !node.isInRecomputeHeap()) this.recomputeHeap.add(node);
  }

  /** @internal Port of [advance_clock]. */
  advanceClock(clock: ClockInternal, to: number): void {
    this.ensureNotStabilizing("advanceClock", true);
    if (!(to > clock.now.value)) return;
    this.setVarWhileNotStabilizing(clock.now, to);
    const fired: Alarm[] = [];
    while (clock.alarms.length > 0 && clock.alarms[0].at <= to) {
      const alarm = clock.alarms[0];
      this.removeAlarm(clock, alarm);
      fired.push(alarm);
    }
    for (const alarm of fired) {
      const action = alarm.action;
      switch (action.type) {
        case "at": {
          const main = action.at.main;
          if (main.isValid()) {
            main.setKind({ type: "const", value: "after" });
            this.makeStale(main);
          }
          break;
        }
        case "atIntervals": {
          const { main, base, interval } = action.atIntervals;
          if (main.isValid()) {
            action.atIntervals.alarm = this.addAlarm(
              clock,
              this.nextIntervalAlarmStrict(clock, base, interval),
              action,
            );
            this.makeStale(main);
          }
          break;
        }
        case "snapshot": {
          const { main, valueAt } = action.snapshot;
          this.setFreeze(main, valueAt, () => true);
          this.makeStale(main);
          break;
        }
        case "stepFunction": {
          const main = action.stepFunction.main;
          if (main.isValid()) this.makeStale(main);
          break;
        }
      }
    }
  }

  // ---------------------------------------------------------------------------------
  // Expert nodes. See [expert.ts] for the public interface.

  private expertOfNode(node: AnyNode): Expert<any> | null {
    // Operations on an invalid node are ignored rather than raising.
    if (node.kind.type === "expert") return node.kind.expert;
    if (node.kind.type === "invalid") return null;
    throw new Error(`unexpected kind for expert node: ${node.kind.type}`);
  }

  /** @internal */
  expertCreate<T>(
    f: () => T,
    onObservabilityChange: (isNowObservable: boolean) => void = () => {},
  ): Node<T> {
    return this.createNode<T>({ type: "expert", expert: expertCreate(f, onObservabilityChange) });
  }

  /** @internal */
  expertMakeStale(node: AnyNode): void {
    const e = this.expertOfNode(node);
    if (e === null) return;
    if (expertMakeStale(e) && node.isNecessary() && !node.isInRecomputeHeap()) {
      this.recomputeHeap.add(node);
    }
  }

  /** @internal */
  expertInvalidate(node: AnyNode): void {
    this.invalidateNode(node);
    this.propagateInvalidity();
  }

  /** @internal */
  expertAddDependency(node: AnyNode, edge: ExpertEdge<any>): void {
    const e = this.expertOfNode(node);
    if (e === null) return;
    this.checkSameState([edge.child]);
    const newChildIndex = expertAddChildEdge(e, edge);
    // [node] need not be necessary even when called from one of its children, since
    // that child may be running on behalf of some other parent.
    if (node.isNecessary()) {
      this.addParent(edge.child, node, newChildIndex);
      if (!node.isInRecomputeHeap()) this.recomputeHeap.add(node);
    }
  }

  /** @internal */
  expertRemoveDependency(node: AnyNode, edge: ExpertEdge<any>): void {
    const e = this.expertOfNode(node);
    if (e === null) return;
    const edgeIndex = edge.index;
    if (edgeIndex === null || e.children[edgeIndex] !== edge) {
      throw new Error("Expert dependency is not attached to this node");
    }
    // The edge is swapped with the last one and then removed from the end.
    const lastEdgeIndex = e.children.length - 1;
    const lastEdge = e.children[lastEdgeIndex];
    if (edgeIndex !== lastEdgeIndex) {
      if (node.isNecessary()) {
        Node.swapChildrenExceptInKind(node, edge.child, edgeIndex, lastEdge.child, lastEdgeIndex);
      }
      expertSwapChildren(e, edgeIndex, lastEdgeIndex);
    }
    expertRemoveLastChildEdge(e);
    if (node.isNecessary()) {
      this.removeChild(edge.child, node, lastEdgeIndex);
      if (!node.isInRecomputeHeap()) this.recomputeHeap.add(node);
      if (!edge.child.isValid()) e.numInvalidChildren--;
    }
  }

  // ---------------------------------------------------------------------------------
  // Introspection

  /** The nodes that currently have an observer in use. */
  directlyObserved(): AnyNode[] {
    const nodes = new Set<AnyNode>();
    for (const observer of this.allObservers) nodes.add(observer.observing);
    return [...nodes];
  }

  /** Calls [f] once on every node reachable from an observer, parents before children. */
  iterObserverDescendants(f: (node: AnyNode) => void): void {
    const seen = new Set<AnyNode>();
    const stack = this.directlyObserved();
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (seen.has(node)) continue;
      seen.add(node);
      f(node);
      for (const child of node.children()) stack.push(child);
    }
  }

  stats(): Stats {
    const countByNumParents = new Map<number, number>();
    let total = 0;
    this.iterObserverDescendants((node) => {
      total++;
      countByNumParents.set(node.parents.length, (countByNumParents.get(node.parents.length) ?? 0) + 1);
    });
    const entries = [...countByNumParents.entries()].sort((a, b) => a[0] - b[0]);
    return {
      maxNumParents: entries.length === 0 ? -1 : entries[entries.length - 1][0],
      percentageOfNodesByNumParents: entries.map(([n, count]) => [n, (100 * count) / total]),
    };
  }

  /**
   * Checks the structural invariants of the recompute heap and of every node reachable
   * from an observer. Throws on the first violation. Only meaningful between
   * stabilizations.
   */
  invariant(): void {
    const check = (condition: boolean, message: string) => {
      if (!condition) throw new Error(`invariant violated: ${message}`);
    };
    check(this.propagateInvalidityStack.length === 0, "propagateInvalidity stack not empty");
    check(this.adjustHeightsHeap.length === 0, "adjust-heights heap not empty");
    let heapCount = 0;
    this.recomputeHeap.forEach((node, bucketHeight) => {
      heapCount++;
      check(node.heightInRecomputeHeap === bucketHeight, `node ${node.id} in wrong bucket`);
      check(node.height === bucketHeight, `node ${node.id} height differs from its bucket`);
      check(node.needsToBeComputed(), `node ${node.id} in heap but need not be computed`);
    });
    check(heapCount === this.recomputeHeap.length, "recompute heap length is wrong");

    for (const observer of this.allObservers) {
      check(observer.observing.observers.has(observer), "observer not linked to its node");
    }
    this.iterObserverDescendants((node) => {
      check(node.kind.type !== "uninitialized", `node ${node.id} is uninitialized`);
      check(
        node.needsToBeComputed() === node.isInRecomputeHeap(),
        `node ${node.id} (${node.kind.type}): needsToBeComputed disagrees with heap membership`,
      );
      check(node.heightInAdjustHeightsHeap === -1, `node ${node.id} left in adjust-heights heap`);
      if (!node.isNecessary()) {
        check(node.height === -1, `unnecessary node ${node.id} has a height`);
        check(node.parents.length === 0, `unnecessary node ${node.id} has parents`);
        return;
      }
      check(node.height >= 0, `necessary node ${node.id} has no height`);
      check(node.height <= this.maxHeightSeen, `node ${node.id} above maxHeightSeen`);
      if (node.isValid()) {
        check(
          node.height > scopeHeight(node.createdIn),
          `node ${node.id} is not above the bind it was created in`,
        );
        check(!node.shouldBeInvalidated(), `node ${node.id} should have been invalidated`);
        if (!node.isStale()) check(node.hasValue, `up-to-date node ${node.id} has no value`);
      } else {
        check(!node.hasValue, `invalid node ${node.id} has a value`);
      }
      node.children().forEach((child, childIndex) => {
        check(child.height < node.height, `child ${child.id} not below parent ${node.id}`);
        const parentIndex = node.myParentIndexInChildAtIndex[childIndex];
        check(child.parents[parentIndex] === node, `child ${child.id} missing parent ${node.id}`);
        check(
          child.myChildIndexInParentAtIndex[parentIndex] === childIndex,
          `child ${child.id} has wrong child index for parent ${node.id}`,
        );
      });
      node.parents.forEach((parent, parentIndex) => {
        check(parent.isNecessary(), `node ${node.id} has unnecessary parent ${parent.id}`);
        const childIndex = node.myChildIndexInParentAtIndex[parentIndex];
        check(
          parent.children()[childIndex] === node,
          `node ${node.id} is not child ${childIndex} of its parent ${parent.id}`,
        );
      });
      if (node.kind.type === "expert") {
        const e = node.kind.expert;
        const invalid = e.children.filter((edge) => !edge.child.isValid()).length;
        check(e.numInvalidChildren === invalid, `expert node ${node.id} miscounts invalid children`);
        e.children.forEach((edge, i) => check(edge.index === i, "expert edge has wrong index"));
      }
    });
  }
}
