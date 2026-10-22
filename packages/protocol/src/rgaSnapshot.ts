import { z } from "zod";
import { formatMarkSchema, opIdSchema } from "./op.js";

export const rgaSnapshotNodeSchema = z.object({
  id: opIdSchema,
  originId: opIdSchema.nullable(),
  value: z.string().nullable(),
  tombstone: z.boolean(),
  attrs: formatMarkSchema.optional(),
  formatClock: z.record(opIdSchema).optional(),
});

export type RgaSnapshotNodeShape = z.infer<typeof rgaSnapshotNodeSchema>;
