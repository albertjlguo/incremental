import { describe, expect, test } from "bun:test";
import { Cutoff, saveDot, State, type Node } from "../src/index.ts";

function counted<A extends unknown[], R>(f: (...args: A) => R) {
  const wrapped = (...args: A): R => {
    wrapped.calls++;
    return f(...args);
  };
  wrapped.calls = 0;
  return wrapped;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("freeze", () => {
  test("takes the first value and stops depending on its child", () => {
    const incr = new State();
    const x = incr.var(1);
    const frozen = x.watch().freeze();
    // Necessary from creation, without an observer.
    expect(frozen.isNecessary()).toBe(true);
    expect(x.watch().isNecessary()).toBe(true);
    incr.stabilize();
    expect(frozen.isConst()).toBe(true);
    expect(x.watch().isNecessary()).toBe(false);
    x.set(2);
    const o = frozen.observe();
    incr.stabilize();
    expect(o.value).toBe(1);
    incr.invariant();
  });

  test("with a condition, tracks the child until the condition holds", () => {
    const incr = new State();
    const x = incr.var(1);
    const frozen = x.watch().freeze((v) => v >= 10);
    const o = frozen.observe();
    incr.stabilize();
    expect(o.value).toBe(1);
    x.set(5);
    incr.stabilize();
    expect(o.value).toBe(5);
    x.set(12);
    incr.stabilize();
    expect(o.value).toBe(12);
    x.set(99);
    incr.stabilize();
    expect(o.value).toBe(12);
    expect(frozen.isConst()).toBe(true);
    incr.invariant();
  });

  test("a freeze created on a bind's rhs is not invalidated by the bind", () => {
    const incr = new State();
    const n = incr.var(1);
    const frozen: Node<number>[] = [];
    const o = n
      .watch()
      .bind((k) => {
        const f = incr.const(k).freeze();
        frozen.push(f);
        return f;
      })
      .observe();
    incr.stabilize();
    n.set(2);
    incr.stabilize();
    expect(o.value).toBe(2);
    expect(frozen[0].isValid()).toBe(true);
    expect(frozen[0].nodeValue()).toEqual({ type: "unnecessaryMaybeStale", value: 1, hasValue: true });
  });
});

describe("dependOn and necessaryIfAlive", () => {
  test("dependOn keeps the other node necessary without taking its value", () => {
    const incr = new State();
    const x = incr.var(1);
    const y = incr.var(10);
    const fy = counted((v: number) => v);
    const side = y.watch().map(fy);
    const downstream = counted((v: number) => v);
    const o = x.watch().dependOn(side).map(downstream).observe();
    incr.stabilize();
    expect(o.value).toBe(1);
    expect(side.isNecessary()).toBe(true);
    expect(fy.calls).toBe(1);

    y.set(20); // [side] recomputes, but the result changes only when [x] does
    incr.stabilize();
    expect(fy.calls).toBe(2);
    expect(downstream.calls).toBe(1);

    x.set(2);
    incr.stabilize();
    expect(o.value).toBe(2);
    expect(downstream.calls).toBe(2);
  });

  test("dependOn changes exactly when its input does, whatever the values", () => {
    const incr = new State();
    const x = incr.var(1);
    // Never cut off: setting the same value still counts as a change.
    const input = x.watch().map((v) => v).setCutoff(Cutoff.never);
    x.watch().setCutoff(Cutoff.never);
    const downstream = counted((v: number) => v);
    input.dependOn(incr.const(0)).setUserInfo("out").map(downstream).setCutoff(Cutoff.never).observe();
    incr.stabilize();
    x.set(1);
    incr.stabilize();
    expect(downstream.calls).toBe(2);
  });

  test("necessaryIfAlive keeps its input necessary while the result is held", () => {
    const incr = new State();
    const x = incr.var(1);
    const f = counted((v: number) => v + 1);
    const input = x.watch().map(f);
    const alive = incr.necessaryIfAlive(input);
    incr.stabilize();
    expect(input.isNecessary()).toBe(true);
    expect(f.calls).toBe(1);
    x.set(2);
    incr.stabilize();
    expect(f.calls).toBe(2);
    const o = alive.observe();
    incr.stabilize();
    expect(o.value).toBe(3);
  });
});

describe("observers", () => {
  test("useIsAllowed and valueResult", () => {
    const incr = new State();
    const o = incr.const(1).observe();
    expect(o.useIsAllowed).toBe(true);
    expect(o.valueResult().ok).toBe(false);
    incr.stabilize();
    expect(o.valueResult()).toEqual({ ok: true, value: 1 });
    o.disallowFutureUse();
    expect(o.useIsAllowed).toBe(false);
    expect(() => o.onUpdate(() => {})).toThrow(/disallowed/);
  });

  test("an unreachable observer stops observing after garbage collection", async () => {
    const incr = new State();
    const x = incr.var(1);
    const f = counted((v: number) => v);
    const node = x.watch().map(f);
    (() => {
      node.observe();
    })();
    incr.stabilize();
    expect(node.isNecessary()).toBe(true);
    for (let i = 0; i < 20 && incr.numActiveObservers > 0; i++) {
      Bun.gc(true);
      await sleep(5);
      incr.stabilize();
    }
    expect(incr.numActiveObservers).toBe(0);
    incr.stabilize();
    expect(node.isNecessary()).toBe(false);
  });

  test("an unreachable observer with an on-update handler keeps observing", async () => {
    const incr = new State();
    const x = incr.var(1);
    const seen: number[] = [];
    (() => {
      x.watch()
        .observe()
        .onUpdate((u) => {
          if (u.type !== "invalidated") seen.push(u.type === "initialized" ? u.value : u.newValue);
        });
    })();
    incr.stabilize();
    for (let i = 0; i < 5; i++) {
      Bun.gc(true);
      await sleep(5);
      incr.stabilize();
    }
    x.set(2);
    incr.stabilize();
    expect(seen).toEqual([1, 2]);
    expect(incr.numActiveObservers).toBe(1);
  });

  test("shouldFinalize: false survives garbage collection", async () => {
    const incr = new State();
    const node = incr.const(1).map((v) => v);
    (() => {
      node.observe({ shouldFinalize: false });
    })();
    incr.stabilize();
    for (let i = 0; i < 5; i++) {
      Bun.gc(true);
      await sleep(5);
      incr.stabilize();
    }
    expect(node.isNecessary()).toBe(true);
  });
});

describe("state", () => {
  test("Var.replace and counters", () => {
    const incr = new State();
    const x = incr.var(1);
    const o = x
      .watch()
      .map((v) => v * 2)
      .observe();
    incr.stabilize();
    x.replace((v) => v + 1);
    incr.stabilize();
    expect(o.value).toBe(4);
    expect(incr.numStabilizes).toBe(2);
    expect(incr.numVarSets).toBe(1);
    expect(incr.numNodesCreated).toBe(2);
    expect(incr.numNodesRecomputed).toBe(4);
    expect(incr.numNodesChanged).toBe(4);
    expect(incr.numNodesBecameNecessary).toBe(2);
    expect(incr.numActiveObservers).toBe(1);
    expect(incr.maxHeightSeen).toBe(1);
    expect(incr.recomputeHeapLength).toBe(0);
    expect(incr.amStabilizing()).toBe(false);
    expect(incr.stats()).toEqual({
      maxNumParents: 1,
      percentageOfNodesByNumParents: [
        [0, 50],
        [1, 50],
      ],
    });
    expect(incr.directlyObserved()).toEqual([o.observing]);
  });

  test("maxHeightAllowed", () => {
    const incr = new State({ maxHeightAllowed: 3 });
    expect(incr.maxHeightAllowed).toBe(3);
    let node: Node<number> = incr.const(0);
    for (let i = 0; i < 3; i++) node = node.map((v) => v + 1);
    const o = node.observe();
    incr.stabilize();
    expect(o.value).toBe(3);
    expect(() => incr.setMaxHeightAllowed(2)).toThrow(/less than the max height already seen/);
    node.map((v) => v + 1).observe();
    expect(() => incr.stabilize()).toThrow(/too large height/);

    const roomy = new State({ maxHeightAllowed: 3 });
    roomy.setMaxHeightAllowed(10);
    let n2: Node<number> = roomy.const(0);
    for (let i = 0; i < 8; i++) n2 = n2.map((v) => v + 1);
    const o2 = n2.observe();
    roomy.stabilize();
    expect(o2.value).toBe(8);
  });

  test("doOneStepOfStabilize", () => {
    const incr = new State();
    const x = incr.var(1);
    const o = x
      .watch()
      .map((v) => v + 1)
      .map((v) => v * 2)
      .observe();
    const steps: string[] = [];
    for (;;) {
      const result = incr.doOneStepOfStabilize();
      steps.push(result);
      if (result === "done") break;
    }
    // One step to start, one per node, one to finish.
    expect(steps).toEqual(["keepGoing", "keepGoing", "keepGoing", "keepGoing", "done"]);
    expect(o.value).toBe(4);

    x.set(5);
    expect(incr.doOneStepOfStabilize()).toBe("keepGoing");
    expect(incr.amStabilizing()).toBe(true);
    expect(() => o.value).toThrow(/during stabilization/);
    while (incr.doOneStepOfStabilize() !== "done");
    expect(o.value).toBe(12);
  });

  test("doOneStepOfStabilize after an exception", () => {
    const incr = new State();
    incr
      .const(1)
      .map(() => {
        throw new Error("boom");
      })
      .observe();
    expect(() => {
      while (incr.doOneStepOfStabilize() !== "done");
    }).toThrow("boom");
    expect(() => incr.doOneStepOfStabilize()).toThrow(/previously raised/);
  });

  test("nodeValue and predicates", () => {
    const incr = new State();
    const x = incr.var(1);
    const y = x.watch().map((v) => v + 1);
    expect(y.nodeValue()).toEqual({ type: "unnecessaryMaybeStale", value: undefined, hasValue: false });
    const o = y.observe();
    incr.stabilize();
    expect(y.nodeValue()).toEqual({ type: "necessaryMaybeStale", value: 2, hasValue: true });
    expect(x.watch().isConst()).toBe(false);
    expect(incr.return(1).isConst()).toBe(true);
    expect(incr.both(incr.const(1), incr.const("a")).isConst()).toBe(true);
    o.disallowFutureUse();
  });

  test("cutoff helpers", () => {
    const node = new State().const(1);
    expect(node.getCutoff()).toBe(Cutoff.physEqual);
    const c = Cutoff.ofCompare((a: number, b: number) => Math.sign(a - b));
    node.setCutoff(c);
    expect(node.getCutoff()).toBe(c);
    expect(Cutoff.shouldCutoff(c, 1, 1)).toBe(true);
    expect(Cutoff.shouldCutoff(c, 1, 2)).toBe(false);
    expect(Cutoff.shouldCutoff(Cutoff.create((a: number, b: number) => Math.abs(a - b) < 0.5), 1, 1.2)).toBe(true);
  });

  test("saveDot", () => {
    const incr = new State();
    const n = incr.var(1);
    const x = incr.var(10).watch().setUserInfo("x");
    const main = n.watch().bind((k) => x.map((v) => v + k));
    const o = main.observe();
    incr.stabilize();
    const dot = saveDot(incr.directlyObserved());
    expect(dot.startsWith("digraph G {\n  rankdir = BT\n")).toBe(true);
    expect(dot.trimEnd().endsWith("}")).toBe(true);
    for (const kind of ["bindMain", "bindLhsChange", "map", "var"]) expect(dot).toContain(kind);
    expect(dot).toContain("|x}");
    expect(dot).toContain(`n${n.watch().id} -> `);
    expect(dot).toContain("[style=dashed]");
    expect(saveDot([o.observing], { emitBindEdges: false })).not.toContain("dashed");
  });
});

describe("stabilizeAsync with dynamic graphs", () => {
  test("a bind whose rhs contains async nodes", async () => {
    const incr = new State();
    const topic = incr.var("rates");
    const doc = incr.var("Fed holds");
    const llm = counted(async (t: string, d: string) => {
      await sleep(2);
      return `${t}:${d.length}`;
    });
    const o = topic
      .watch()
      .bind((t) => incr.mapAsync([incr.const(t), doc.watch()], llm))
      .observe();
    await incr.stabilizeAsync();
    expect(o.value).toBe("rates:9");
    doc.set("Fed cuts by 50bp");
    await incr.stabilizeAsync();
    expect(o.value).toBe("rates:16");
    topic.set("fx");
    await incr.stabilizeAsync();
    expect(o.value).toBe("fx:16");
    expect(llm.calls).toBe(3);
    incr.invariant();
  });

  test("if switches away from an async branch without calling it again", async () => {
    const incr = new State();
    const enabled = incr.var(true);
    const x = incr.var(1);
    const expensive = counted(async (v: number) => v * 100);
    const branch = x.watch().mapAsync(expensive);
    const o = incr.if(enabled.watch(), branch, incr.const(-1)).observe();
    await incr.stabilizeAsync();
    expect(o.value).toBe(100);
    enabled.set(false);
    x.set(2);
    await incr.stabilizeAsync();
    expect(o.value).toBe(-1);
    expect(expensive.calls).toBe(1);
    enabled.set(true);
    await incr.stabilizeAsync();
    expect(o.value).toBe(200);
    expect(expensive.calls).toBe(2);
    incr.invariant();
  });

  test("async nodes at several heights, mixed with sync nodes and a fold", async () => {
    const incr = new State();
    const inputs = [1, 2, 3, 4, 5, 6].map((v) => incr.var(v));
    const stage1 = inputs.map((v) =>
      v.watch().mapAsync(async (x) => {
        await sleep(1);
        return x * 2;
      }),
    );
    const total = incr.sumInt(stage1);
    const stage2 = total.mapAsync(async (t) => {
      await sleep(1);
      return t + 1;
    });
    const o = incr.map2(stage2, inputs[0].watch(), (a, b) => a * 10 + b).observe();
    await incr.stabilizeAsync();
    expect(o.value).toBe(431);
    inputs[5].set(0);
    inputs[0].set(2);
    await incr.stabilizeAsync();
    expect(o.value).toBe((2 * (2 + 2 + 3 + 4 + 5 + 0) + 1) * 10 + 2);
    incr.invariant();
  });
});
