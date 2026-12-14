// Port of the core of [src/state.ml].
//
// A [State] is one independent incremental world (OCaml: one call to [Incremental.Make]).
// It owns the recompute heap and implements every algorithm that touches more than one
// node: making nodes necessary and unnecessary, recomputing, cutoff, and stabilization.
//
// Deliberate differences from the OCaml version:
//   - No [bind], so the graph's shape is fixed once nodes are created. That removes
//     scopes, invalidation and the adjust-heights heap. The [invalidated] update exists
//     in the types but is never produced.
//   - [becameNecessary] and [becameUnnecessary] use explicit stacks instead of recursion,
//     and [maybeChangeValue] always goes through the recompute heap instead of
//     recomputing a parent directly, so that deep graphs cannot overflow the JS stack.
//   - [stabilizeAsync] and [mapAsync] are additions; see [stabilizeAsync].

import { Node, OnUpdateHandler, type Kind, type NodeUpdate, type VarInternal } from "./node.ts";
import { Observer } from "./observer.ts";
import { RecomputeHeap } from "./recompute-heap.ts";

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

export interface Stats {
  numStabilizes: number;
  numActiveObservers: number;
  numNodesCreated: number;
  numNodesRecomputed: number;
  numNodesChanged: number;
  numNodesBecameNecessary: number;
  numNodesBecameUnnecessary: number;
  numVarSets: number;
  recomputeHeapLength: number;
}

/** A leaf of the graph whose value is set from outside. */
export class Var<T> {
  /** @internal */
  constructor(
    private readonly state: State,
    private readonly internal: VarInternal<T>,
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
}

export class State {
  private status: Status = { type: "notStabilizing" };
  /** Starts at zero and is incremented at the end of each stabilization. */
  private stabilizationNum = 0;
  private readonly recomputeHeap = new RecomputeHeap();

  private numActiveObservers = 0;
  /** Observers whose state is [inUse] or [disallowed]. */
  private readonly allObservers = new Set<Observer<any>>();
  /** Created since the start of the most recent stabilization; linked at the next one. */
  private readonly newObservers: Observer<any>[] = [];
  /** Disallowed since the start of the most recent stabilization; unlinked at the next. */
  private readonly disallowedObservers: Observer<any>[] = [];
  /** Vars set during stabilization; the sets are applied when stabilization ends. */
  private readonly setDuringStabilization: VarInternal<any>[] = [];
  /** Nodes whose on-update handlers should be considered at the end of stabilization. */
  private readonly handleAfterStabilizationStack: AnyNode[] = [];

  private numNodesCreated = 0;
  private numNodesRecomputed = 0;
  private numNodesChanged = 0;
  private numNodesBecameNecessary = 0;
  private numNodesBecameUnnecessary = 0;
  private numVarSets = 0;

  // ---------------------------------------------------------------------------------
  // Creating nodes

  private createNode<T>(kind: Kind<T>, children: readonly AnyNode[]): Node<T> {
    for (const child of children) {
      if (child.state !== this) throw new Error("cannot combine nodes from different States");
    }
    this.numNodesCreated++;
    return new Node<T>(this, kind, children);
  }

  var<T>(value: T): Var<T> {
    const internal = {
      value,
      valueSetDuringStabilization: null,
      setAt: this.stabilizationNum,
    } as VarInternal<T>;
    internal.watch = this.createNode<T>({ type: "var", var: internal }, []);
    return new Var(this, internal);
  }

  const<T>(value: T): Node<T> {
    return this.createNode<T>({ type: "const", value }, []);
  }

  map<A, R>(a: Node<A>, f: (a: A) => R): Node<R> {
    return this.createNode<R>({ type: "map", f }, [a]);
  }

  map2<A, B, R>(a: Node<A>, b: Node<B>, f: (a: A, b: B) => R): Node<R> {
    return this.createNode<R>({ type: "map", f }, [a, b]);
  }

  map3<A, B, C, R>(a: Node<A>, b: Node<B>, c: Node<C>, f: (a: A, b: B, c: C) => R): Node<R> {
    return this.createNode<R>({ type: "map", f }, [a, b, c]);
  }

  /** [map] over any number of nodes. Stands in for OCaml's [map4] .. [map15]. */
  mapN<const N extends readonly AnyNode[], R>(nodes: N, f: (...values: Values<N>) => R): Node<R> {
    return this.createNode<R>({ type: "map", f: f as (...values: any[]) => R }, nodes);
  }

  /**
   * Like [mapN], but [f] returns a promise. A graph containing such a node must be
   * stabilized with [stabilizeAsync].
   */
  mapAsync<const N extends readonly AnyNode[], R>(
    nodes: N,
    f: (...values: Values<N>) => Promise<R>,
  ): Node<R> {
    return this.createNode<R>(
      { type: "mapAsync", f: f as (...values: any[]) => Promise<R> },
      nodes,
    );
  }

  both<A, B>(a: Node<A>, b: Node<B>): Node<[A, B]> {
    return this.map2(a, b, (x, y): [A, B] => [x, y]);
  }

  /** A node holding the values of all of [nodes], in order. */
  all<T>(nodes: readonly Node<T>[]): Node<T[]> {
    return this.createNode<T[]>({ type: "map", f: (...values: T[]) => values }, nodes);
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
  // Necessary / unnecessary

  private handleAfterStabilization(node: AnyNode): void {
    if (!node.isInHandleAfterStabilization) {
      node.isInHandleAfterStabilization = true;
      this.handleAfterStabilizationStack.push(node);
    }
  }

  /**
   * Port of [became_necessary] and [add_parent_without_adjusting_heights]. Makes [root]
   * and all its descendants necessary: adds parent pointers from children, sets heights
   * so that every parent is strictly above its children, and puts stale nodes in the
   * recompute heap.
   */
  private becameNecessary(root: AnyNode): void {
    const stack: { node: AnyNode; nextChild: number }[] = [];
    const enter = (node: AnyNode) => {
      this.numNodesBecameNecessary++;
      if (node.numOnUpdateHandlers > 0) this.handleAfterStabilization(node);
      node.height = 0;
      stack.push({ node, nextChild: 0 });
    };
    enter(root);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const node = frame.node;
      if (frame.nextChild < node.children.length) {
        const childIndex = frame.nextChild++;
        const child = node.children[childIndex];
        const wasNecessary = child.isNecessary();
        Node.addParent(child, node, childIndex);
        if (!wasNecessary) {
          // [node]'s height is raised above [child]'s when [child]'s frame is popped.
          enter(child);
        } else if (child.height >= node.height) {
          node.height = child.height + 1;
        }
      } else {
        stack.pop();
        // [node] just became necessary, so it cannot already be in the recompute heap.
        if (node.isStale()) this.recomputeHeap.add(node);
        if (stack.length > 0) {
          const parent = stack[stack.length - 1].node;
          if (node.height >= parent.height) parent.height = node.height + 1;
        }
      }
    }
  }

  /** Port of [became_unnecessary], [remove_children] and [check_if_unnecessary]. */
  private becameUnnecessary(root: AnyNode): void {
    const worklist: AnyNode[] = [root];
    while (worklist.length > 0) {
      const node = worklist.pop()!;
      this.numNodesBecameUnnecessary++;
      if (node.numOnUpdateHandlers > 0) this.handleAfterStabilization(node);
      node.height = -1;
      for (let childIndex = 0; childIndex < node.children.length; childIndex++) {
        const child = node.children[childIndex];
        Node.removeParent(child, node, childIndex);
        if (!child.isNecessary()) worklist.push(child);
      }
      if (node.isInRecomputeHeap()) this.recomputeHeap.remove(node);
    }
  }

  private checkIfUnnecessary(node: AnyNode): void {
    if (!node.isNecessary()) this.becameUnnecessary(node);
  }

  // ---------------------------------------------------------------------------------
  // Recomputing

  private childValues(node: AnyNode): unknown[] {
    const values = new Array(node.children.length);
    for (let i = 0; i < values.length; i++) values[i] = node.children[i].valueExn();
    return values;
  }

  /** Port of [recompute], for the synchronous kinds. */
  private recompute(node: AnyNode): void {
    this.numNodesRecomputed++;
    node.recomputedAt = this.stabilizationNum;
    const kind = node.kind;
    switch (kind.type) {
      case "const":
        this.maybeChangeValue(node, kind.value);
        return;
      case "var":
        this.maybeChangeValue(node, kind.var.value);
        return;
      case "map":
        this.maybeChangeValue(node, kind.f(...this.childValues(node)));
        return;
      case "mapAsync":
        throw new Error(`node ${node.id} is async; use stabilizeAsync instead of stabilize`);
    }
  }

  /**
   * Port of [maybe_change_value]. This is where cutoff happens: if the new value is cut
   * off against the old one, the node keeps its old [changedAt], no parent becomes stale,
   * and propagation stops here.
   */
  private maybeChangeValue<T>(node: Node<T>, newValue: T): void {
    if (node.hasValue && node.cutoff(node.value as T, newValue)) return;
    const hadOldValue = node.hasValue;
    const oldValue = node.value;
    node.hasValue = true;
    node.value = newValue;
    node.changedAt = this.stabilizationNum;
    this.numNodesChanged++;
    if (node.numOnUpdateHandlers > 0) {
      node.hasOldValue = hadOldValue;
      node.oldValue = oldValue;
      this.handleAfterStabilization(node);
    }
    for (const parent of node.parents) {
      if (!parent.isInRecomputeHeap()) this.recomputeHeap.add(parent);
    }
  }

  // ---------------------------------------------------------------------------------
  // Observers

  observe<T>(node: Node<T>): Observer<T> {
    if (node.state !== this) throw new Error("cannot observe a node from a different State");
    const observer = new Observer(node);
    this.newObservers.push(observer);
    this.numActiveObservers++;
    return observer;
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
  disallowFutureUse(observer: Observer<any>): void {
    switch (observer.state) {
      case "disallowed":
      case "unlinked":
        return;
      case "created":
        this.numActiveObservers--;
        observer.state = "unlinked";
        observer.onUpdateHandlers = [];
        return;
      case "inUse":
        this.numActiveObservers--;
        observer.state = "disallowed";
        this.disallowedObservers.push(observer);
        return;
    }
  }

  /** @internal Port of [observer_value_exn]. */
  observerValueExn<T>(observer: Observer<T>): T {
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
  observerOnUpdateExn<T>(observer: Observer<T>, f: (update: NodeUpdate<T>) => void): void {
    if (observer.state === "disallowed" || observer.state === "unlinked") {
      throw new Error("onUpdate disallowed");
    }
    observer.onUpdateHandlers.unshift(new OnUpdateHandler(f, this.stabilizationNum));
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
    this.numVarSets++;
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
      if (!node.isNecessary()) update = { type: "unnecessary" };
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
   * Like [stabilize], but supports [mapAsync] nodes. Nodes are taken from the recompute
   * heap one height at a time. Nodes at the same height cannot depend on each other, so
   * the async ones among them are started together and awaited together before moving
   * up to the next height.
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
        while (heap.length > 0 && heap.minHeight() === height) {
          const node = heap.removeMin();
          const kind = node.kind;
          if (kind.type === "mapAsync") {
            this.numNodesRecomputed++;
            node.recomputedAt = this.stabilizationNum;
            pending.push(
              // [async] so that a synchronous throw from [f] becomes a rejection.
              (async () => ({ node, value: await kind.f(...this.childValues(node)) }))(),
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
            if (result.status === "fulfilled") {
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
  // Introspection

  stats(): Stats {
    return {
      numStabilizes: this.stabilizationNum,
      numActiveObservers: this.numActiveObservers,
      numNodesCreated: this.numNodesCreated,
      numNodesRecomputed: this.numNodesRecomputed,
      numNodesChanged: this.numNodesChanged,
      numNodesBecameNecessary: this.numNodesBecameNecessary,
      numNodesBecameUnnecessary: this.numNodesBecameUnnecessary,
      numVarSets: this.numVarSets,
      recomputeHeapLength: this.recomputeHeap.length,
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
    let heapCount = 0;
    this.recomputeHeap.forEach((node, bucketHeight) => {
      heapCount++;
      check(node.heightInRecomputeHeap === bucketHeight, `node ${node.id} in wrong bucket`);
      check(node.height === bucketHeight, `node ${node.id} height differs from its bucket`);
      check(node.needsToBeComputed(), `node ${node.id} in heap but need not be computed`);
    });
    check(heapCount === this.recomputeHeap.length, "recompute heap length is wrong");

    const seen = new Set<AnyNode>();
    const stack: AnyNode[] = [];
    for (const observer of this.allObservers) {
      check(observer.observing.observers.has(observer), "observer not linked to its node");
      stack.push(observer.observing);
    }
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (seen.has(node)) continue;
      seen.add(node);
      check(node.isNecessary(), `node ${node.id} reachable from an observer but unnecessary`);
      check(node.height >= 0, `necessary node ${node.id} has no height`);
      check(
        node.needsToBeComputed() === node.isInRecomputeHeap(),
        `node ${node.id}: needsToBeComputed disagrees with heap membership`,
      );
      if (!node.isStale()) check(node.hasValue, `up-to-date node ${node.id} has no value`);
      node.children.forEach((child, childIndex) => {
        check(child.height < node.height, `child ${child.id} not below parent ${node.id}`);
        const parentIndex = node.myParentIndexInChildAtIndex[childIndex];
        check(child.parents[parentIndex] === node, `child ${child.id} missing parent ${node.id}`);
        check(
          child.myChildIndexInParentAtIndex[parentIndex] === childIndex,
          `child ${child.id} has wrong child index for parent ${node.id}`,
        );
        stack.push(child);
      });
      for (const parent of node.parents) {
        check(parent.isNecessary(), `node ${node.id} has unnecessary parent ${parent.id}`);
      }
    }
  }
}
