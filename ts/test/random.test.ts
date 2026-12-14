// Randomized tests of dynamic graphs. A random graph mixing every structural kind of node
// is built once, then driven by random var sets and random observing and unobserving.
// After every stabilization, each observer is compared against a from-scratch evaluation
// of the same expression, and the engine's structural invariants are checked.

import { describe, expect, test } from "bun:test";
import { State, type Node, type Observer } from "../src/index.ts";

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

type Spec = (cache: Map<number, number>) => number;

interface Graph {
  incr: State;
  vars: ReturnType<State["var"]>[];
  nodes: Node<number>[];
  /** [calls[i]] counts runs of the user function of node i, where it has exactly one. */
  calls: number[];
  spec: (i: number, cache: Map<number, number>) => number;
}

function buildGraph(seed: number, options: { async: boolean; invalidateRhs: boolean }): Graph {
  const rand = rng(seed);
  const pick = (n: number) => Math.floor(rand() * n);
  const incr = new State({ bindLhsChangeShouldInvalidateRhs: options.invalidateRhs });
  const numVars = 8;
  const size = 70;
  const vars = Array.from({ length: numVars }, () => incr.var(pick(10)));
  const nodes: Node<number>[] = vars.map((v) => v.watch());
  const specs: Spec[] = vars.map((v) => () => v.value as number);
  const calls: number[] = new Array(size).fill(0);
  const spec = (i: number, cache: Map<number, number>): number => {
    const cached = cache.get(i);
    if (cached !== undefined) return cached;
    const value = specs[i](cache);
    cache.set(i, value);
    return value;
  };

  for (let i = numVars; i < size; i++) {
    const below = () => pick(i);
    const m = 2 + pick(6);
    const kind = pick(12);
    if (kind <= 3) {
      // map over 1 to 3 inputs, sometimes async
      const inputs = Array.from({ length: 1 + pick(3) }, below);
      const f = (...xs: number[]) => xs.reduce((a, b) => a + b, i) % m;
      const children = inputs.map((j) => nodes[j]);
      if (options.async && pick(3) === 0) {
        const delay = pick(2);
        nodes.push(
          incr.mapAsync(children, async (...xs: number[]) => {
            calls[i]++;
            if (delay > 0) await new Promise((resolve) => setTimeout(resolve, 0));
            return f(...xs);
          }),
        );
      } else {
        nodes.push(
          incr.mapN(children, (...xs: number[]) => {
            calls[i]++;
            return f(...xs);
          }),
        );
      }
      specs.push((c) => f(...inputs.map((j) => spec(j, c))));
    } else if (kind <= 5) {
      // bind returning one of several existing nodes
      const lhs = below();
      const targets = Array.from({ length: 2 + pick(3) }, below);
      nodes.push(incr.bind(nodes[lhs], (v) => nodes[targets[v % targets.length]]));
      specs.push((c) => spec(targets[spec(lhs, c) % targets.length], c));
    } else if (kind === 6) {
      // bind creating a fresh node on its rhs each time
      const lhs = below();
      const target = below();
      nodes.push(incr.bind(nodes[lhs], (v) => incr.map(nodes[target], (x) => (x + v) % m)));
      specs.push((c) => (spec(target, c) + spec(lhs, c)) % m);
    } else if (kind === 7) {
      // bind whose rhs itself contains a bind, a const and a fold
      const lhs = below();
      const t1 = below();
      const t2 = below();
      nodes.push(
        incr.bind(nodes[lhs], (v) => {
          const inner = incr.map(nodes[t1], (x) => (x + v) % 3);
          return incr.bind(inner, (w) =>
            incr.sumInt([nodes[t2], incr.const(w), incr.map(nodes[t1], (x) => x % 2)]),
          );
        }),
      );
      specs.push((c) => {
        const w = (spec(t1, c) + spec(lhs, c)) % 3;
        return spec(t2, c) + w + (spec(t1, c) % 2);
      });
    } else if (kind === 8) {
      const t = below();
      const a = below();
      const b = below();
      const test_ = incr.map(nodes[t], (x) => x % 2 === 0);
      nodes.push(incr.if(test_, nodes[a], nodes[b]));
      specs.push((c) => (spec(t, c) % 2 === 0 ? spec(a, c) : spec(b, c)));
    } else if (kind === 9) {
      const lhs = below();
      const targets = Array.from({ length: 2 + pick(3) }, below);
      nodes.push(incr.join(incr.map(nodes[lhs], (v) => nodes[targets[v % targets.length]])));
      specs.push((c) => spec(targets[spec(lhs, c) % targets.length], c));
    } else if (kind === 10) {
      // one of the folds over several inputs
      const inputs = Array.from({ length: 1 + pick(5) }, below);
      const children = inputs.map((j) => nodes[j]);
      const which = pick(4);
      if (which === 0) {
        nodes.push(incr.sumInt(children));
      } else if (which === 1) {
        nodes.push(incr.arrayFold(children, 0, (acc, x) => acc + x));
      } else if (which === 2) {
        nodes.push(
          incr.unorderedArrayFold(children, {
            init: 0,
            f: (acc, x) => acc + x,
            update: { type: "update", update: (acc, o, n) => acc - o + n },
            fullComputeEveryNChanges: 1 + pick(4),
          }),
        );
      } else {
        nodes.push(incr.reduceBalanced(children, (x) => x, (a, b) => a + b)!);
      }
      specs.push((c) => inputs.reduce((acc, j) => acc + spec(j, c), 0));
    } else {
      const a = below();
      const b = below();
      nodes.push(incr.dependOn(nodes[a], nodes[b]));
      specs.push((c) => spec(a, c));
    }
  }
  return { incr, vars, nodes, calls, spec };
}

async function drive(
  graph: Graph,
  seed: number,
  steps: number,
  stabilize: (incr: State) => void | Promise<void>,
) {
  const rand = rng(seed * 7919 + 1);
  const pick = (n: number) => Math.floor(rand() * n);
  const { incr, vars, nodes, calls, spec } = graph;
  const observers = new Map<number, Observer<number>>();
  for (let step = 0; step < steps; step++) {
    const numActions = 1 + pick(3);
    for (let a = 0; a < numActions; a++) {
      const action = pick(10);
      if (action < 5) {
        vars[pick(vars.length)].set(pick(10));
      } else if (action < 8) {
        const i = pick(nodes.length);
        if (!observers.has(i)) observers.set(i, nodes[i].observe({ shouldFinalize: false }));
      } else if (observers.size > 0) {
        const keys = [...observers.keys()];
        const i = keys[pick(keys.length)];
        observers.get(i)!.disallowFutureUse();
        observers.delete(i);
      }
    }
    const callsBefore = [...calls];
    await stabilize(incr);
    incr.invariant();
    const cache = new Map<number, number>();
    for (const [i, o] of observers) {
      if (o.value !== spec(i, cache)) {
        throw new Error(`step ${step}: node ${i} is ${o.value}, expected ${spec(i, cache)}`);
      }
    }
    calls.forEach((c, i) => {
      if (c - callsBefore[i] > 1) throw new Error(`step ${step}: node ${i} ran ${c - callsBefore[i]} times`);
    });
  }
  // Releasing every observer must leave nothing necessary and nothing queued.
  for (const o of observers.values()) o.disallowFutureUse();
  await stabilize(incr);
  incr.invariant();
  expect(incr.numActiveObservers).toBe(0);
  expect(incr.recomputeHeapLength).toBe(0);
  // Freeze-like nodes are absent from this graph, so every node must be unnecessary.
  expect(nodes.filter((n) => n.isNecessary())).toHaveLength(0);
}

describe("random dynamic graphs against from-scratch evaluation", () => {
  for (let seed = 1; seed <= 40; seed++) {
    test(`sync, seed ${seed}`, async () => {
      await drive(buildGraph(seed, { async: false, invalidateRhs: true }), seed, 150, (incr) =>
        incr.stabilize(),
      );
    });
  }

  for (let seed = 101; seed <= 115; seed++) {
    test(`sync, rescoping instead of invalidating, seed ${seed}`, async () => {
      await drive(buildGraph(seed, { async: false, invalidateRhs: false }), seed, 150, (incr) =>
        incr.stabilize(),
      );
    });
  }

  for (let seed = 201; seed <= 215; seed++) {
    test(`stepwise, seed ${seed}`, async () => {
      await drive(buildGraph(seed, { async: false, invalidateRhs: true }), seed, 100, (incr) => {
        while (incr.doOneStepOfStabilize() !== "done");
      });
    });
  }

  for (let seed = 301; seed <= 320; seed++) {
    test(`async, seed ${seed}`, async () => {
      await drive(buildGraph(seed, { async: true, invalidateRhs: true }), seed, 80, (incr) =>
        incr.stabilizeAsync(),
      );
    });
  }
});
