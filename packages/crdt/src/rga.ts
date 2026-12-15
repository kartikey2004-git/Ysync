import { compareOpId, opIdToString, type OpId } from "./opId.js";
import type { FormatMark, FormatPatch, RgaNode } from "./node.js";
import type { DeleteOp, FormatOp, InsertOp, Op } from "./op.js";

export interface RgaSnapshotNode {
  id: OpId;
  originId: OpId | null;
  value: string | null;
  tombstone: boolean;
  attrs?: FormatMark;
  formatClock?: Record<string, OpId>;
}

export interface DeltaOp {
  insert: string;
  attributes?: FormatMark;
}
function defaultReplicaId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }

  return Math.random().toString(36).slice(2);
}
export class Rga {
  readonly replicaId: string;
  private head: RgaNode | null = null;
  private readonly nodesById = new Map<string, RgaNode>();
  private readonly pending = new Map<string, Op[]>();
  private counter = 0;

  constructor(replicaId: string = defaultReplicaId()) {
    this.replicaId = replicaId;
  }

  localInsert(index: number, value: string, attrs?: FormatMark): InsertOp {
    const anchor = this.findNodeAtPosition(index - 1);

    const op: InsertOp = {
      type: "insert",
      id: this.nextId(),
      originId: anchor ? anchor.id : null,
      value,
      attrs,
    };

    this.integrate(anchor, op);

    return op;
  }
  localDelete(index: number): DeleteOp {
    const node = this.findNodeAtPosition(index);

    if (node === null) {
      throw new Error(`no node at index ${index}`);
    }

    node.tombstone = true;

    return { type: "delete", targetId: node.id };
  }
  apply(op: Op): void {
    const queue: Op[] = [op];

    while (queue.length > 0) {
      const current = queue.shift() as Op;

      if (current.type === "insert") {
        const idKey = opIdToString(current.id);

        if (this.nodesById.has(idKey)) continue;
        const originKey = current.originId
          ? opIdToString(current.originId)
          : null;

        if (originKey !== null && !this.nodesById.has(originKey)) {
          this.bufferOn(originKey, current);
          continue;
        }

        const anchor =
          originKey !== null
            ? (this.nodesById.get(originKey) as RgaNode)
            : null;
        this.integrate(anchor, current);

        this.counter = Math.max(this.counter, current.id.counter);
        queue.push(...this.takeBuffered(idKey));
      } else if (current.type === "delete") {
        const targetKey = opIdToString(current.targetId);

        const target = this.nodesById.get(targetKey);

        if (target === undefined) {
          this.bufferOn(targetKey, current);
          continue;
        }

        target.tombstone = true;
      } else {
        const targetKey = opIdToString(current.targetId);

        const target = this.nodesById.get(targetKey);

        if (target === undefined) {
          this.bufferOn(targetKey, current);
          continue;
        }

        this.applyFormatOp(target, current);

        this.counter = Math.max(this.counter, current.id.counter);
      }
    }
  }

  applyAll(ops: Op[]): void {
    for (const op of ops) this.apply(op);
  }
  read(): string {
    let result = "";
    let node = this.head;

    while (node !== null) {
      if (!node.tombstone && node.value !== null) {
        result += node.value;
      }

      node = node.next;
    }

    return result;
  }
  getContentsForEditor(): DeltaOp[] {
    const content: DeltaOp[] = [];

    let node = this.head;
    let runText = "";
    let runAttrs: FormatMark | undefined;

    const flush = () => {
      if (runText.length === 0) return;
      content.push(
        runAttrs
          ? { insert: runText, attributes: runAttrs }
          : { insert: runText },
      );
      runText = "";
    };

    while (node !== null) {
      if (!node.tombstone && node.value !== null) {
        if (!attrsEqual(node.attrs, runAttrs)) {
          flush();
          runAttrs = node.attrs;
        }

        runText += node.value;
      }

      node = node.next;
    }

    flush();
    content.push({ insert: "\n" });

    return content;
  }
  localFormat(
    startIndex: number,
    length: number,
    patch: FormatPatch,
  ): FormatOp[] {
    const ops: FormatOp[] = [];

    for (let i = 0; i < length; i++) {
      const target = this.findNodeAtPosition(startIndex + i);

      if (target === null) break;

      for (const [mark, raw] of Object.entries(patch)) {
        const op: FormatOp = {
          type: "format",
          id: this.nextId(),
          targetId: target.id,
          mark,
          value: raw ? true : null,
        };

        this.applyFormatOp(target, op);
        ops.push(op);
      }
    }

    return ops;
  }
  private applyFormatOp(target: RgaNode, op: FormatOp): void {
    const clock = target.formatClock ?? (target.formatClock = {});

    const decidedBy = clock[op.mark];

    if (decidedBy !== undefined && compareOpId(decidedBy, op.id) >= 0) return;
    clock[op.mark] = op.id;

    if (op.value === true) {
      target.attrs = { ...target.attrs, [op.mark]: true };
    } else if (target.attrs && op.mark in target.attrs) {
      const nextAttrs = { ...target.attrs };
      delete nextAttrs[op.mark];
      target.attrs = Object.keys(nextAttrs).length > 0 ? nextAttrs : undefined;
    }
  }

  toSnapshot(): RgaSnapshotNode[] {
    const out: RgaSnapshotNode[] = [];

    let node = this.head;

    while (node !== null) {
      out.push({
        id: node.id,
        originId: node.originId,
        value: node.value,
        tombstone: node.tombstone,
        attrs: node.attrs,
        formatClock: node.formatClock,
      });
      node = node.next;
    }

    return out;
  }
  static fromSnapshot(snapshot: RgaSnapshotNode[], replicaId?: string): Rga {
    const rga = new Rga(replicaId);

    let prev: RgaNode | null = null;
    let maxCounter = 0;

    for (const s of snapshot) {
      const node: RgaNode = {
        id: s.id,
        originId: s.originId,
        next: null,
        value: s.value,
        tombstone: s.tombstone,
        attrs: s.attrs,
        formatClock: s.formatClock,
      };
      rga.nodesById.set(opIdToString(s.id), node);

      if (prev === null) {
        rga.head = node;
      } else {
        prev.next = node;
      }

      prev = node;
      maxCounter = Math.max(maxCounter, s.id.counter);

      if (s.formatClock) {
        for (const clockId of Object.values(s.formatClock)) {
          maxCounter = Math.max(maxCounter, clockId.counter);
        }
      }
    }

    rga.counter = maxCounter;

    return rga;
  }
  compactTombstones(): void {
    let node = this.head;

    while (node !== null) {
      if (node.tombstone) {
        node.value = null;
        node.attrs = undefined;
        node.formatClock = undefined;
      }

      node = node.next;
    }
  }

  private nextId(): OpId {
    this.counter += 1;

    return { counter: this.counter, replicaId: this.replicaId };
  }

  private bufferOn(key: string, op: Op): void {
    const existing = this.pending.get(key);

    if (existing) {
      existing.push(op);
    } else {
      this.pending.set(key, [op]);
    }
  }

  private takeBuffered(key: string): Op[] {
    const ops = this.pending.get(key);

    if (!ops) return [];

    this.pending.delete(key);

    return ops;
  }
  private integrate(anchor: RgaNode | null, op: InsertOp): RgaNode {
    const newNode: RgaNode = {
      id: op.id,
      originId: op.originId,
      next: null,
      value: op.value,
      tombstone: false,
      attrs: op.attrs,
    };

    this.nodesById.set(opIdToString(op.id), newNode);

    let left = anchor;
    let right = anchor ? anchor.next : this.head;
    while (right !== null && compareOpId(right.id, op.id) > 0) {
      left = right;
      right = right.next;
    }

    newNode.next = right;

    if (left === null) {
      this.head = newNode;
    } else {
      left.next = newNode;
    }

    return newNode;
  }

  private findNodeAtPosition(position: number): RgaNode | null {
    if (position < 0) return null;
    let node = this.head;

    while (node !== null && node.tombstone) {
      node = node.next;
    }

    let i = 0;

    while (i < position && node !== null) {
      node = node.next;

      while (node !== null && node.tombstone) {
        node = node.next;
      }

      i++;
    }

    return node;
  }
}
function attrsEqual(
  a: FormatMark | undefined,
  b: FormatMark | undefined,
): boolean {
  const aKeys = a ? Object.keys(a) : [];

  const bKeys = b ? Object.keys(b) : [];

  if (aKeys.length !== bKeys.length) return false;

  return aKeys.every((key) => b !== undefined && b[key] === true);
}
