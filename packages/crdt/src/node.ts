import type { OpId } from "./opId.js";

export type FormatMark = Record<string, true>;

export type FormatPatch = Record<string, true | null | false>;

export interface RgaNode {
  id: OpId;
  originId: OpId | null;
  next: RgaNode | null;
  value: string | null;
  tombstone: boolean;
  attrs?: FormatMark;
  formatClock?: Record<string, OpId>;
}
