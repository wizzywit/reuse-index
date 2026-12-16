import { z } from 'zod';

export type ExportsField = string | null | ExportsField[] | { [key: string]: ExportsField };
const exportsSchema: z.ZodType<ExportsField> = z.lazy(() =>
  z.union([z.string(), z.null(), z.array(exportsSchema), z.record(z.string(), exportsSchema)]),
);
/** The package.json fields that say what a package exposes. */
export const entrySchema = z.object({
  exports: exportsSchema.optional(),
  source: z.string().optional(),
  types: z.string().optional(),
  typings: z.string().optional(),
  module: z.string().optional(),
  main: z.string().optional(),
});

/** Every target path of a conditional export, in declaration order. */
export function targetsOf(field: ExportsField): string[] {
  if (field === null) return [];
  if (typeof field === 'string') return [field];
  return (Array.isArray(field) ? field : Object.values(field)).flatMap(targetsOf);
}

/** Subpath → target pairs; a bare target counts as `.`. */
export function subpathsOf(field: ExportsField): [string, ExportsField][] {
  if (field !== null && typeof field === 'object' && !Array.isArray(field)) {
    const entries = Object.entries(field);
    if (entries.some(([key]) => key.startsWith('.'))) return entries;
  }
  return [['.', field]];
}
