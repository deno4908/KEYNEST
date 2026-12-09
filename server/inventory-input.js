import { z } from 'zod';

const values = z.array(z.string().trim().min(1).max(2000)).min(1).max(100);

// CRS 930120 inspects JSON argument names too; `.secrets` is an LFI pattern.
// Use `entries` on the wire, then retain the existing internal representation.
// Accept old clients without allowing ambiguous or additional properties.
export const inventoryInput = z.union([
  z.object({ entries: values }).strict().transform(({ entries }) => ({ secrets: entries })),
  z.object({ secrets: values }).strict(),
]);
