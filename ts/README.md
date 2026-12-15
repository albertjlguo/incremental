# incremental-ts

A TypeScript port of [Incremental](../README.org). It lives beside the OCaml sources so
the two can be read side by side; each file names the OCaml file it ports.

```ts
import { State } from "./src/index.ts";

const incr = new State();
const price = incr.var(100);
const qty = incr.var(3);
const total = incr.map2(price.watch(), qty.watch(), (p, q) => p * q);
const o = total.observe();

incr.stabilize();
o.value; // 300

price.set(110);
incr.stabilize(); // recomputes only [total]
o.value; // 330
```

## What is ported

| OCaml | Here |
|---|---|
| `state.ml` | `src/state.ts` |
| `types.ml`, `node.ml`, `kind.ml`, `scope.ml`, `on_update_handler.ml` | `src/node.ts` |
| `recompute_heap.ml` | `src/recompute-heap.ts` |
| `adjust_heights_heap.ml` | `src/adjust-heights-heap.ts` |
| `internal_observer.ml`, `observer.ml` | `src/observer.ts` |
| `cutoff.ml` | `src/cutoff.ts` |
| `expert.ml`, `unordered_array_fold.ml`, `array_fold.ml`, `step_function_node.ml` | `src/kinds.ts` |
| `expert1.ml` | `src/expert.ts` |
| `reduce_balanced.ml` (and Core's `Balanced_reducer`) | `src/state.ts`, `src/balanced-reducer.ts` |
| `step_function/` | `src/step-function.ts` |
| Core's `Timing_wheel` (as used for alarms) | `src/alarm-heap.ts` |
| `node_to_dot.ml` | `src/dot.ts` |

By feature:

- **Core**: `var`, `const`, `map` / `map2` / `map3` / `mapN`, `both`, `all`, observers,
  on-update handlers, cutoffs, necessary tracking, `stabilize`, `doOneStepOfStabilize`.
- **Dynamic graphs**: `bind` / `bind2` / `bind3` / `bindN`, `if`, `join`, with scopes,
  invalidation, height adjustment and cycle detection. `withinScope`, `currentScope`,
  `lazyFromFun`, `memoizeFun`, `memoizeFunByKey` and the weak variants.
- **Folds**: `arrayFold`, `unorderedArrayFold`, `optUnorderedArrayFold`, `sum`, `optSum`,
  `sumInt`, `sumFloat`, `exists`, `forAll`, `atLeastKOf`, `reduceBalanced`.
- **Other nodes**: `freeze`, `dependOn`, `necessaryIfAlive`.
- **Time**: `createClock`, `advanceClock`, `at`, `after`, `atIntervals`, `snapshot`,
  `stepFunction`, `incrementalStepFunction`.
- **Expert nodes**: nodes whose dependencies are added and removed by hand.
- **Introspection**: counters, `stats`, `nodeValue`, `invariant`, `saveDot`.

## What is different

- **No recursion in the core.** Making nodes necessary or unnecessary uses explicit
  stacks, and a changed node always queues its parents on the recompute heap rather than
  recomputing a lone parent directly. Values are the same; deep graphs cannot overflow
  the JS stack. The two "recomputed directly" counters therefore do not exist.
- **No height limit by default** (OCaml: 128). The heaps grow on demand. Cycles are still
  detected. `new State({ maxHeightAllowed })` or `setMaxHeightAllowed` sets a limit.
- **Time is a plain number**, in whatever unit you choose, and alarms live in a binary
  heap rather than a timing wheel. There is no alarm precision: an alarm fires on the
  first `advanceClock` at or past its time.
- **The default cutoff is `Object.is`**, so `NaN` cuts off against `NaN`.
- **`null` stands in for `None`** in `optSum` and `optUnorderedArrayFold`.
- **Observer finalization uses `FinalizationRegistry`**, so it happens whenever the JS
  engine gets to it. Call `disallowFutureUse()` when timing matters, or pass
  `{ shouldFinalize: false }`.
- **`mapAsync` and `stabilizeAsync` are additions.** Nodes at the same height cannot
  depend on each other, so the async ones are started together and awaited together
  before moving on. They work with `bind`, `if` and `join`.

## What is not ported

- `Let_syntax` and s-expression printing, which have no TypeScript counterpart.
- The debug build's extra assertions about which node is currently running (used to
  police calls into expert nodes).
- The separate `incremental.memoize` and `incremental.skeleton` libraries, and
  `For_analyzer`.

## Tests

```sh
bun test
bun run typecheck
```

- `test/ocaml-parity.test.ts` transcribes tests from `test/test_incremental.ml`,
  including the outputs its expect-tests record.
- `test/random.test.ts` builds random graphs mixing every structural kind of node, drives
  them with random changes, and after each stabilization compares every observer with a
  from-scratch evaluation and checks the engine's structural invariants.
- The remaining files cover each feature directly.
