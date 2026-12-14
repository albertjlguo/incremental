// Port of [src/recompute_heap.ml].
//
// The recompute heap holds the nodes that need to be computed, bucketed by height. Each
// bucket is an intrusive doubly-linked list threaded through the nodes, so [add],
// [remove] and [removeMin] are all O(1). Because a parent's height is strictly greater
// than its children's, taking nodes in increasing height order guarantees that every
// child is up to date before its parent runs.

import type { Node } from "./node.ts";

type AnyNode = Node<any>;

export class RecomputeHeap {
  length = 0;
  /** No bucket below this index is non-empty. */
  heightLowerBound = 0;
  private nodesByHeight: (AnyNode | null)[] = [];

  isEmpty(): boolean {
    return this.length === 0;
  }

  private link(node: AnyNode): void {
    const height = node.height;
    while (this.nodesByHeight.length <= height) this.nodesByHeight.push(null);
    node.heightInRecomputeHeap = height;
    const next = this.nodesByHeight[height];
    node.nextInRecomputeHeap = next;
    if (next !== null) next.prevInRecomputeHeap = node;
    this.nodesByHeight[height] = node;
  }

  private unlink(node: AnyNode): void {
    const prev = node.prevInRecomputeHeap;
    const next = node.nextInRecomputeHeap;
    if (this.nodesByHeight[node.heightInRecomputeHeap] === node) {
      this.nodesByHeight[node.heightInRecomputeHeap] = next;
    }
    if (next !== null) next.prevInRecomputeHeap = prev;
    if (prev !== null) prev.nextInRecomputeHeap = next;
    node.prevInRecomputeHeap = null;
  }

  add(node: AnyNode): void {
    if (node.isInRecomputeHeap()) {
      throw new Error(`incorrect attempt to add node ${node.id} to recompute heap`);
    }
    if (node.height < this.heightLowerBound) this.heightLowerBound = node.height;
    this.link(node);
    this.length++;
  }

  remove(node: AnyNode): void {
    if (!node.isInRecomputeHeap()) {
      throw new Error(`incorrect remove of node ${node.id} from recompute heap`);
    }
    this.unlink(node);
    node.nextInRecomputeHeap = null;
    node.heightInRecomputeHeap = -1;
    this.length--;
  }

  /** Moves [node], whose height was just raised, to the bucket for its new height. */
  increaseHeight(node: AnyNode): void {
    this.unlink(node);
    this.link(node);
  }

  /** The height of the lowest node in the heap, or [Infinity] if the heap is empty. */
  minHeight(): number {
    if (this.length === 0) {
      this.heightLowerBound = this.nodesByHeight.length;
      return Infinity;
    }
    while (this.nodesByHeight[this.heightLowerBound] === null) this.heightLowerBound++;
    return this.heightLowerBound;
  }

  removeMin(): AnyNode {
    if (this.length === 0) throw new Error("RecomputeHeap.removeMin on empty heap");
    let node = this.nodesByHeight[this.heightLowerBound] ?? null;
    while (node === null) {
      this.heightLowerBound++;
      if (this.heightLowerBound >= this.nodesByHeight.length) {
        throw new Error("RecomputeHeap.removeMin unexpectedly reached end of heap");
      }
      node = this.nodesByHeight[this.heightLowerBound];
    }
    node.heightInRecomputeHeap = -1;
    this.length--;
    const next = node.nextInRecomputeHeap;
    this.nodesByHeight[this.heightLowerBound] = next;
    if (next !== null) next.prevInRecomputeHeap = null;
    node.nextInRecomputeHeap = null;
    return node;
  }

  /** Calls [f] on every node in the heap. For invariant checking only. */
  forEach(f: (node: AnyNode, bucketHeight: number) => void): void {
    this.nodesByHeight.forEach((head, height) => {
      for (let n = head; n !== null; n = n.nextInRecomputeHeap) f(n, height);
    });
  }
}
