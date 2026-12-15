// Port of [src/node_to_dot.ml]: renders part of the graph in Graphviz dot format.

import type { Node } from "./node.ts";

type AnyNode = Node<any>;

const escape = (s: string) => s.replace(/[\\"{}|<>]/g, (c) => `\\${c}`);

/**
 * Renders [nodes] and everything they depend on. Solid edges point from a child to the
 * parent that reads it. With [emitBindEdges], dashed edges point from a bind's lhs-change
 * node to the nodes created on its right-hand side.
 */
export function saveDot(nodes: readonly AnyNode[], options: { emitBindEdges?: boolean } = {}): string {
  const emitBindEdges = options.emitBindEdges ?? true;
  const name = (node: AnyNode) => `n${node.id}`;
  const lines: string[] = ["digraph G {", "  rankdir = BT"];
  const seen = new Set<AnyNode>();
  const bindEdges: [from: AnyNode, to: AnyNode][] = [];
  const stack = [...nodes];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);
    const fields = [name(node), node.kind.type, `height=${node.height}`];
    if (node.userInfo !== undefined) fields.push(node.userInfo);
    lines.push(`  ${name(node)} [shape=Mrecord label="{${fields.map(escape).join("|")}}"]`);
    for (const child of node.children()) {
      lines.push(`  ${name(child)} -> ${name(node)}`);
      stack.push(child);
    }
    if (node.kind.type === "bindLhsChange") {
      for (let r = node.kind.bind.allNodesCreatedOnRhs; r !== null; r = r.nextNodeInSameScope) {
        bindEdges.push([node, r]);
      }
    }
  }
  if (emitBindEdges) {
    for (const [from, to] of bindEdges) {
      if (seen.has(to)) lines.push(`  ${name(from)} -> ${name(to)} [style=dashed]`);
    }
  }
  lines.push("}");
  return lines.join("\n") + "\n";
}
