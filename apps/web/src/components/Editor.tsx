"use client";

import { useEffect, useRef } from "react";
import Quill from "quill";
import Delta from "quill-delta";
import QuillCursors from "quill-cursors";
import "quill/dist/quill.snow.css";
import "quill-cursors/css";
import type { DocumentClient, RemotePresence } from "@/lib/documentClient";
import { deltaToEdits, type QuillDelta } from "@/lib/deltaToEdits";

Quill.register("modules/cursors", QuillCursors);

interface EditorProps {
  client: DocumentClient;
}

function toQuillRange(
  selection: RemotePresence["selection"],
): { index: number; length: number } | null {
  if (!selection) return null;
  const index = Math.min(selection.anchor, selection.head);

  const length = Math.abs(selection.head - selection.anchor);

  return { index, length };
}

export function Editor({ client }: EditorProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const container = containerRef.current;

    if (!container) return;

    container.innerHTML = "";
    const editorEl = document.createElement("div");
    container.appendChild(editorEl);

    const quill = new Quill(editorEl, {
      theme: "snow",
      modules: {
        cursors: true,





        toolbar: [["bold", "italic", "underline", "strike"]],
      },
    });

    const cursors = quill.getModule("cursors") as QuillCursors;

    const knownCursorIds = new Set<string>();

    const syncCursors = () => {
      const { replicaId: ownReplicaId, presence } = client.getSnapshot();

      const activeIds = new Set(presence.map((entry) => entry.replicaId));

      for (const id of knownCursorIds) {
        if (!activeIds.has(id)) {
          cursors.removeCursor(id);
          knownCursorIds.delete(id);
        }
      }

      const docLength = quill.getLength();

      for (const entry of presence) {
        if (entry.replicaId === ownReplicaId) continue;
        const range = toQuillRange(entry.selection);

        if (!range) {
          if (knownCursorIds.has(entry.replicaId)) {
            cursors.removeCursor(entry.replicaId);
            knownCursorIds.delete(entry.replicaId);
          }

          continue;
        }

        const maxIndex = Math.max(0, docLength - 1);

        const index = Math.min(range.index, maxIndex);

        const length = Math.min(range.length, maxIndex - index);

        if (!knownCursorIds.has(entry.replicaId)) {
          cursors.createCursor(
            entry.replicaId,
            entry.name ?? "Anonymous",
            entry.color ?? "#999999",
          );
          knownCursorIds.add(entry.replicaId);
        }

        cursors.moveCursor(entry.replicaId, { index, length });
      }
    };

    quill.setContents(new Delta(client.getContentsForEditor()), "silent");

    const handleTextChange = (
      delta: QuillDelta,
      _oldDelta: unknown,
      source: string,
    ) => {

      if (source !== "user") return;
      client.applyLocalEdits(deltaToEdits(delta));
    };
    quill.on("text-change", handleTextChange);

    const handleSelectionChange = (
      range: { index: number; length: number } | null,
      _oldRange: unknown,
      source: string,
    ) => {
      if (source !== "user") return;

      if (range == null) {
        client.updatePresence(null, null);
      } else {
        client.updatePresence(range.index, {
          anchor: range.index,
          head: range.index + range.length,
        });
      }
    };
    quill.on("selection-change", handleSelectionChange);

    const unsubscribe = client.subscribe(() => {
      const currentDelta = quill.getContents();

      const nextDelta = new Delta(client.getContentsForEditor());

      const diff = currentDelta.diff(nextDelta);

      if (diff.ops.length > 0) {
        quill.updateContents(diff, "silent");
      }

      syncCursors();
    });

    syncCursors();

    return () => {
      quill.off("text-change", handleTextChange);
      quill.off("selection-change", handleSelectionChange);
      unsubscribe();
      cursors.clearCursors();
      container.innerHTML = "";
    };
  }, [client]);

  return (
    <div className="border border-neutral-200 bg-white shadow-[0_1px_2px_rgba(0,0,0,0.03)]">
      <div ref={containerRef} className="editor" />
    </div>
  );
}
