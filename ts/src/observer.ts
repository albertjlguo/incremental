// Port of [src/internal_observer.ml] and [src/observer.ml].
//
// An observer is what makes a node necessary. It takes effect at the start of the next
// stabilization, and [disallowFutureUse] likewise only unlinks it at the start of the
// next stabilization, so that user code running during a stabilization never changes
// which nodes are necessary.
//
// Unlike the OCaml version there is no GC finalizer: an observer stays in effect until
// [disallowFutureUse] is called.

import { OnUpdateHandler, type Node, type NodeUpdate } from "./node.ts";

export type ObserverState = "created" | "inUse" | "disallowed" | "unlinked";

export class Observer<T> {
  state: ObserverState = "created";
  onUpdateHandlers: OnUpdateHandler<T>[] = [];

  constructor(readonly observing: Node<T>) {}

  /** The observed node's value as of the most recent stabilization. */
  get value(): T {
    return this.observing.state.observerValueExn(this);
  }

  onUpdate(f: (update: NodeUpdate<T>) => void): void {
    this.observing.state.observerOnUpdateExn(this, f);
  }

  disallowFutureUse(): void {
    this.observing.state.disallowFutureUse(this);
  }
}
