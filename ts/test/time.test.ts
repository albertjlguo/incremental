import { describe, expect, test } from "bun:test";
import { State, StepFunction, type Node } from "../src/index.ts";

describe("clock", () => {
  test("now, watchNow, advanceClock", () => {
    const incr = new State();
    const clock = incr.createClock(100);
    const o = clock.watchNow().observe();
    incr.stabilize();
    expect(clock.now).toBe(100);
    expect(o.value).toBe(100);
    clock.advanceClock(150);
    expect(clock.now).toBe(150);
    expect(o.value).toBe(100); // seen at the next stabilize
    incr.stabilize();
    expect(o.value).toBe(150);
    clock.advanceClock(120); // time never goes backwards
    expect(clock.now).toBe(150);
    clock.advanceClockBy(10);
    expect(clock.now).toBe(160);
  });

  test("advanceClock is rejected during stabilization", () => {
    const incr = new State();
    const clock = incr.createClock(0);
    let message = "";
    incr
      .const(1)
      .map((v) => {
        try {
          clock.advanceClock(10);
        } catch (e) {
          message = (e as Error).message;
        }
        return v;
      })
      .observe();
    incr.stabilize();
    expect(message).toBe("cannot advanceClock during stabilization");
  });
});

describe("at / after", () => {
  test("before until the time is reached, then after", () => {
    const incr = new State();
    const clock = incr.createClock(0);
    const o = clock.at(10).observe();
    incr.stabilize();
    expect(o.value).toBe("before");
    expect(clock.alarmCount).toBe(1);
    clock.advanceClock(9);
    incr.stabilize();
    expect(o.value).toBe("before");
    clock.advanceClock(10);
    incr.stabilize();
    expect(o.value).toBe("after");
    expect(clock.alarmCount).toBe(0);
    expect(o.observing.isConst()).toBe(true);
    incr.invariant();
  });

  test("a time already reached is a constant", () => {
    const incr = new State();
    const clock = incr.createClock(10);
    expect(clock.at(10).isConst()).toBe(true);
    expect(clock.at(5).isConst()).toBe(true);
    expect(clock.after(0).isConst()).toBe(true);
    expect(clock.after(1).isConst()).toBe(false);
  });

  test("fires even when unobserved, and is seen when observed later", () => {
    const incr = new State();
    const clock = incr.createClock(0);
    const node = clock.after(5);
    clock.advanceClock(100);
    const o = node.observe();
    incr.stabilize();
    expect(o.value).toBe("after");
  });

  test("many alarms fire in any order of creation", () => {
    const incr = new State();
    const clock = incr.createClock(0);
    const times = [50, 10, 40, 20, 30, 10, 60, 5];
    const observers = times.map((t) => clock.at(t).observe());
    incr.stabilize();
    for (const now of [7, 10, 25, 45, 60]) {
      clock.advanceClock(now);
      incr.stabilize();
      expect(observers.map((o) => o.value)).toEqual(times.map((t) => (t <= now ? "after" : "before")));
    }
    expect(clock.alarmCount).toBe(0);
  });

  test("an at node invalidated by its bind has its alarm removed", () => {
    const incr = new State();
    const clock = incr.createClock(0);
    const n = incr.var(1);
    const o = n
      .watch()
      .bind((k) => clock.at(k * 10))
      .observe();
    incr.stabilize();
    expect(clock.alarmCount).toBe(1);
    n.set(2);
    incr.stabilize();
    expect(clock.alarmCount).toBe(1); // the old alarm is gone, the new one scheduled
    clock.advanceClock(10);
    incr.stabilize();
    expect(o.value).toBe("before");
    clock.advanceClock(20);
    incr.stabilize();
    expect(o.value).toBe("after");
  });
});

describe("atIntervals", () => {
  test("changes once per interval crossed", () => {
    const incr = new State();
    const clock = incr.createClock(3);
    const ticks = clock.atIntervals(10);
    let count = 0;
    const o = ticks
      .map(() => ++count)
      .observe();
    incr.stabilize();
    expect(o.value).toBe(1);
    clock.advanceClock(12); // multiples are at base + k * interval = 13, 23, ...
    incr.stabilize();
    expect(o.value).toBe(1);
    clock.advanceClock(13);
    incr.stabilize();
    expect(o.value).toBe(2);
    clock.advanceClock(22);
    incr.stabilize();
    expect(o.value).toBe(2);
    clock.advanceClock(57); // several multiples skipped at once count as one change
    incr.stabilize();
    expect(o.value).toBe(3);
    clock.advanceClock(63);
    incr.stabilize();
    expect(o.value).toBe(4);
    expect(clock.alarmCount).toBe(1);
  });

  test("rejects a non-positive interval", () => {
    const incr = new State();
    const clock = incr.createClock(0);
    expect(() => clock.atIntervals(0)).toThrow(/too small interval/);
  });
});

describe("snapshot", () => {
  test("takes the value at the given time and keeps it", () => {
    const incr = new State();
    const clock = incr.createClock(0);
    const x = incr.var(1);
    const snap = clock.snapshot(x.watch(), { at: 10, before: -1 });
    const o = snap.observe();
    incr.stabilize();
    expect(o.value).toBe(-1);
    x.set(2);
    incr.stabilize();
    expect(o.value).toBe(-1);
    x.set(3);
    clock.advanceClock(10);
    incr.stabilize();
    expect(o.value).toBe(3);
    x.set(4);
    incr.stabilize();
    expect(o.value).toBe(3);
    expect(snap.isConst()).toBe(true);
    expect(x.watch().isNecessary()).toBe(false);
    incr.invariant();
  });

  test("at the current time is an immediate freeze; in the past is an error", () => {
    const incr = new State();
    const clock = incr.createClock(10);
    const x = incr.var(1);
    const o = clock.snapshot(x.watch(), { at: 10, before: -1 }).observe();
    incr.stabilize();
    x.set(2);
    incr.stabilize();
    expect(o.value).toBe(1);
    expect(() => clock.snapshot(x.watch(), { at: 5, before: -1 })).toThrow(/in the past/);
  });

  test("an unobserved snapshot still takes its value on time", () => {
    const incr = new State();
    const clock = incr.createClock(0);
    const x = incr.var("early");
    const snap = clock.snapshot(x.watch(), { at: 10, before: "none" });
    clock.advanceClock(10);
    incr.stabilize();
    x.set("late");
    incr.stabilize();
    const o = snap.observe();
    incr.stabilize();
    expect(o.value).toBe("early");
  });
});

describe("step functions", () => {
  test("StepFunction.value and createExn", () => {
    const sf = StepFunction.createExn("a", [
      [10, "b"],
      [20, "c"],
      [20, "d"],
    ]);
    expect(StepFunction.value(sf, 0)).toBe("a");
    expect(StepFunction.value(sf, 10)).toBe("b");
    expect(StepFunction.value(sf, 19)).toBe("b");
    expect(StepFunction.value(sf, 20)).toBe("d");
    expect(StepFunction.value(StepFunction.constant(7), 1e9)).toBe(7);
    expect(() => StepFunction.createExn(0, [[5, 1], [4, 2]])).toThrow(/unsorted/);
  });

  test("follows the steps as time advances, then becomes a constant", () => {
    const incr = new State();
    const clock = incr.createClock(0);
    const node = clock.stepFunction("a", [
      [10, "b"],
      [20, "c"],
      [30, "d"],
    ]);
    const o = node.observe();
    incr.stabilize();
    expect(o.value).toBe("a");
    clock.advanceClock(10);
    incr.stabilize();
    expect(o.value).toBe("b");
    clock.advanceClock(25);
    incr.stabilize();
    expect(o.value).toBe("c");
    expect(node.isConst()).toBe(false);
    clock.advanceClock(1000);
    incr.stabilize();
    expect(o.value).toBe("d");
    expect(node.isConst()).toBe(true);
    expect(clock.alarmCount).toBe(0);
    incr.invariant();
  });

  test("steps already in the past are skipped at creation", () => {
    const incr = new State();
    const clock = incr.createClock(15);
    const o = clock
      .stepFunction(0, [
        [10, 1],
        [20, 2],
      ])
      .observe();
    incr.stabilize();
    expect(o.value).toBe(1);
    clock.advanceClock(20);
    incr.stabilize();
    expect(o.value).toBe(2);
  });

  test("incremental step function: the function itself can change", () => {
    const incr = new State();
    const clock = incr.createClock(0);
    const sf = incr.var(StepFunction.createExn(0, [[10, 1]]));
    const o = clock.incrementalStepFunction(sf.watch()).observe();
    incr.stabilize();
    expect(o.value).toBe(0);
    clock.advanceClock(10);
    incr.stabilize();
    expect(o.value).toBe(1);
    sf.set(
      StepFunction.createExn(100, [
        [5, 101],
        [15, 102],
      ]),
    );
    incr.stabilize();
    expect(o.value).toBe(101); // now is 10
    expect(clock.alarmCount).toBe(1);
    clock.advanceClock(15);
    incr.stabilize();
    expect(o.value).toBe(102);
    expect(clock.alarmCount).toBe(0);
    // Still tracking [sf], so not a constant.
    expect(o.observing.isConst()).toBe(false);
    sf.set(StepFunction.constant(-1));
    incr.stabilize();
    expect(o.value).toBe(-1);
    incr.invariant();
  });

  test("a lazy, infinite sequence of steps", () => {
    const incr = new State();
    const clock = incr.createClock(0);
    const everyTen: Iterable<readonly [number, number]> = {
      *[Symbol.iterator]() {
        for (let k = 1; ; k++) yield [k * 10, k] as const;
      },
    };
    const o = clock.incrementalStepFunction(incr.const({ init: 0, steps: everyTen })).observe();
    incr.stabilize();
    expect(o.value).toBe(0);
    clock.advanceClock(35);
    incr.stabilize();
    expect(o.value).toBe(3);
    clock.advanceClock(1005);
    incr.stabilize();
    expect(o.value).toBe(100);
    expect(clock.alarmCount).toBe(1);
  });

  test("time nodes combine with ordinary nodes", () => {
    const incr = new State();
    const clock = incr.createClock(0);
    const price = incr.var(100);
    const open = clock.at(10);
    const close = clock.at(20);
    const tradable: Node<boolean> = incr.map2(open, close, (o, c) => o === "after" && c === "before");
    const quote = incr.if(tradable, price.watch(), incr.const<number | null>(null) as Node<number | null>);
    const o = (quote as Node<number | null>).observe();
    incr.stabilize();
    expect(o.value).toBe(null);
    clock.advanceClock(10);
    incr.stabilize();
    expect(o.value).toBe(100);
    price.set(101);
    incr.stabilize();
    expect(o.value).toBe(101);
    clock.advanceClock(20);
    incr.stabilize();
    expect(o.value).toBe(null);
    expect(price.watch().isNecessary()).toBe(false);
    incr.invariant();
  });
});
