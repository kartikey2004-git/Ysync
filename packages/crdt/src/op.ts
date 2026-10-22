import { opIdToString, type OpId } from "./opId.js";
import type { FormatMark } from "./node.js";

export interface InsertOp {
  type: "insert";
  id: OpId;
  originId: OpId | null;
  value: string;
  attrs?: FormatMark;
}

export interface DeleteOp {
  type: "delete";
  targetId: OpId;
}

export interface FormatOp {
  type: "format";
  id: OpId;
  targetId: OpId;
  mark: string;
  value: true | null;
}

export type Op = InsertOp | DeleteOp | FormatOp;

export function opIdOf(op: Op): OpId {
  return op.type === "delete" ? op.targetId : op.id;
}

export function opIdKeyOf(op: Op): string {
  return opIdToString(opIdOf(op));
}
