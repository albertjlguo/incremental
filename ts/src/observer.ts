// Port of [src/internal_observer.ml] and [src/observer.ml].
//
// An observer is what makes a node necessary. It takes effect at the start of the next
// stabilization, and [disallowFutureUse] likewise only unlinks it at the start of the
// next stabilization, so that user code running during a stabilization never changes
// which nodes are necessary.
//
// As in OCaml there are two layers. The graph holds only the [InternalObserver]; user
// code holds the [Observer] wrapper. That lets the wrapper be garbage collected while the
// graph still references the internal half, at which point a finalizer asks for the
// internal observer to be disallowed (unless it has on-update handlers, which are
// presumed to be wanted for their side effects).

import type { Node, ObserverUpdate, OnUpdateHandler } from "./node.ts";

export type ObserverState = "created" | "inUse" | "disallowed" | "unlinked";

export class InternalObserver<T> {
  state: ObserverState = "created";
  onUpdateHandlers: OnUpdateHandler<T>[] = [];

  constructor(readonly observing: Node<T>) {}
}

export class Observer<T> {
  /** @internal */
  constructor(readonly internal: InternalObserver<T>) {}

  get observing(): Node<T> {
    return this.internal.observing;
  }

  /** False once [disallowFutureUse] has been called. */
  get useIsAllowed(): boolean {
    return this.internal.state === "created" || this.internal.state === "inUse";
  }

  /** The observed node's value as of the most recent stabilization. Throws if unavailable. */
  get value(): T {
    return this.internal.observing.state.observerValueExn(this.internal);
  }

  /** Like [value], but returns the error instead of throwing. */
  valueResult(): { ok: true; value: T } | { ok: false; error: unknown } {
    try {
      return { ok: true, value: this.value };
    } catch (error) {
      return { ok: false, error };
    }
  }

  onUpdate(f: (update: ObserverUpdate<T>) => void): void {
    this.internal.observing.state.observerOnUpdateExn(this.internal, f);
  }

  disallowFutureUse(): void {
    this.internal.observing.state.disallowFutureUse(this.internal);
  }
}
