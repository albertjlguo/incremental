// Port of [src/adjust_heights_heap.ml].
//
// When [bind], [if_] or [join] adds an edge from a child to a parent that is not already
// strictly above it, the parent and, transitively, its ancestors must be raised. This
// heap visits the affected nodes in increasing order of their height before adjustment,
// so each node is raised once. Reaching the original child again means the new edge
// closed a cycle.

import type { Node } from "./node.ts";
import type { RecomputeHeap } from "./recompute-heap.ts";

type AnyNode = Node<any>;

export class AdjustHeightsHeap {
  length = 0;
  private heightLowerBound = 0;
  maxHeightSeen = 0;
  private nodesByHeight: (AnyNode | null)[] = [];

  constructor(public maxHeightAllowed: number) {}

  setMaxHeightAllowed(maxHeightAllowed: number): void {
    if (maxHeightAllowed < this.maxHeightSeen) {
      throw new Error(
        `cannot set maxHeightAllowed (${maxHeightAllowed}) less than the max height already seen (${this.maxHeightSeen})`,
      );
    }
    this.maxHeightAllowed = maxHeightAllowed;
  }

  private addUnlessMem(node: AnyNode): void {
    if (node.heightInAdjustHeightsHeap !== -1) return;
    const height = node.height;
    while (this.nodesByHeight.length <= height) this.nodesByHeight.push(null);
    node.heightInAdjustHeightsHeap = height;
    this.length++;
    node.nextInAdjustHeightsHeap = this.nodesByHeight[height];
    this.nodesByHeight[height] = node;
  }

  private removeMin(): AnyNode {
    let height = this.heightLowerBound;
    while (this.nodesByHeight[height] == null) height++;
    this.heightLowerBound = height;
    const node = this.nodesByHeight[height]!;
    node.heightInAdjustHeightsHeap = -1;
    this.length--;
    this.nodesByHeight[height] = node.nextInAdjustHeightsHeap;
    node.nextInAdjustHeightsHeap = null;
    return node;
  }

  /** All height changes of necessary nodes go through here. */
  setHeight(node: AnyNode, height: number): void {
    if (height > this.maxHeightSeen) {
      this.maxHeightSeen = height;
      if (height > this.maxHeightAllowed) {
        throw new Error(
          `node with too large height: ${height} (max allowed ${this.maxHeightAllowed})`,
        );
      }
    }
    node.height = height;
  }

  private ensureHeightRequirement(
    originalChild: AnyNode,
    originalParent: AnyNode,
    child: AnyNode,
    parent: AnyNode,
  ): void {
    if (parent === originalChild) {
      throw new Error(
        `adding edge made graph cyclic (child node ${originalChild.id}, parent node ${originalParent.id})`,
      );
    }
    if (child.height >= parent.height) {
      // [parent] goes in the heap with its height before adjustment.
      this.addUnlessMem(parent);
      this.setHeight(parent, child.height + 1);
    }
  }

  adjustHeights(recomputeHeap: RecomputeHeap, originalChild: AnyNode, originalParent: AnyNode): void {
    this.heightLowerBound = originalParent.height;
    this.ensureHeightRequirement(originalChild, originalParent, originalChild, originalParent);
    try {
      while (this.length > 0) {
        const child = this.removeMin();
        if (child.isInRecomputeHeap()) recomputeHeap.increaseHeight(child);
        for (const parent of child.parents) {
          this.ensureHeightRequirement(originalChild, originalParent, child, parent);
        }
        // Nodes created on a bind's right-hand side must stay above its lhs-change node.
        if (child.kind.type === "bindLhsChange") {
          let r = child.kind.bind.allNodesCreatedOnRhs;
          while (r !== null) {
            const nodeOnRhs = r;
            r = nodeOnRhs.nextNodeInSameScope;
            if (nodeOnRhs.isNecessary()) {
              this.ensureHeightRequirement(originalChild, originalParent, child, nodeOnRhs);
            }
          }
        }
      }
    } finally {
      // On a cycle error, leave the heap empty rather than half-drained.
      while (this.length > 0) this.removeMin();
    }
  }
}
