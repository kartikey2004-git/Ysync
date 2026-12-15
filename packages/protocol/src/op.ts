import { z } from "zod";

export const opIdSchema = z.object({
  counter: z.number().int().nonnegative(),
  replicaId: z.string().min(1),
});

export const formatMarkSchema = z.record(z.literal(true));

export const insertOpSchema = z.object({
  type: z.literal("insert"),
  id: opIdSchema,
  originId: opIdSchema.nullable(),
  value: z.string().max(4000),
  attrs: formatMarkSchema.optional(),
});

export const deleteOpSchema = z.object({
  type: z.literal("delete"),
  targetId: opIdSchema,
});

export const formatOpSchema = z.object({
  type: z.literal("format"),
  id: opIdSchema,
  targetId: opIdSchema,
  mark: z.string().min(1).max(100),
  value: z.union([z.literal(true), z.null()]),
});

export const opSchema = z.discriminatedUnion("type", [
  insertOpSchema,
  deleteOpSchema,
  formatOpSchema,
]);

export type OpIdShape = z.infer<typeof opIdSchema>;
export type FormatMarkShape = z.infer<typeof formatMarkSchema>;
export type InsertOpShape = z.infer<typeof insertOpSchema>;
export type DeleteOpShape = z.infer<typeof deleteOpSchema>;
export type FormatOpShape = z.infer<typeof formatOpSchema>;
export type OpShape = z.infer<typeof opSchema>;
