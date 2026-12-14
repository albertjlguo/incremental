import { describe, expect, test } from "bun:test";
import { State, type Node, type NodeUpdate, type ObserverUpdate } from "../src/index.ts";

function counted<A extends unknown[], R>(f: (...args: A) => R) {
  const wrapped = (...args: A): R => {
    wrapped.calls++;
    return f(...args);
  };
  wrapped.calls = 0;
  return wrapped;
}

describe("bind", () => {
  test("switches between existing nodes; only the selected one is necessary", () => {
    const incr = new State();
    const which = incr.var<"a" | "b">("a");
    const a = incr.var(1);
    const b = incr.var(2);
    const fa = counted((v: number) => v * 10);
    const fb = counted((v: number) => v * 100);
    const na = a.watch().map(fa);
    const nb = b.watch().map(fb);
    const o = which
      .watch()
      .bind((w) => (w === "a" ? na : nb))
      .observe();
    incr.stabilize();
    expect(o.value).toBe(10);
    expect(fb.calls).toBe(0);
    expect(nb.isNecessary()).toBe(false);
    incr.invariant();

    b.set(3); // not selected: no work
    incr.stabilize();
    expect(fb.calls).toBe(0);

    which.set("b");
    incr.stabilize();
    expect(o.value).toBe(300);
    expect(na.isNecessary()).toBe(false);
    expect(nb.isNecessary()).toBe(true);
    // Existing nodes returned by [f] are not owned by the bind, so they stay valid.
    expect(na.isValid()).toBe(true);
    incr.invariant();

    a.set(5); // no longer selected
    incr.stabilize();
    expect(fa.calls).toBe(1);

    which.set("a");
    incr.stabilize();
    expect(o.value).toBe(50);
    expect(fa.calls).toBe(2);
    incr.invariant();
  });

  test("f is not called again when the lhs is cut off", () => {
    const incr = new State();
    const x = incr.var(4);
    const parity = x.watch().map((v) => v % 2);
    const f = counted((p: number) => incr.const(p === 0 ? "even" : "odd"));
    const o = parity.bind(f).observe();
    incr.stabilize();
    x.set(6);
    incr.stabilize();
    expect(f.calls).toBe(1);
    x.set(7);
    incr.stabilize();
    expect(f.calls).toBe(2);
    expect(o.value).toBe("odd");
  });

  test("nodes created on the rhs are invalidated when the lhs changes", () => {
    const incr = new State();
    const n = incr.var(1);
    const x = incr.var(10);
    const created: Node<number>[] = [];
    const o = n
      .watch()
      .bind((k) => {
        const node = x.watch().map((v) => v + k);
        created.push(node);
        return node;
      })
      .observe();
    incr.stabilize();
    expect(o.value).toBe(11);
    expect(created).toHaveLength(1);
    expect(created[0].isValid()).toBe(true);

    x.set(20); // the rhs tracks its own inputs without rerunning f
    incr.stabilize();
    expect(o.value).toBe(21);
    expect(created).toHaveLength(1);

    n.set(2);
    incr.stabilize();
    expect(o.value).toBe(22);
    expect(created).toHaveLength(2);
    expect(created[0].isValid()).toBe(false);
    expect(created[0].isNecessary()).toBe(false);
    expect(created[1].isValid()).toBe(true);
    expect(incr.numNodesInvalidated).toBe(1);
    incr.invariant();
  });

  test("with bindLhsChangeShouldInvalidateRhs false, old rhs nodes stay valid", () => {
    const incr = new State({ bindLhsChangeShouldInvalidateRhs: false });
    const n = incr.var(1);
    const x = incr.var(10);
    const created: Node<number>[] = [];
    const o = n
      .watch()
      .bind((k) => {
        const node = x.watch().map((v) => v + k);
        created.push(node);
        return node;
      })
      .observe();
    incr.stabilize();
    n.set(2);
    incr.stabilize();
    expect(o.value).toBe(12);
    expect(created[0].isValid()).toBe(true);
    expect(created[0].isNecessary()).toBe(false);
    // The orphan can still be used.
    const o2 = created[0].observe();
    incr.stabilize();
    expect(o2.value).toBe(11);
    incr.invariant();
    // It was moved to the bind's own scope (here the top), so it no longer depends on
    // the bind being necessary.
    o.disallowFutureUse();
    o2.disallowFutureUse();
    incr.stabilize();
    const o3 = created[0].observe();
    x.set(30);
    incr.stabilize();
    expect(o3.value).toBe(31);
    incr.invariant();
  });

  test("an observer of an invalidated node sees the invalidation", () => {
    const incr = new State();
    const n = incr.var(1);
    let inner: Node<number> | undefined;
    const main = n.watch().bind((k) => {
      inner = incr.const(k).map((v) => v + 1);
      return inner;
    });
    const o = main.observe();
    incr.stabilize();
    const innerObserver = inner!.observe();
    const innerUpdates: ObserverUpdate<number>[] = [];
    innerObserver.onUpdate((u) => innerUpdates.push(u));
    const nodeUpdates: NodeUpdate<number>[] = [];
    inner!.onUpdate((u) => nodeUpdates.push(u));
    incr.stabilize();
    expect(innerObserver.value).toBe(2);

    n.set(5);
    incr.stabilize();
    expect(o.value).toBe(6);
    expect(() => innerObserver.value).toThrow(/invalid/);
    expect(innerObserver.valueResult().ok).toBe(false);
    expect(innerUpdates).toEqual([{ type: "initialized", value: 2 }, { type: "invalidated" }]);
    expect(nodeUpdates).toEqual([{ type: "necessary", value: 2 }, { type: "invalidated" }]);
    // Nothing further is ever reported for an invalid node.
    n.set(6);
    incr.stabilize();
    expect(innerUpdates).toHaveLength(2);
    incr.invariant();
  });

  test("a necessary node with children is disconnected from them when invalidated", () => {
    const incr = new State();
    const n = incr.var(1);
    const x = incr.var(10);
    const f = counted((v: number) => v + 1);
    const created: Node<number>[] = [];
    const o = n
      .watch()
      .bind((k) => {
        const node = k === 1 ? x.watch().map(f) : incr.const(0);
        created.push(node);
        return node;
      })
      .observe();
    incr.stabilize();
    // Observed from outside as well, so it is still necessary when the bind lets go.
    const outside = created[0].observe();
    incr.stabilize();
    expect(outside.value).toBe(11);

    n.set(2);
    incr.stabilize();
    expect(o.value).toBe(0);
    expect(created[0].isValid()).toBe(false);
    expect(created[0].isNecessary()).toBe(true); // the outside observer remains
    expect(x.watch().isNecessary()).toBe(false);
    expect(x.watch().parents).toHaveLength(0);
    incr.invariant();

    // The invalid node must not be woken by its former child.
    x.set(20);
    incr.stabilize();
    expect(f.calls).toBe(1);
    expect(() => outside.value).toThrow(/invalid/);
    incr.invariant();
  });

  test("invalidity propagates up through nodes with fixed children", () => {
    const incr = new State();
    const n = incr.var(1);
    let inner: Node<number> | undefined;
    const main = n.watch().bind((k) => (inner = incr.const(k)));
    const o = main.observe();
    incr.stabilize();
    const first = inner!;
    const downstream = first.map((v) => v * 2);
    const od = downstream.observe();
    incr.stabilize();
    expect(od.value).toBe(2);
    n.set(2);
    incr.stabilize();
    expect(o.value).toBe(2);
    expect(downstream.isValid()).toBe(false);
    expect(() => od.value).toThrow(/invalid/);
    // A node built on an already-invalid node is invalid as soon as it becomes necessary.
    expect(first.isValid()).toBe(false);
    const late = first.map((v) => v + 1).observe();
    incr.stabilize();
    expect(late.observing.isValid()).toBe(false);
    incr.invariant();
  });

  test("bind, if and join are invalidated when the node they switch on is", () => {
    const incr = new State();
    const n = incr.var(1);
    let inner: Node<number> | undefined;
    const o = n
      .watch()
      .bind((k) => (inner = incr.const(k)))
      .observe();
    incr.stabilize();
    const first = inner!;
    const viaBind = first.bind((v) => incr.withinScope(null, () => incr.const(v)));
    const viaIf = incr.if(
      first.map((v) => v > 0),
      incr.const("yes"),
      incr.const("no"),
    );
    const viaJoin = incr.join(first.map(() => incr.const(7)));
    const observers = [viaBind.observe(), viaIf.observe(), viaJoin.observe()];
    incr.stabilize();
    expect(observers.map((x) => x.value)).toEqual([1, "yes", 7]);

    n.set(2);
    incr.stabilize();
    expect(o.value).toBe(2);
    expect(first.isValid()).toBe(false);
    expect([viaBind.isValid(), viaIf.isValid(), viaJoin.isValid()]).toEqual([false, false, false]);
    incr.invariant();
    incr.stabilize();
    incr.invariant();
  });

  test("a bind main node survives its rhs being invalid, and recovers", () => {
    const incr = new State();
    const outer = incr.var(1);
    const sel = incr.var(true);
    let fromOuter: Node<number> | undefined;
    const o1 = outer
      .watch()
      .bind((k) => (fromOuter = incr.const(k * 10)))
      .observe();
    incr.stabilize();
    const stale = fromOuter!;
    const fallback = incr.const(-1);
    // This bind returns a node owned by another bind.
    const o2 = sel
      .watch()
      .bind((s) => (s ? stale : fallback))
      .observe();
    incr.stabilize();
    expect(o2.value).toBe(10);

    outer.set(2); // invalidates [stale], which the second bind is pointing at
    incr.stabilize();
    expect(o1.value).toBe(20);
    expect(o2.observing.isValid()).toBe(false);
    incr.invariant();
  });

  test("nested binds", () => {
    const incr = new State();
    const a = incr.var(1);
    const b = incr.var(10);
    const c = incr.var(100);
    const inner = counted((x: number, y: number) => c.watch().map((z) => x + y + z));
    const o = a
      .watch()
      .bind((x) => b.watch().bind((y) => inner(x, y)))
      .observe();
    incr.stabilize();
    expect(o.value).toBe(111);
    c.set(200);
    incr.stabilize();
    expect(o.value).toBe(211);
    expect(inner.calls).toBe(1);
    b.set(20);
    incr.stabilize();
    expect(o.value).toBe(221);
    expect(inner.calls).toBe(2);
    a.set(2);
    incr.stabilize();
    expect(o.value).toBe(222);
    expect(inner.calls).toBe(3);
    incr.invariant();
  });

  test("heights: rhs nodes sit above the lhs-change node, main above the rhs", () => {
    const incr = new State();
    const x = incr.var(0);
    let tall: Node<number> = x.watch();
    for (let i = 0; i < 10; i++) tall = tall.map((v) => v + 1);
    const sel = incr.var(false);
    let onRhs: Node<number> | undefined;
    const main = sel.watch().bind((s) => (s ? tall : (onRhs = incr.const(-1))));
    const o = main.map((v) => v * 2).observe();
    incr.stabilize();
    expect(o.value).toBe(-2);
    expect(onRhs!.height).toBeGreaterThan(sel.watch().height + 1);
    expect(main.height).toBeGreaterThan(onRhs!.height);
    const before = main.height;

    // Pointing the bind at a tall existing chain raises main and its parent.
    sel.set(true);
    incr.stabilize();
    expect(o.value).toBe(20);
    expect(tall.height).toBe(10);
    expect(main.height).toBeGreaterThan(tall.height);
    expect(main.height).toBeGreaterThan(before);
    expect(o.observing.height).toBeGreaterThan(main.height);
    incr.invariant();
  });

  test("a bind that closes a cycle is detected", () => {
    const incr = new State();
    const x = incr.var(1);
    let downstream: Node<number> | undefined;
    const main = x.watch().bind((v) => (v === 1 ? incr.const(0) : downstream!));
    downstream = main.map((v) => v + 1);
    const o = downstream.observe();
    incr.stabilize();
    expect(o.value).toBe(1);
    x.set(2);
    expect(() => incr.stabilize()).toThrow(/cyclic/);
  });

  test("bind2, bind3, bindN", () => {
    const incr = new State();
    const a = incr.var(1);
    const b = incr.var(2);
    const c = incr.var(3);
    const o2 = incr.bind2(a.watch(), b.watch(), (x, y) => incr.const(x + y)).observe();
    const o3 = incr.bind3(a.watch(), b.watch(), c.watch(), (x, y, z) => incr.const(x + y + z)).observe();
    const oN = incr
      .bindN([a.watch(), b.watch(), c.watch(), incr.const("!")], (x, y, z, s) => incr.const(`${x + y + z}${s}`))
      .observe();
    incr.stabilize();
    expect([o2.value, o3.value, oN.value]).toEqual([3, 6, "6!"]);
    b.set(20);
    incr.stabilize();
    expect([o2.value, o3.value, oN.value]).toEqual([21, 24, "24!"]);
    incr.invariant();
  });

  test("a bind that becomes unnecessary and necessary again", () => {
    const incr = new State();
    const n = incr.var(1);
    const x = incr.var(10);
    const f = counted((k: number) => x.watch().map((v) => v + k));
    const main = n.watch().bind(f);
    const o = main.observe();
    incr.stabilize();
    o.disallowFutureUse();
    incr.stabilize();
    expect(main.isNecessary()).toBe(false);
    expect(x.watch().isNecessary()).toBe(false);
    incr.invariant();

    x.set(20);
    const o2 = main.observe();
    incr.stabilize();
    expect(o2.value).toBe(21);
    expect(f.calls).toBe(1); // lhs did not change, so the rhs is reused

    o2.disallowFutureUse();
    incr.stabilize();
    n.set(2);
    const o3 = main.observe();
    incr.stabilize();
    expect(o3.value).toBe(22);
    expect(f.calls).toBe(2);
    incr.invariant();
  });

  test("observing a node whose defining bind is unnecessary is an error", () => {
    const incr = new State();
    const n = incr.var(1);
    let inner: Node<number> | undefined;
    const o = n
      .watch()
      .bind((k) => (inner = incr.const(k)))
      .observe();
    incr.stabilize();
    o.disallowFutureUse();
    incr.stabilize();
    inner!.observe();
    expect(() => incr.stabilize()).toThrow(/defining bind is not necessary/);
  });

  test("f returning a node from another State is rejected", () => {
    const incr = new State();
    const other = new State();
    incr
      .const(1)
      .bind(() => other.const(1))
      .observe();
    expect(() => incr.stabilize()).toThrow(/different States/);
  });
});

describe("scopes", () => {
  test("a var created on a rhs lives in the top scope unless asked otherwise", () => {
    const incr = new State();
    const n = incr.var(1);
    const watches: Node<number>[] = [];
    const scoped: Node<number>[] = [];
    const o = n
      .watch()
      .bind((k) => {
        const top = incr.var(k);
        const inScope = incr.var(k, { useCurrentScope: true });
        watches.push(top.watch());
        scoped.push(inScope.watch());
        return incr.map2(top.watch(), inScope.watch(), (a, b) => a + b);
      })
      .observe();
    incr.stabilize();
    expect(o.value).toBe(2);
    n.set(2);
    incr.stabilize();
    expect(o.value).toBe(4);
    expect(watches[0].isValid()).toBe(true);
    expect(scoped[0].isValid()).toBe(false);
  });

  test("currentScope and withinScope", () => {
    const incr = new State();
    expect(incr.currentScope()).toBe(null);
    const n = incr.var(1);
    let escaped: Node<number> | undefined;
    let ownedByBind: Node<number> | undefined;
    const o = n
      .watch()
      .bind((k) => {
        expect(incr.currentScope()).not.toBe(null);
        // Created in the top scope, so it is not invalidated with the rhs.
        escaped = incr.withinScope(null, () => incr.const(k));
        ownedByBind = incr.const(k);
        return ownedByBind;
      })
      .observe();
    incr.stabilize();
    expect(incr.currentScope()).toBe(null);
    const first = { escaped: escaped!, owned: ownedByBind! };
    n.set(2);
    incr.stabilize();
    expect(o.value).toBe(2);
    expect(first.escaped.isValid()).toBe(true);
    expect(first.owned.isValid()).toBe(false);
  });

  test("withinScope rejects an invalid scope", () => {
    const incr = new State();
    const outer = incr.var(1);
    const inner = incr.var(1);
    let innerScope: ReturnType<State["currentScope"]> = null;
    outer
      .watch()
      .bind(() =>
        inner.watch().bind(() => {
          innerScope = incr.currentScope();
          return incr.const(0);
        }),
      )
      .observe();
    incr.stabilize();
    const firstScope = innerScope;
    expect(firstScope).not.toBe(null);
    expect(incr.withinScope(firstScope, () => 1)).toBe(1);
    outer.set(2); // invalidates the first inner bind
    incr.stabilize();
    expect(() => incr.withinScope(firstScope, () => 1)).toThrow(/invalid scope/);
  });

  test("memoizeFun inside a bind creates nodes in the scope of the memoize call", () => {
    const incr = new State();
    const n = incr.var(1);
    const build = counted((k: number) => incr.const(k * 2));
    const memo = incr.memoizeFun(build); // top scope
    const results: Node<number>[] = [];
    const o = n
      .watch()
      .bind((k) => {
        const node = memo(k % 2);
        results.push(node);
        return node;
      })
      .observe();
    incr.stabilize();
    n.set(2);
    incr.stabilize();
    n.set(3);
    incr.stabilize();
    expect(o.value).toBe(2);
    expect(build.calls).toBe(2);
    expect(results[2]).toBe(results[0]);
    // Because they were created in the top scope, they survive the bind's lhs changing.
    expect(results[0].isValid()).toBe(true);
    incr.invariant();
  });

  test("memoizeFunByKey and lazyFromFun", () => {
    const incr = new State();
    const build = counted((p: { id: number; label: string }) => incr.const(p.label));
    const memo = incr.memoizeFunByKey((p: { id: number; label: string }) => p.id, build);
    expect(memo({ id: 1, label: "a" })).toBe(memo({ id: 1, label: "ignored" }));
    expect(build.calls).toBe(1);

    const make = counted(() => incr.const(1));
    const lazy = incr.lazyFromFun(make);
    expect(make.calls).toBe(0);
    expect(lazy()).toBe(lazy());
    expect(make.calls).toBe(1);
  });

  test("weakMemoizeFun returns the same live result", () => {
    const incr = new State();
    const build = counted((k: number) => incr.const(k));
    const memo = incr.weakMemoizeFun(build);
    const a = memo(1);
    expect(memo(1)).toBe(a);
    expect(memo(2)).not.toBe(a);
    expect(build.calls).toBe(2);
  });
});

describe("if", () => {
  test("only the selected branch is necessary and computed", () => {
    const incr = new State();
    const test_ = incr.var(true);
    const a = incr.var(1);
    const b = incr.var(2);
    const fa = counted((v: number) => v);
    const fb = counted((v: number) => v);
    const then = a.watch().map(fa);
    const else_ = b.watch().map(fb);
    const o = incr.if(test_.watch(), then, else_).observe();
    incr.stabilize();
    expect(o.value).toBe(1);
    expect(fb.calls).toBe(0);
    expect(else_.isNecessary()).toBe(false);

    b.set(20);
    incr.stabilize();
    expect(fb.calls).toBe(0);

    test_.set(false);
    incr.stabilize();
    expect(o.value).toBe(20);
    expect(then.isNecessary()).toBe(false);
    expect(then.isValid()).toBe(true);

    a.set(10);
    incr.stabilize();
    expect(fa.calls).toBe(1);
    test_.set(true);
    incr.stabilize();
    expect(o.value).toBe(10);
    incr.invariant();
  });

  test("both branches the same node", () => {
    const incr = new State();
    const t = incr.var(true);
    const x = incr.var(1);
    const o = incr.if(t.watch(), x.watch(), x.watch()).observe();
    incr.stabilize();
    t.set(false);
    x.set(2);
    incr.stabilize();
    expect(o.value).toBe(2);
    incr.invariant();
  });
});

describe("join", () => {
  test("follows the node held by the outer node", () => {
    const incr = new State();
    const a = incr.var(1);
    const b = incr.var(2);
    const which = incr.var<Node<number>>(a.watch());
    const o = incr.join(which.watch()).observe();
    incr.stabilize();
    expect(o.value).toBe(1);
    a.set(10);
    incr.stabilize();
    expect(o.value).toBe(10);
    which.set(b.watch());
    incr.stabilize();
    expect(o.value).toBe(2);
    expect(a.watch().isNecessary()).toBe(false);
    a.set(100);
    b.set(20);
    incr.stabilize();
    expect(o.value).toBe(20);
    incr.invariant();
  });
});
