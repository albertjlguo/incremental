# incremental-ts

A TypeScript port of the core of [Incremental](../README.org). It lives beside the OCaml
sources so the two can be read side by side; each file names the OCaml file it ports.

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
| `recompute_heap.ml` | `src/recompute-heap.ts` |
| `cutoff.ml` | `src/cutoff.ts` |
| `node.ml`, `kind.ml`, `on_update_handler.ml` | `src/node.ts` |
| `internal_observer.ml`, `observer.ml` | `src/observer.ts` |
| `state.ml` (core) | `src/state.ts` |

`Var`, `const`, `map` / `map2` / `map3` / `mapN`, `both`, `all`, observers, on-update
handlers, cutoffs, necessary tracking and `stabilize`.

## What is different

- **No `bind`, `if_`, `join`, `freeze`, time nodes or Expert nodes yet.** Without `bind`
  the graph's shape is fixed once built, so there are no scopes, no invalidation and no
  adjust-heights heap.
- **No recursion in the core.** Making nodes necessary or unnecessary uses explicit
  stacks, and a changed node always queues its parents on the recompute heap rather than
  recomputing a lone parent directly. Results are the same; deep graphs cannot overflow
  the JS stack.
- **No GC finalizers.** An observer stays in effect until `disallowFutureUse()`.
- **The default cutoff is `Object.is`**, so `NaN` cuts off against `NaN`.
- **`mapAsync` and `stabilizeAsync` are additions.** Nodes at the same height cannot
  depend on each other, so the async ones are started together and awaited together
  before moving to the next height.

## Running the tests

```sh
bun test
bun run typecheck
```
