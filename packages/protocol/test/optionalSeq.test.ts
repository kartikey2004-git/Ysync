import { describe, expect, test } from "vitest";
import { parseClientMessage, parseServerMessage } from "../src/index.js";

const insert = {
  type: "insert",
  id: { counter: 1, replicaId: "alice" },
  originId: null,
  value: "a",
};

describe("optional Phase 2 fields are backward compatible", () => {
  test("an old-format op message (no seq) still parses, and seq stays absent", () => {
    const result = parseClientMessage({ type: "op", docId: "doc-1", ops: [insert] });
    expect(result.success).toBe(true);
    if (result.success && result.data.type === "op") expect(result.data.seq).toBeUndefined();
  });

  test("an op message with seq parses and keeps the seq", () => {
    const result = parseClientMessage({ type: "op", docId: "doc-1", ops: [insert], seq: 7 });
    expect(result.success).toBe(true);
    if (result.success && result.data.type === "op") expect(result.data.seq).toBe(7);
  });

  test("an old-format PERSIST_FAILED error (no opIds, no seq) still parses", () => {
    const result = parseServerMessage({ type: "error", code: "PERSIST_FAILED", message: "could not save" });
    expect(result.success).toBe(true);
  });

  test("a PERSIST_FAILED error with opIds and seq parses and keeps both", () => {
    const result = parseServerMessage({
      type: "error",
      code: "PERSIST_FAILED",
      message: "could not save",
      seq: 3,
      opIds: [{ counter: 1, replicaId: "alice" }],
    });
    expect(result.success).toBe(true);
    if (result.success && result.data.type === "error") {
      expect(result.data.seq).toBe(3);
      expect(result.data.opIds).toEqual([{ counter: 1, replicaId: "alice" }]);
    }
  });

  test("a negative or non-integer seq is rejected on both sides", () => {
    expect(parseClientMessage({ type: "op", docId: "doc-1", ops: [insert], seq: -1 }).success).toBe(false);
    expect(parseClientMessage({ type: "op", docId: "doc-1", ops: [insert], seq: 1.5 }).success).toBe(false);
    expect(parseServerMessage({ type: "error", code: "X", message: "x", seq: -1 }).success).toBe(false);
  });
});
