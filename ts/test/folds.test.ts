import { describe, expect, test } from "bun:test";
import { Expert, State, type Node } from "../src/index.ts";

function counted<A extends unknown[], R>(f: (...args: A) => R) {
  const wrapped = (...args: A): R => {
    wrapped.calls++;
    return f(...args);
  };
  wrapped.calls = 0;
  return wrapped;
}

describe("arrayFold", () => {
  test("folds in order and refolds on any change", () => {
    const incr = new State();
    const vars = ["a", "b", "c"].map((s) => incr.var(s));
    const f = counted((acc: string, s: string) => acc + s);
    const o = incr
      .arrayFold(
        vars.map((v) => v.watch()),
        "",
        f,
      )
      .observe();
    incr.stabilize();
    expect(o.value).toBe("abc");
    expect(f.calls).toBe(3);
    vars[1].set("B");
    incr.stabilize();
    expect(o.value).toBe("aBc");
    expect(f.calls).toBe(6);
  });

  test("no children is a constant", () => {
    const incr = new State();
    const node = incr.arrayFold<number, number>([], 7, (a, b) => a + b);
    expect(node.isConst()).toBe(true);
    expect(incr.all([]).isConst()).toBe(true);
  });
});

describe("unorderedArrayFold", () => {
  test("one changed child costs one update, not a refold", () => {
    const incr = new State();
    const vars = Array.from({ length: 50 }, (_, i) => incr.var(i));
    const add = counted((acc: number, x: number) => acc + x);
    const sub = counted((acc: number, x: number) => acc - x);
    const o = incr
      .unorderedArrayFold(
        vars.map((v) => v.watch()),
        { init: 0, f: add, update: { type: "fInverse", fInverse: sub } },
      )
      .observe();
    incr.stabilize();
    expect(o.value).toBe(1225);
    expect(add.calls).toBe(50);

    vars[3].set(103);
    incr.stabilize();
    expect(o.value).toBe(1325);
    expect(add.calls).toBe(51);
    expect(sub.calls).toBe(1);

    vars[3].set(3);
    vars[4].set(104);
    incr.stabilize();
    expect(o.value).toBe(1325);
    expect(add.calls).toBe(53);
    expect(sub.calls).toBe(3);
    incr.invariant();
  });

  test("explicit update function", () => {
    const incr = new State();
    const vars = [1, 2, 3].map((v) => incr.var(v));
    const update = counted((acc: number, oldValue: number, newValue: number) => acc - oldValue + newValue);
    const o = incr
      .unorderedArrayFold(
        vars.map((v) => v.watch()),
        { init: 0, f: (a, b) => a + b, update: { type: "update", update } },
      )
      .observe();
    incr.stabilize();
    vars[0].set(10);
    incr.stabilize();
    expect(o.value).toBe(15);
    expect(update.calls).toBe(1);
  });

  test("fullComputeEveryNChanges forces periodic refolds", () => {
    const incr = new State();
    const vars = [1, 2, 3, 4].map((v) => incr.var(v));
    const add = counted((acc: number, x: number) => acc + x);
    const o = incr
      .unorderedArrayFold(
        vars.map((v) => v.watch()),
        {
          init: 0,
          f: add,
          update: { type: "fInverse", fInverse: (a, b) => a - b },
          fullComputeEveryNChanges: 2,
        },
      )
      .observe();
    incr.stabilize();
    expect(add.calls).toBe(4);
    vars[0].set(10); // 1st change: incremental
    incr.stabilize();
    expect(add.calls).toBe(5);
    vars[1].set(20); // 2nd change: full refold
    incr.stabilize();
    expect(add.calls).toBe(9);
    expect(o.value).toBe(37);
    expect(() =>
      incr.unorderedArrayFold([vars[0].watch()], {
        init: 0,
        f: add,
        update: { type: "fInverse", fInverse: (a, b) => a - b },
        fullComputeEveryNChanges: 0,
      }),
    ).toThrow(/non-positive/);
  });

  test("refolds from scratch after being unnecessary", () => {
    const incr = new State();
    const vars = [1, 2, 3].map((v) => incr.var(v));
    const node = incr.sumInt(vars.map((v) => v.watch()));
    const o = node.observe();
    incr.stabilize();
    o.disallowFutureUse();
    incr.stabilize();
    vars[0].set(100); // missed while unnecessary
    vars[1].set(200);
    const o2 = node.observe();
    incr.stabilize();
    expect(o2.value).toBe(303);
    vars[2].set(300);
    incr.stabilize();
    expect(o2.value).toBe(600);
    incr.invariant();
  });

  test("sumInt, sumFloat, sum", () => {
    const incr = new State();
    const vars = [0.1, 0.2, 0.3].map((v) => incr.var(v));
    const nodes = vars.map((v) => v.watch());
    const oFloat = incr.sumFloat(nodes).observe();
    const oBig = incr
      .sum(
        nodes.map((n) => n.map((v) => BigInt(Math.round(v * 10)))),
        { zero: 0n, add: (a, b) => a + b, sub: (a, b) => a - b },
      )
      .observe();
    incr.stabilize();
    expect(oFloat.value).toBeCloseTo(0.6, 12);
    expect(oBig.value).toBe(6n);
    for (let i = 0; i < 20; i++) {
      vars[i % 3].set(i / 7);
      incr.stabilize();
      const expected = vars.reduce((acc, v) => acc + v.value, 0);
      expect(oFloat.value).toBeCloseTo(expected, 12);
    }
    expect(incr.sumInt([]).isConst()).toBe(true);
  });

  test("optSum is null while any input is null", () => {
    const incr = new State();
    const vars = [incr.var<number | null>(1), incr.var<number | null>(null), incr.var<number | null>(3)];
    const o = incr
      .optSum(
        vars.map((v) => v.watch()),
        { zero: 0, add: (a, b) => a + b, sub: (a, b) => a - b },
      )
      .observe();
    incr.stabilize();
    expect(o.value).toBe(null);
    vars[1].set(2);
    incr.stabilize();
    expect(o.value).toBe(6);
    vars[0].set(null);
    incr.stabilize();
    expect(o.value).toBe(null);
    vars[0].set(10);
    incr.stabilize();
    expect(o.value).toBe(15);
  });

  test("exists, forAll, atLeastKOf", () => {
    const incr = new State();
    const vars = [false, false, false].map((v) => incr.var(v));
    const nodes = vars.map((v) => v.watch());
    const oExists = incr.exists(nodes).observe();
    const oAll = incr.forAll(nodes).observe();
    const oTwo = incr.atLeastKOf(nodes, 2).observe();
    incr.stabilize();
    expect([oExists.value, oTwo.value, oAll.value]).toEqual([false, false, false]);
    vars[0].set(true);
    incr.stabilize();
    expect([oExists.value, oTwo.value, oAll.value]).toEqual([true, false, false]);
    vars[2].set(true);
    incr.stabilize();
    expect([oExists.value, oTwo.value, oAll.value]).toEqual([true, true, false]);
    vars[1].set(true);
    incr.stabilize();
    expect([oExists.value, oTwo.value, oAll.value]).toEqual([true, true, true]);
    vars[0].set(false);
    incr.stabilize();
    expect([oExists.value, oTwo.value, oAll.value]).toEqual([true, true, false]);
  });
});

describe("reduceBalanced", () => {
  test("no children", () => {
    const incr = new State();
    expect(incr.reduceBalanced<number, number>([], (x) => x, (a, b) => a + b)).toBe(null);
  });

  test("preserves order for a non-commutative reduce, for every length", () => {
    for (let len = 1; len <= 17; len++) {
      const incr = new State();
      const vars = Array.from({ length: len }, (_, i) => incr.var(String.fromCharCode(97 + i)));
      const node = incr.reduceBalanced(
        vars.map((v) => v.watch()),
        (s) => s,
        (a, b) => a + b,
      )!;
      const o = node.observe();
      incr.stabilize();
      expect(o.value).toBe(vars.map((v) => v.value).join(""));
      vars[len - 1].set("Z");
      vars[0].set("A");
      incr.stabilize();
      expect(o.value).toBe(vars.map((v) => v.value).join(""));
      incr.invariant();
    }
  });

  test("one change costs O(log n) reductions", () => {
    const incr = new State();
    const n = 1024;
    const vars = Array.from({ length: n }, (_, i) => incr.var(i));
    const reduce = counted((a: number, b: number) => a + b);
    const o = incr.reduceBalanced(
      vars.map((v) => v.watch()),
      (x) => x,
      reduce,
    )!.observe();
    incr.stabilize();
    expect(o.value).toBe((n * (n - 1)) / 2);
    expect(reduce.calls).toBe(n - 1);
    reduce.calls = 0;
    vars[500].set(0);
    incr.stabilize();
    expect(o.value).toBe((n * (n - 1)) / 2 - 500);
    expect(reduce.calls).toBe(10);
  });

  test("recomputes correctly after being unnecessary", () => {
    const incr = new State();
    const vars = [1, 2, 3, 4, 5].map((v) => incr.var(v));
    const node = incr.reduceBalanced(
      vars.map((v) => v.watch()),
      (x) => x,
      (a, b) => a + b,
    )!;
    const o = node.observe();
    incr.stabilize();
    o.disallowFutureUse();
    incr.stabilize();
    vars[1].set(20);
    vars[4].set(50);
    const o2 = node.observe();
    incr.stabilize();
    expect(o2.value).toBe(78);
    incr.invariant();
  });
});

describe("expert nodes", () => {
  /** A sum whose set of inputs can change, built directly on the expert interface. */
  function dynamicSum(incr: State) {
    let total = 0;
    const contributions = new Map<Node<number>, number>();
    const deps = new Map<Node<number>, Expert.Dependency<number>>();
    const observability: boolean[] = [];
    const node = Expert.createNode(incr, () => total, {
      onObservabilityChange: (isNowObservable) => observability.push(isNowObservable),
    });
    return {
      node,
      observability,
      add(child: Node<number>) {
        const dep = Expert.createDependency(child, (value) => {
          total += value - (contributions.get(child) ?? 0);
          contributions.set(child, value);
        });
        deps.set(child, dep);
        Expert.addDependency(node, dep);
      },
      remove(child: Node<number>) {
        total -= contributions.get(child) ?? 0;
        contributions.delete(child);
        Expert.removeDependency(node, deps.get(child)!);
        deps.delete(child);
      },
    };
  }

  test("dependencies added before and after the node is in use", () => {
    const incr = new State();
    const vars = [1, 2, 3, 4].map((v) => incr.var(v));
    const sum = dynamicSum(incr);
    sum.add(vars[0].watch());
    sum.add(vars[1].watch());
    const o = sum.node.observe();
    incr.stabilize();
    expect(o.value).toBe(3);
    expect(sum.observability).toEqual([true]);
    incr.invariant();

    vars[0].set(10);
    incr.stabilize();
    expect(o.value).toBe(12);

    sum.add(vars[2].watch());
    incr.stabilize();
    expect(o.value).toBe(15);
    incr.invariant();

    sum.remove(vars[0].watch()); // not the last edge: exercises the swap
    incr.stabilize();
    expect(o.value).toBe(5);
    expect(vars[0].watch().isNecessary()).toBe(false);
    incr.invariant();

    sum.add(vars[3].watch());
    sum.remove(vars[2].watch());
    vars[1].set(20);
    incr.stabilize();
    expect(o.value).toBe(24);
    incr.invariant();
  });

  test("a dependency added while unobserved is picked up when observed again", () => {
    const incr = new State();
    const vars = [1, 2, 3].map((v) => incr.var(v));
    // Keep the inputs necessary and up to date throughout, so that only the changed set
    // of children can tell the sum that it is stale.
    const keepAlive = vars.map((v) => v.watch().observe());
    const sum = dynamicSum(incr);
    sum.add(vars[0].watch());
    const o = sum.node.observe();
    incr.stabilize();
    expect(o.value).toBe(1);
    o.disallowFutureUse();
    incr.stabilize();
    expect(sum.observability).toEqual([true, false]);
    sum.add(vars[1].watch());
    incr.stabilize();
    incr.stabilize();
    const o2 = sum.node.observe();
    incr.stabilize();
    expect(o2.value).toBe(3);
    expect(sum.observability).toEqual([true, false, true]);
    expect(keepAlive).toHaveLength(3);
    incr.invariant();
  });

  test("all callbacks fire again after the node was unobservable", () => {
    const incr = new State();
    const x = incr.var(1);
    const seen: number[] = [];
    let latest = 0;
    const node = Expert.createNode(incr, () => latest);
    const dep = Expert.createDependency(x.watch(), (v) => {
      seen.push(v);
      latest = v;
    });
    Expert.addDependency(node, dep);
    const o = node.observe();
    incr.stabilize();
    expect(seen).toEqual([1]);
    expect(Expert.dependencyValue(dep)).toBe(1);
    x.set(2);
    incr.stabilize();
    expect(seen).toEqual([1, 2]);
    o.disallowFutureUse();
    incr.stabilize();
    x.set(3); // missed
    const o2 = node.observe();
    incr.stabilize();
    expect(o2.value).toBe(3);
    expect(seen).toEqual([1, 2, 3]);
    incr.invariant();
  });

  test("makeStale forces a recompute", () => {
    const incr = new State();
    let external = 1;
    const f = counted(() => external);
    const node = Expert.createNode(incr, f);
    const o = node.observe();
    incr.stabilize();
    expect(o.value).toBe(1);
    incr.stabilize();
    expect(f.calls).toBe(1);
    external = 2;
    Expert.makeStale(node);
    Expert.makeStale(node); // already stale: no-op
    incr.stabilize();
    expect(o.value).toBe(2);
    expect(f.calls).toBe(2);
  });

  test("invalidate, and an invalid child invalidates the expert node", () => {
    const incr = new State();
    const node = Expert.createNode(incr, () => 1);
    const downstream = node.map((v) => v + 1);
    const o = downstream.observe();
    incr.stabilize();
    Expert.invalidate(node);
    expect(node.isValid()).toBe(false);
    expect(downstream.isValid()).toBe(false);
    incr.stabilize();
    expect(() => o.value).toThrow(/invalid/);
    // Operations on an invalid expert node are ignored.
    Expert.makeStale(node);
    Expert.addDependency(node, Expert.createDependency(incr.const(1)));

    const n = incr.var(1);
    let inner: Node<number> | undefined;
    const bindObserver = n
      .watch()
      .bind((k) => (inner = incr.const(k)))
      .observe();
    incr.stabilize();
    const first = inner!;
    const parent = Expert.createNode(incr, () => 0);
    const dep = Expert.createDependency(first);
    Expert.addDependency(parent, dep);
    const po = parent.observe();
    incr.stabilize();
    expect(po.value).toBe(0);
    n.set(2); // invalidates [first]
    incr.stabilize();
    expect(bindObserver.value).toBe(2);
    expect(parent.isValid()).toBe(false);
    incr.invariant();
  });

  test("an invalid child can be removed before the expert node runs", () => {
    const incr = new State();
    const n = incr.var(1);
    let inner: Node<number> | undefined;
    const trigger = incr.var(0);
    n.watch()
      .bind((k) => (inner = incr.const(k)))
      .observe();
    incr.stabilize();
    const first = inner!;
    const parent = Expert.createNode(incr, () => 42);
    const dep = Expert.createDependency(first);
    Expert.addDependency(parent, dep);
    // A second dependency whose callback drops the first one when told to. It sits
    // above the bind, so it runs after [first] has been invalidated and counted.
    const lateTrigger = trigger
      .watch()
      .map((t) => t)
      .map((t) => t)
      .map((t) => t);
    Expert.addDependency(
      parent,
      Expert.createDependency(lateTrigger, (t) => {
        if (t === 1 && dep.index !== null) Expert.removeDependency(parent, dep);
      }),
    );
    const o = parent.observe();
    incr.stabilize();
    expect(o.value).toBe(42);
    n.set(2);
    trigger.set(1);
    incr.stabilize();
    expect(first.isValid()).toBe(false);
    expect(dep.index).toBe(null);
    expect(parent.isValid()).toBe(true);
    expect(o.value).toBe(42);
    incr.invariant();
  });
});
