import { describe, expect, test } from "bun:test";
import { Cutoff, State, type Node, type NodeUpdate, type ObserverUpdate } from "../src/index.ts";

/** Wraps [f] so that the test can see how many times it ran. */
function counted<A extends unknown[], R>(f: (...args: A) => R) {
  const wrapped = (...args: A): R => {
    wrapped.calls++;
    return f(...args);
  };
  wrapped.calls = 0;
  return wrapped;
}

describe("basics", () => {
  test("map over a var", () => {
    const incr = new State();
    const x = incr.var(1);
    const y = x.watch().map((v) => v + 1);
    const o = y.observe();
    incr.stabilize();
    expect(o.value).toBe(2);
    x.set(10);
    expect(o.value).toBe(2); // not until the next stabilize
    incr.stabilize();
    expect(o.value).toBe(11);
    incr.invariant();
  });

  test("const, map2, map3, mapN, both, all", () => {
    const incr = new State();
    const a = incr.var(1);
    const b = incr.var(2);
    const c = incr.const(3);
    const o2 = incr.map2(a.watch(), b.watch(), (x, y) => x + y).observe();
    const o3 = incr.map3(a.watch(), b.watch(), c, (x, y, z) => x + y + z).observe();
    const oN = incr
      .mapN([a.watch(), b.watch(), c, incr.const("!")], (x, y, z, s) => `${x + y + z}${s}`)
      .observe();
    const oBoth = incr.both(a.watch(), c).observe();
    const oAll = incr.all([a.watch(), b.watch(), c]).observe();
    incr.stabilize();
    expect(o2.value).toBe(3);
    expect(o3.value).toBe(6);
    expect(oN.value).toBe("6!");
    expect(oBoth.value).toEqual([1, 3]);
    expect(oAll.value).toEqual([1, 2, 3]);
    a.set(5);
    incr.stabilize();
    expect(o2.value).toBe(7);
    expect(oN.value).toBe("10!");
    expect(oAll.value).toEqual([5, 2, 3]);
    incr.invariant();
  });

  test("the same node used twice as a child", () => {
    const incr = new State();
    const x = incr.var(3);
    const sq = incr.map2(x.watch(), x.watch(), (a, b) => a * b);
    const o = sq.observe();
    incr.stabilize();
    expect(o.value).toBe(9);
    x.set(4);
    incr.stabilize();
    expect(o.value).toBe(16);
    incr.invariant();
    o.disallowFutureUse();
    incr.stabilize();
    expect(x.watch().isNecessary()).toBe(false);
    incr.invariant();
  });

  test("nodes from different states cannot be combined", () => {
    const a = new State();
    const b = new State();
    expect(() => a.map2(a.const(1), b.const(2), (x, y) => x + y)).toThrow();
    expect(() => a.observe(b.const(1))).toThrow();
  });
});

describe("minimal recomputation", () => {
  test("only nodes downstream of the change are recomputed", () => {
    const incr = new State();
    const vars = Array.from({ length: 100 }, (_, i) => incr.var(i));
    const fs = vars.map(() => counted((v: number) => v * 2));
    const doubled = vars.map((v, i) => v.watch().map(fs[i]));
    const sum = counted((...xs: number[]) => xs.reduce((a, b) => a + b, 0));
    const total = incr.mapN(doubled, sum);
    const o = total.observe();
    incr.stabilize();
    expect(o.value).toBe(9900);
    expect(fs.every((f) => f.calls === 1)).toBe(true);

    vars[7].set(1000);
    incr.stabilize();
    expect(o.value).toBe(9900 - 14 + 2000);
    expect(fs[7].calls).toBe(2);
    expect(fs.filter((_, i) => i !== 7).every((f) => f.calls === 1)).toBe(true);
    expect(sum.calls).toBe(2);

    // Nothing changed, so nothing runs.
    const before = incr.numNodesRecomputed;
    incr.stabilize();
    expect(incr.numNodesRecomputed).toBe(before);
  });

  test("diamond: each node runs once and sees consistent inputs", () => {
    const incr = new State();
    const x = incr.var(1);
    const left = x.watch().map((v) => v + 1);
    const right = x.watch().map((v) => v * 10);
    const seen: [number, number][] = [];
    const join = counted((l: number, r: number) => {
      seen.push([l, r]);
      return l + r;
    });
    const o = incr.map2(left, right, join).observe();
    incr.stabilize();
    x.set(2);
    incr.stabilize();
    expect(o.value).toBe(23);
    // Never the glitchy mix of a new left with an old right.
    expect(seen).toEqual([
      [2, 10],
      [3, 20],
    ]);
  });

  test("uneven diamond: the long path finishes before the join runs", () => {
    const incr = new State();
    const x = incr.var(1);
    let long: Node<number> = x.watch();
    for (let i = 0; i < 5; i++) long = long.map((v) => v + 1);
    const join = counted((a: number, b: number) => a + b);
    const o = incr.map2(x.watch(), long, join).observe();
    incr.stabilize();
    expect(o.value).toBe(7);
    x.set(10);
    incr.stabilize();
    expect(o.value).toBe(25);
    expect(join.calls).toBe(2);
    incr.invariant();
  });
});

describe("cutoff", () => {
  test("an unchanged value stops propagation", () => {
    const incr = new State();
    const x = incr.var(4);
    const parity = x.watch().map((v) => v % 2);
    const expensive = counted((p: number) => (p === 0 ? "even" : "odd"));
    const o = parity.map(expensive).observe();
    incr.stabilize();
    expect(o.value).toBe("even");
    expect(expensive.calls).toBe(1);

    x.set(6); // parity is still 0
    incr.stabilize();
    expect(expensive.calls).toBe(1);

    x.set(7);
    incr.stabilize();
    expect(o.value).toBe("odd");
    expect(expensive.calls).toBe(2);
  });

  test("setting a var to the same value cuts off at the var", () => {
    const incr = new State();
    const x = incr.var(1);
    const f = counted((v: number) => v);
    x.watch().map(f).observe();
    incr.stabilize();
    x.set(1);
    incr.stabilize();
    expect(f.calls).toBe(1);
  });

  test("NaN cuts off against NaN by default", () => {
    const incr = new State();
    const x = incr.var(1);
    const nan = x.watch().map(() => NaN);
    const f = counted((v: number) => v);
    nan.map(f).observe();
    incr.stabilize();
    x.set(2);
    incr.stabilize();
    expect(f.calls).toBe(1);
  });

  test("custom, never and always cutoffs", () => {
    const incr = new State();
    const x = incr.var({ id: 1, noise: 0 });
    const structural = x
      .watch()
      .map((v) => ({ id: v.id }))
      .setCutoff(Cutoff.ofEqual((a, b) => a.id === b.id));
    const fStructural = counted((v: { id: number }) => v.id);
    structural.map(fStructural).observe();

    const never = x
      .watch()
      .map(() => 0)
      .setCutoff(Cutoff.never);
    const fNever = counted((v: number) => v);
    never.map(fNever).observe();

    const always = x
      .watch()
      .map((v) => v.noise)
      .setCutoff(Cutoff.always);
    const oAlways = always.observe();

    incr.stabilize();
    x.set({ id: 1, noise: 5 });
    incr.stabilize();
    expect(fStructural.calls).toBe(1); // new object, but equal by id
    expect(fNever.calls).toBe(2); // same 0, but never cut off
    expect(oAlways.value).toBe(0); // first value sticks
  });
});

describe("necessity", () => {
  test("unobserved nodes are never computed", () => {
    const incr = new State();
    const x = incr.var(1);
    const f = counted((v: number) => v + 1);
    const y = x.watch().map(f);
    incr.stabilize();
    x.set(2);
    incr.stabilize();
    expect(f.calls).toBe(0);
    expect(y.isNecessary()).toBe(false);
  });

  test("disallowing an observer makes its subgraph unnecessary", () => {
    const incr = new State();
    const x = incr.var(1);
    const f = counted((v: number) => v + 1);
    const y = x.watch().map(f);
    const o = y.observe();
    incr.stabilize();
    expect(f.calls).toBe(1);

    o.disallowFutureUse();
    expect(() => o.value).toThrow(/disallowFutureUse/);
    incr.stabilize();
    expect(y.isNecessary()).toBe(false);
    expect(x.watch().isNecessary()).toBe(false);
    expect(y.height).toBe(-1);

    x.set(5);
    incr.stabilize();
    expect(f.calls).toBe(1);

    // Observed again: it is stale, so it is brought up to date.
    const o2 = y.observe();
    incr.stabilize();
    expect(o2.value).toBe(6);
    expect(f.calls).toBe(2);
    incr.invariant();
  });

  test("re-observing an up-to-date node does not recompute it", () => {
    const incr = new State();
    const x = incr.var(1);
    const f = counted((v: number) => v + 1);
    const y = x.watch().map(f);
    const o = y.observe();
    incr.stabilize();
    o.disallowFutureUse();
    incr.stabilize();
    const o2 = y.observe();
    incr.stabilize();
    expect(o2.value).toBe(2);
    expect(f.calls).toBe(1);
  });

  test("a shared subgraph stays necessary while any observer remains", () => {
    const incr = new State();
    const x = incr.var(1);
    const shared = x.watch().map((v) => v + 1);
    const o1 = shared.map((v) => v * 2).observe();
    const o2 = shared.map((v) => v * 3).observe();
    incr.stabilize();
    o1.disallowFutureUse();
    incr.stabilize();
    expect(shared.isNecessary()).toBe(true);
    x.set(2);
    incr.stabilize();
    expect(o2.value).toBe(9);
    incr.invariant();
  });

  test("observer value before the first stabilize throws", () => {
    const incr = new State();
    const o = incr.const(1).observe();
    expect(() => o.value).toThrow(/without stabilizing/);
  });

  test("an observer created and disallowed before stabilizing never takes effect", () => {
    const incr = new State();
    const f = counted(() => 1);
    const o = incr.const(0).map(f).observe();
    o.disallowFutureUse();
    incr.stabilize();
    expect(f.calls).toBe(0);
    expect(incr.numActiveObservers).toBe(0);
  });
});

describe("during stabilization", () => {
  test("Var.set inside a node function is deferred to the next stabilization", () => {
    const incr = new State();
    const x = incr.var(1);
    const y = incr.var(100);
    const oy = y.watch().observe();
    x.watch()
      .map((v) => {
        y.set(v * 2);
        expect(y.value).toBe(100);
        expect(y.latestValue).toBe(v * 2);
        return v;
      })
      .observe();
    incr.stabilize();
    expect(oy.value).toBe(100);
    expect(y.value).toBe(2);
    incr.stabilize();
    expect(oy.value).toBe(2);
  });

  test("stabilize and Observer.value are rejected inside a node function", () => {
    const incr = new State();
    const x = incr.var(1);
    const other = incr.const(1).observe();
    const errors: string[] = [];
    x.watch()
      .map((v) => {
        for (const f of [() => incr.stabilize(), () => other.value]) {
          try {
            f();
          } catch (e) {
            errors.push((e as Error).message);
          }
        }
        return v;
      })
      .observe();
    incr.stabilize();
    expect(errors).toEqual([
      "cannot stabilize during stabilization",
      "Observer.value called during stabilization",
    ]);
  });

  test("an exception in a node function leaves the state unusable", () => {
    const incr = new State();
    const x = incr.var(1);
    const o = x
      .watch()
      .map((v) => {
        if (v === 2) throw new Error("boom");
        return v;
      })
      .observe();
    incr.stabilize();
    x.set(2);
    expect(() => incr.stabilize()).toThrow("boom");
    expect(() => incr.stabilize()).toThrow(/previously raised/);
    expect(() => o.value).toThrow(/previously raised/);
    expect(() => x.set(3)).toThrow(/previously raised/);
  });
});

describe("on-update handlers", () => {
  test("node handler sees necessary, changed, unnecessary", () => {
    const incr = new State();
    const x = incr.var(1);
    const y = x.watch().map((v) => v + 1);
    const updates: NodeUpdate<number>[] = [];
    y.onUpdate((u) => updates.push(u));
    incr.stabilize();
    expect(updates).toEqual([{ type: "unnecessary" }]);

    const o = y.observe();
    incr.stabilize();
    x.set(2);
    incr.stabilize();
    incr.stabilize(); // no change, no call
    o.disallowFutureUse();
    incr.stabilize();
    expect(updates).toEqual([
      { type: "unnecessary" },
      { type: "necessary", value: 2 },
      { type: "changed", oldValue: 2, newValue: 3 },
      { type: "unnecessary" },
    ]);
  });

  test("observer handler; a cut-off change is not reported", () => {
    const incr = new State();
    const x = incr.var(2);
    const o = x
      .watch()
      .map((v) => v % 2)
      .observe();
    const updates: ObserverUpdate<number>[] = [];
    o.onUpdate((u) => updates.push(u));
    incr.stabilize();
    x.set(4);
    incr.stabilize();
    x.set(5);
    incr.stabilize();
    expect(updates).toEqual([
      { type: "initialized", value: 0 },
      { type: "changed", oldValue: 0, newValue: 1 },
    ]);
  });

  test("a handler added to an observer already in use starts with initialized", () => {
    const incr = new State();
    const x = incr.var(1);
    const o = x.watch().observe();
    incr.stabilize();
    const updates: ObserverUpdate<number>[] = [];
    o.onUpdate((u) => updates.push(u));
    x.set(2);
    incr.stabilize();
    x.set(3);
    incr.stabilize();
    expect(updates).toEqual([
      { type: "initialized", value: 2 },
      { type: "changed", oldValue: 2, newValue: 3 },
    ]);
  });

  test("a handler may set a var; it takes effect at the next stabilize", () => {
    const incr = new State();
    const x = incr.var(1);
    const y = incr.var(0);
    const ox = x.watch().observe();
    const oy = y.watch().observe();
    ox.onUpdate((u) => {
      if (u.type !== "invalidated") y.set(u.type === "initialized" ? u.value : u.newValue);
    });
    incr.stabilize();
    expect(oy.value).toBe(0);
    incr.stabilize();
    expect(oy.value).toBe(1);
  });

  test("a handler registered by another handler waits for the next stabilization", () => {
    const incr = new State();
    const a = incr.var(1);
    const b = incr.var(1);
    a.watch().observe();
    b.watch().observe();
    const late: string[] = [];
    let registered = false;
    // Whichever node is handled first registers a handler on the other, which is still
    // waiting to be handled in this same stabilization.
    a.watch().onUpdate(() => {
      if (!registered) b.watch().onUpdate((u) => late.push(`b:${u.type}`));
      registered = true;
    });
    b.watch().onUpdate(() => {
      if (!registered) a.watch().onUpdate((u) => late.push(`a:${u.type}`));
      registered = true;
    });
    incr.stabilize();
    expect(registered).toBe(true);
    expect(late).toEqual([]);
    incr.stabilize();
    expect(late).toHaveLength(1);
    expect(late[0]).toMatch(/^[ab]:necessary$/);
  });

  test("a handler that disallows its own observer stops that observer's other handlers", () => {
    const incr = new State();
    const x = incr.var(1);
    const o = x.watch().observe();
    const ran: string[] = [];
    o.onUpdate(() => ran.push("first-registered"));
    o.onUpdate(() => {
      ran.push("last-registered");
      o.disallowFutureUse();
    });
    incr.stabilize();
    // Handlers run most recently registered first, as in OCaml.
    expect(ran).toEqual(["last-registered"]);
  });
});

describe("scale", () => {
  test("a 200,000-node chain does not overflow the stack", () => {
    const incr = new State();
    const x = incr.var(0);
    let node: Node<number> = x.watch();
    const depth = 200_000;
    for (let i = 0; i < depth; i++) node = node.map((v) => v + 1);
    const o = node.observe();
    incr.stabilize();
    expect(o.value).toBe(depth);
    expect(node.height).toBe(depth);
    x.set(1);
    incr.stabilize();
    expect(o.value).toBe(depth + 1);
    o.disallowFutureUse();
    incr.stabilize();
    expect(x.watch().isNecessary()).toBe(false);
  });
});

describe("randomized against from-scratch evaluation", () => {
  // A small deterministic PRNG so that failures reproduce.
  function rng(seed: number) {
    let s = seed >>> 0;
    return () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 0x100000000;
    };
  }

  for (const seed of [1, 2, 3, 4, 5]) {
    test(`seed ${seed}`, () => {
      const rand = rng(seed);
      const pick = (n: number) => Math.floor(rand() * n);
      const incr = new State();

      const numVars = 8;
      const vars = Array.from({ length: numVars }, () => incr.var(pick(10)));
      // [spec[i]] recomputes node i from scratch given the current var values.
      const nodes: Node<number>[] = vars.map((v) => v.watch());
      const spec: (() => number)[] = vars.map((v) => () => v.value);
      const calls: number[] = new Array(numVars).fill(0);

      for (let i = numVars; i < 60; i++) {
        const arity = 1 + pick(3);
        const inputs = Array.from({ length: arity }, () => pick(i));
        // [% m] with a small modulus makes cutoffs frequent.
        const m = 2 + pick(5);
        const f = (...xs: number[]) => xs.reduce((a, b) => a + b, i) % m;
        const index = i;
        calls.push(0);
        nodes.push(
          incr.mapN(
            inputs.map((j) => nodes[j]),
            (...xs: number[]) => {
              calls[index]++;
              return f(...xs);
            },
          ),
        );
        spec.push(() => f(...inputs.map((j) => spec[j]())));
      }

      const observers = new Map<number, ReturnType<Node<number>["observe"]>>();
      for (let step = 0; step < 200; step++) {
        const action = pick(10);
        if (action < 5) {
          vars[pick(numVars)].set(pick(10));
        } else if (action < 8) {
          const i = pick(nodes.length);
          if (!observers.has(i)) observers.set(i, nodes[i].observe());
        } else if (observers.size > 0) {
          const keys = [...observers.keys()];
          const i = keys[pick(keys.length)];
          observers.get(i)!.disallowFutureUse();
          observers.delete(i);
        }
        const callsBefore = [...calls];
        incr.stabilize();
        incr.invariant();
        for (const [i, o] of observers) expect(o.value).toBe(spec[i]());
        // No node function runs more than once per stabilization.
        calls.forEach((c, i) => expect(c - callsBefore[i]).toBeLessThanOrEqual(1));
      }
    });
  }
});

describe("stabilizeAsync", () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  test("async nodes at the same height run concurrently", async () => {
    const incr = new State();
    const inputs = [1, 2, 3, 4].map((v) => incr.var(v));
    let inFlight = 0;
    let maxInFlight = 0;
    const slow = inputs.map((v) =>
      v.watch().mapAsync(async (x) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await sleep(10);
        inFlight--;
        return x * 10;
      }),
    );
    const o = incr.all(slow).observe();
    await incr.stabilizeAsync();
    expect(o.value).toEqual([10, 20, 30, 40]);
    expect(maxInFlight).toBe(4);
    incr.invariant();

    // Only the changed input's async node runs again.
    maxInFlight = 0;
    inputs[2].set(7);
    await incr.stabilizeAsync();
    expect(o.value).toEqual([10, 20, 70, 40]);
    expect(maxInFlight).toBe(1);
  });

  test("an upstream cutoff avoids the expensive async call", async () => {
    const incr = new State();
    const news = incr.var("Fed  raises rates.");
    const normalized = news.watch().map((text) => text.toLowerCase().replace(/\W+/g, " ").trim());
    const llm = counted(async (text: string) => `summary(${text})`);
    const o = normalized.mapAsync(llm).observe();
    await incr.stabilizeAsync();
    expect(o.value).toBe("summary(fed raises rates)");

    news.set("Fed raises rates!"); // cosmetic edit
    await incr.stabilizeAsync();
    expect(llm.calls).toBe(1);

    news.set("Fed cuts rates");
    await incr.stabilizeAsync();
    expect(llm.calls).toBe(2);
    expect(o.value).toBe("summary(fed cuts rates)");
  });

  test("a sync node downstream of an async node sees its result", async () => {
    const incr = new State();
    const x = incr.var(1);
    const a = x.watch().mapAsync(async (v) => v + 1);
    const b = a.map((v) => v * 2);
    const c = incr.map2(b, x.watch(), (p, q) => p + q);
    const o = c.observe();
    await incr.stabilizeAsync();
    expect(o.value).toBe(5);
    x.set(10);
    await incr.stabilizeAsync();
    expect(o.value).toBe(32);
    incr.invariant();
  });

  test("a Var.set that lands while awaiting is deferred to the next stabilization", async () => {
    const incr = new State();
    const x = incr.var(1);
    const o = x
      .watch()
      .mapAsync(async (v) => {
        await sleep(10);
        return v;
      })
      .observe();
    const done = incr.stabilizeAsync();
    x.set(2);
    await done;
    expect(o.value).toBe(1);
    await incr.stabilizeAsync();
    expect(o.value).toBe(2);
  });

  test("overlapping stabilizations are rejected", async () => {
    const incr = new State();
    incr
      .const(1)
      .mapAsync(async (v) => {
        await sleep(5);
        return v;
      })
      .observe();
    const first = incr.stabilizeAsync();
    await expect(incr.stabilizeAsync()).rejects.toThrow(/during stabilization/);
    await first;
  });

  test("a rejected async node leaves the state unusable", async () => {
    const incr = new State();
    incr
      .const(1)
      .mapAsync(async () => {
        throw new Error("api down");
      })
      .observe();
    await expect(incr.stabilizeAsync()).rejects.toThrow("api down");
    await expect(incr.stabilizeAsync()).rejects.toThrow(/previously raised/);
  });

  test("plain stabilize refuses a graph with an async node", () => {
    const incr = new State();
    incr
      .const(1)
      .mapAsync(async (v) => v)
      .observe();
    expect(() => incr.stabilize()).toThrow(/stabilizeAsync/);
  });
});
