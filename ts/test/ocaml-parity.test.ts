// Tests transcribed from [test/test_incremental.ml], with the outputs the OCaml
// expect-tests record. These pin behaviour to the original rather than to this port's
// own reading of it.

import { describe, expect, test } from "bun:test";
import { State, StepFunction, type Node } from "../src/index.ts";

/** A node that has been invalidated, made the way the OCaml tests make one. */
function invalidNode<T>(incr: State, sample: T): Node<T> {
  const x = incr.var(0);
  let made: Node<T> | undefined;
  const o = x
    .watch()
    .bind(() => {
      const node = incr.const(sample);
      made ??= node;
      return node;
    })
    .observe();
  incr.stabilize();
  x.set(1);
  incr.stabilize();
  o.disallowFutureUse();
  expect(made!.isValid()).toBe(false);
  return made!;
}

describe("step functions (test_incremental.ml)", () => {
  test("incremental step function with step in the past, present, and future", () => {
    const run = (stepAt: number) => {
      const incr = new State();
      const clock = incr.createClock(0);
      const x = incr.var(StepFunction.constant(1));
      const o = clock.incrementalStepFunction(x.watch()).observe();
      incr.stabilize();
      expect(o.value).toBe(1);
      x.set(StepFunction.createExn(2, [[clock.now + stepAt, 3]]));
      incr.stabilize();
      return o.value;
    };
    expect(run(-1)).toBe(3);
    expect(run(0)).toBe(3);
    expect(run(1)).toBe(2);
  });

  test("incremental step function; advance time and change function", () => {
    const incr = new State();
    const clock = incr.createClock(0);
    const x = incr.var(StepFunction.createExn(13, [[1, 14]]));
    const o = clock.incrementalStepFunction(x.watch()).observe();
    incr.stabilize();
    expect(o.value).toBe(13);
    x.set(StepFunction.createExn(15, [[1, 16]]));
    clock.advanceClockBy(1);
    incr.stabilize();
    expect(o.value).toBe(16);
  });

  test("incremental step function; change to const and then advance time", () => {
    const incr = new State();
    const clock = incr.createClock(0);
    const x = incr.var(StepFunction.createExn(13, [[1, 14]]));
    const o = clock.incrementalStepFunction(x.watch()).observe();
    incr.stabilize();
    expect(o.value).toBe(13);
    x.set(StepFunction.constant(15));
    incr.stabilize();
    expect(o.value).toBe(15);
    clock.advanceClockBy(1);
    incr.stabilize();
    expect(o.value).toBe(15);
  });

  test("incremental step function is invalidated when child is", () => {
    const incr = new State();
    const invalid = invalidNode(incr, 0);
    const b = incr.var(true);
    const clock = incr.createClock(0);
    const t = clock.incrementalStepFunction(
      incr.if(b.watch(), incr.const(0), invalid).map((v) => StepFunction.constant(v)),
    );
    const o = t.observe();
    incr.stabilize();
    expect(o.value).toBe(0);
    b.set(false);
    incr.stabilize();
    expect(t.isValid()).toBe(false);
    incr.invariant();
  });

  test("incremental step function that becomes observable after its child stabilizes", () => {
    const incr = new State();
    const clock = incr.createClock(0);
    const x = incr.var(StepFunction.constant(13));
    x.watch().observe({ shouldFinalize: false });
    const t = clock.incrementalStepFunction(x.watch());
    incr.stabilize();
    const o = t.observe();
    incr.stabilize();
    expect(o.value).toBe(13);
  });

  test("incremental step function of const used in other places", () => {
    const incr = new State();
    const clock = incr.createClock(0);
    const c = incr.const(StepFunction.constant(13));
    const o1 = c.map((s) => s).observe();
    const ox = clock.incrementalStepFunction(c).observe();
    incr.stabilize();
    expect(ox.value).toBe(13);
    expect(o1.value.init).toBe(13);
    incr.invariant();
  });

  test("step_function is equivalent to a reimplementation with at", () => {
    const incr = new State();
    const clock = incr.createClock(0);
    const steps: [number, number][] = [
      [1.0, 1],
      [1.99999, 2],
      [2.0, 3],
      [3.00001, 4],
      [4.0, 5],
      [4.00001, 6],
      [5.0, 6],
      [6.0, 7],
    ];
    const viaAt = incr.arrayFold(
      steps.map(([time, x]) => clock.at(time).map((ba) => (ba === "before" ? null : x))),
      0,
      (acc, x: number | null) => x ?? acc,
    );
    const o1 = clock.stepFunction(0, steps).observe();
    const o2 = viaAt.observe();
    incr.stabilize();
    const seen: [number, number][] = [];
    for (let i = 1; i <= 7; i++) {
      clock.advanceClock(i);
      incr.stabilize();
      seen.push([o1.value, o2.value]);
    }
    expect(seen).toEqual([
      [1, 1],
      [3, 3],
      [3, 3],
      [5, 5],
      [6, 6],
      [7, 7],
      [7, 7],
    ]);
  });
});

describe("stepping (test_incremental.ml)", () => {
  test("stabilizing in the middle of a partial stabilization should raise", () => {
    const incr = new State();
    const v = incr.var(0);
    const x = v.watch().map((a) => a + 1);
    const y = v.watch().map((a) => a - 1);
    const o = incr.both(x, y).map(([a, b]) => a + b).observe();
    incr.stabilize();
    expect(o.value).toBe(0);
    expect(incr.doOneStepOfStabilize()).toBe("keepGoing");
    v.set(1);
    expect(() => incr.stabilize()).toThrow();
  });

  test("can't step after stabilization raises", () => {
    const incr = new State();
    incr
      .var(0)
      .watch()
      .map(() => {
        throw new Error("assert false");
      })
      .observe();
    expect(() => incr.stabilize()).toThrow();
    expect(() => incr.doOneStepOfStabilize()).toThrow();
  });

  test("can't step inside update handlers", () => {
    const incr = new State();
    const o = incr
      .var(0)
      .watch()
      .map((v) => v + 1)
      .observe();
    o.onUpdate(() => {
      incr.doOneStepOfStabilize();
    });
    expect(() => incr.stabilize()).toThrow(/during on-update handlers/);
  });
});

/** Raises a node's height without changing its value, as [make_high] does in OCaml. */
function makeHigh<T>(incr: State, node: Node<T>): Node<T> {
  let t = node;
  for (let i = 0; i < 5; i++) t = incr.map2(t, t, (a) => a);
  return t;
}

/** Runs a bind once and returns the constant its function created, still valid. */
function escapeFromBind(incr: State, lhs: ReturnType<State["var"]>): Node<number> {
  let escaped: Node<number> | undefined;
  lhs
    .watch()
    .bind((i) => {
      escaped = incr.const(i as number);
      return incr.const(undefined);
    })
    .observe({ shouldFinalize: false });
  incr.stabilize();
  return escaped!;
}

describe("invalidity edge cases (test_incremental.ml)", () => {
  test("an invalid unused rhs doesn't invalidate the bind", () => {
    const incr = new State();
    const lhs = incr.var(1);
    const else_ = escapeFromBind(incr, lhs);
    const test_ = incr.var(false);
    const o2 = makeHigh(incr, test_.watch())
      .bind((t) => (t ? incr.const(13) : else_))
      .observe();
    incr.stabilize();
    lhs.set(2); // invalidates [else_]
    test_.set(true);
    incr.stabilize();
    expect(else_.isValid()).toBe(false);
    expect(o2.value).toBe(13);
    incr.invariant();
  });

  test("plugging an invalid node in a bind can invalidate the bind", () => {
    const incr = new State();
    const x = incr.var(4);
    const escaped = escapeFromBind(incr, x);
    const escapedObserver = escaped.observe();
    incr.stabilize();
    expect(escapedObserver.value).toBe(4);
    x.set(5);
    incr.stabilize();
    expect(escaped.isValid()).toBe(false);
    const o = x
      .watch()
      .bind(() => escaped)
      .observe();
    incr.stabilize();
    expect(o.observing.isValid()).toBe(false);
    incr.invariant();
  });

  test("bind: changing the rhs from a node to its ancestor", () => {
    const incr = new State();
    const lhsVar = incr.var(false);
    let numCalls = 0;
    const rhsVar = incr.var(13);
    const rhsFalse = rhsVar.watch().map((i) => {
      numCalls++;
      return i + 1;
    });
    const rhsTrue = rhsFalse.map((i) => i + 1);
    const o = lhsVar
      .watch()
      .bind((b) => (b ? rhsTrue : rhsFalse))
      .observe();
    incr.stabilize();
    expect(numCalls).toBe(1);
    lhsVar.set(true);
    incr.stabilize();
    expect(numCalls).toBe(1);
    expect(o.value).toBe(15);
    incr.invariant();
    o.disallowFutureUse();
    incr.stabilize();
    rhsVar.set(14);
    incr.stabilize();
    expect(numCalls).toBe(1);
    incr.invariant();
  });

  test("an invalid unused rhs doesn't invalidate the join", () => {
    const incr = new State();
    const x = incr.var<Node<number>>(incr.const(0));
    const lhs = incr.var(1);
    lhs
      .watch()
      .bind((i) => {
        x.set(incr.const(i));
        return incr.const(undefined);
      })
      .observe({ shouldFinalize: false });
    incr.stabilize();
    const o2 = incr.join(makeHigh(incr, x.watch())).observe();
    incr.stabilize();
    lhs.set(2);
    x.set(incr.const(3));
    incr.stabilize();
    expect(o2.value).toBe(3);
    incr.invariant();
  });

  test("join can be invalidated", () => {
    const incr = new State();
    const join = incr.join(incr.const(invalidNode(incr, 0)));
    join.observe({ shouldFinalize: false });
    incr.stabilize();
    expect(join.isValid()).toBe(false);
  });

  test("join: changing the rhs from a node to its ancestor", () => {
    const incr = new State();
    let numCalls = 0;
    const rhsVar = incr.var(13);
    const first = rhsVar.watch().map((i) => {
      numCalls++;
      return i + 1;
    });
    const second = first.map((i) => i + 1);
    const lhsVar = incr.var(first);
    const o = incr.join(lhsVar.watch()).observe();
    incr.stabilize();
    expect(numCalls).toBe(1);
    lhsVar.set(second);
    incr.stabilize();
    expect(numCalls).toBe(1);
    o.disallowFutureUse();
    incr.stabilize();
    rhsVar.set(14);
    incr.stabilize();
    expect(numCalls).toBe(1);
    incr.invariant();
  });

  test("an invalid unused branch doesn't invalidate the if", () => {
    const incr = new State();
    const lhs = incr.var(1);
    const else_ = escapeFromBind(incr, lhs);
    const test_ = incr.var(false);
    const o2 = incr.if(makeHigh(incr, test_.watch()), incr.const(13), else_).observe();
    incr.stabilize();
    lhs.set(2); // invalidates [else_]
    test_.set(true);
    incr.stabilize();
    expect(else_.isValid()).toBe(false);
    expect(o2.value).toBe(13);
    incr.invariant();
  });

  test("if-then-else created with an invalid test", () => {
    const incr = new State();
    const o = incr
      .if(
        invalidNode(incr, 0).map(() => true),
        incr.const(1),
        incr.const(2),
      )
      .observe();
    incr.stabilize();
    expect(o.observing.isValid()).toBe(false);
  });
});

describe("freeze edge cases (test_incremental.ml)", () => {
  test("a frozen node remains valid, even if its original scope isn't", () => {
    const incr = new State();
    const x = incr.var(13);
    let frozen: Node<number> | undefined;
    const o1 = x
      .watch()
      .bind((i) => {
        frozen ??= incr.const(i).freeze();
        return incr.const(undefined);
      })
      .observe();
    incr.stabilize();
    x.set(15);
    incr.stabilize();
    const o2 = frozen!.observe();
    incr.stabilize();
    expect(frozen!.isConst()).toBe(true);
    expect(o2.value).toBe(13);
    o1.disallowFutureUse();
    incr.stabilize();
    incr.invariant();
  });

  test("a frozen node remains valid, even if the node it froze isn't", () => {
    const incr = new State();
    const x = incr.var(13);
    const o2 = escapeFromBind(incr, x).freeze().observe();
    incr.stabilize();
    x.set(15);
    incr.stabilize();
    expect(o2.value).toBe(13);
  });

  test("freeze with a condition", () => {
    const incr = new State();
    const x = incr.var(13);
    const o = x
      .watch()
      .freeze((i) => i >= 15)
      .observe();
    const check = (expected: number) => {
      incr.stabilize();
      expect(o.value).toBe(expected);
    };
    check(13);
    x.set(14);
    check(14);
    x.set(15);
    check(15);
    x.set(16);
    check(15);
    x.set(14);
    check(15);
  });

  test("a freeze that is invalidated before it is frozen", () => {
    const incr = new State();
    const x = incr.var(13);
    const f = escapeFromBind(incr, x).freeze(() => false);
    x.set(14);
    incr.stabilize();
    expect(f.isValid()).toBe(false);
    incr.invariant();
  });

  test("a freeze that is stabilized and invalidated before it is frozen", () => {
    const incr = new State();
    const x = incr.var(13);
    const f = escapeFromBind(incr, x).freeze(() => false);
    incr.stabilize();
    x.set(14);
    incr.stabilize();
    expect(f.isValid()).toBe(false);
    incr.invariant();
  });
});
