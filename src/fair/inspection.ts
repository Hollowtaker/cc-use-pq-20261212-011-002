import { traces, type Registry } from "../receiving/files.js";
import type { Ingredient, Screening, Stall } from "../tickets/entries.js";
import type { Citation } from "../tickets/roll.js";

export type Batch = { material: Ingredient; evidence: Citation[] };

// Declarations belong to the hall whose records travel on the same physical
// rolls. A declaration on a roll with no stall link is not attributable to any
// one area, so it stays a general supplier record rather than an area's record.
function belongsTo(registry: Registry, sources: Citation[], hall: string) {
  const halls = registry.hallsOf(sources);
  return halls.size === 0 || halls.has(hall);
}

export function batchIdentity(registry: Registry, batch: string, hall?: string) {
  const declared = registry.all("ingredient").filter(({ entry }) => entry.batch === batch);
  const found = hall === undefined ? declared : declared.filter(({ sources }) => belongsTo(registry, sources, hall));
  if (!found.length) return { ok: false as const, reason: "batch lacks a declaration", other: [] };
  const [first] = found;
  const matches = found.every(({ entry }) => entry.vendor === first.entry.vendor && entry.product === first.entry.product
    && entry.weight === first.entry.weight && JSON.stringify(entry.tags.toSorted()) === JSON.stringify(first.entry.tags.toSorted()));
  const origins = traces(found.flatMap(record => record.sources));
  return matches ? { ok: true as const, material: first.entry, evidence: origins }
    : { ok: false as const, reason: "ingredient batch identity is disputed", other: origins };
}

function uniqueLatest(candidates: { entry: Screening; sources: Citation[] }[]) {
  const newest = Math.max(0, ...candidates.map(x => x.entry.at));
  return candidates.filter(x => x.entry.at === newest).sort((a, b) => a.entry.id.localeCompare(b.entry.id, "en"));
}

export function reviewBatch(registry: Registry, stall: Stall, input: Batch, time: number) {
  const material = input.material;
  const related = registry.all("screening").filter(({ entry }) =>
    entry.stall === stall.id && entry.batch === material.batch && entry.at <= time);
  const eligible = related.filter(({ entry }) => entry.inspector !== stall.organizer && entry.inspector !== material.vendor);
  if (!eligible.length) {
    return { cleared: false as const, names: [], reasons: ["no independent screening"], evidence: traces(related.flatMap(item => item.sources)) };
  }
  const current = uniqueLatest(eligible);
  const evidence = traces(current.flatMap(item => item.sources));
  const names = Array.from(new Set(current.map(({ entry }) => entry.inspector))).sort();
  if (current.some(({ entry }) => entry.status !== "clear")) {
    return { cleared: false as const, names, reasons: ["current screening placed the batch on hold"], evidence };
  }
  const missing = material.tags.filter(tag => current.some(({ entry }) => !entry.permitted.includes(tag)));
  return missing.length ? { cleared: false as const, names, reasons: missing.map(tag => "tag not reviewed: " + tag), evidence }
    : { cleared: true as const, names, reasons: [], evidence };
}
