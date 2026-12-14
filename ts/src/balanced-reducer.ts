// Stand-in for Core's [Balanced_reducer], used by [reduceBalanced].
//
// Holds [len] values at the leaves of a balanced binary tree and the reduction of each
// subtree at the internal nodes. Setting a leaf dirties only its ancestors, so recomputing
// the total costs O(log len) calls to [reduce] per changed leaf. Order is preserved, so
// [reduce] must be associative but need not be commutative.

export class BalancedReducer<A> {
  private readonly size: number;
  /** Heap layout: node [i] has children [2i] and [2i+1]; leaves start at [size]. */
  private readonly values: (A | undefined)[];
  private readonly present: boolean[];
  private readonly dirty: boolean[];
  /** Leaves that have never been set. [compute] requires this to be zero. */
  private numUnset: number;

  constructor(
    private readonly len: number,
    private readonly reduce: (a: A, b: A) => A,
  ) {
    if (len < 1) throw new Error("BalancedReducer requires a positive length");
    let size = 1;
    while (size < len) size *= 2;
    this.size = size;
    this.numUnset = len;
    this.values = new Array(2 * size).fill(undefined);
    this.present = new Array(2 * size).fill(false);
    this.dirty = new Array(2 * size).fill(false);
  }

  set(index: number, value: A): void {
    if (index < 0 || index >= this.len) throw new Error("BalancedReducer.set: index out of range");
    let i = this.size + index;
    this.values[i] = value;
    if (!this.present[i]) this.numUnset--;
    this.present[i] = true;
    // If a node is dirty then so are all its ancestors, so we can stop at the first one.
    for (i = i >> 1; i >= 1 && !this.dirty[i]; i = i >> 1) this.dirty[i] = true;
  }

  private computeAt(i: number): void {
    if (i >= this.size || !this.dirty[i]) return;
    const left = 2 * i;
    const right = left + 1;
    this.computeAt(left);
    this.computeAt(right);
    this.dirty[i] = false;
    if (this.present[left] && this.present[right]) {
      this.values[i] = this.reduce(this.values[left] as A, this.values[right] as A);
      this.present[i] = true;
    } else if (this.present[left]) {
      this.values[i] = this.values[left];
      this.present[i] = true;
    } else {
      // Leaves are filled left to right, so a missing left subtree means both are empty.
      this.present[i] = false;
    }
  }

  compute(): A {
    if (this.numUnset > 0) {
      throw new Error(`BalancedReducer.compute: ${this.numUnset} leaves have not been set`);
    }
    this.computeAt(1);
    return this.values[1] as A;
  }
}
