// The alarms of one clock, as a binary min-heap on the time they are due. Stands in for
// the timing wheel the OCaml version uses. Each alarm records its own position, so that
// an alarm can be cancelled in O(log n) when its node is invalidated.

import type { Alarm, AlarmAction } from "./node.ts";

export class AlarmHeap {
  private readonly alarms: Alarm[] = [];

  get length(): number {
    return this.alarms.length;
  }

  add(at: number, action: AlarmAction): Alarm {
    const alarm: Alarm = { at, action, heapIndex: this.alarms.length };
    this.alarms.push(alarm);
    this.siftUp(alarm.heapIndex);
    return alarm;
  }

  /** Does nothing if [alarm] is [null] or is not currently scheduled. */
  remove(alarm: Alarm | null): void {
    if (alarm === null || alarm.heapIndex < 0) return;
    const index = alarm.heapIndex;
    const last = this.alarms.pop()!;
    alarm.heapIndex = -1;
    if (last !== alarm) {
      this.alarms[index] = last;
      last.heapIndex = index;
      this.siftUp(index);
      this.siftDown(last.heapIndex);
    }
  }

  /** Removes and returns every alarm due at or before [to], earliest first. */
  popDue(to: number): Alarm[] {
    const due: Alarm[] = [];
    while (this.alarms.length > 0 && this.alarms[0].at <= to) {
      const alarm = this.alarms[0];
      this.remove(alarm);
      due.push(alarm);
    }
    return due;
  }

  private siftUp(start: number): void {
    let i = start;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.alarms[parent].at <= this.alarms[i].at) break;
      this.swap(i, parent);
      i = parent;
    }
  }

  private siftDown(start: number): void {
    const alarms = this.alarms;
    let i = start;
    for (;;) {
      const left = 2 * i + 1;
      const right = left + 1;
      let smallest = i;
      if (left < alarms.length && alarms[left].at < alarms[smallest].at) smallest = left;
      if (right < alarms.length && alarms[right].at < alarms[smallest].at) smallest = right;
      if (smallest === i) return;
      this.swap(i, smallest);
      i = smallest;
    }
  }

  private swap(i: number, j: number): void {
    const a = this.alarms[i];
    const b = this.alarms[j];
    this.alarms[i] = b;
    this.alarms[j] = a;
    b.heapIndex = i;
    a.heapIndex = j;
  }
}
