import { key, value } from "../tickets/entries.js";
import { decode, encode, type Citation } from "../tickets/roll.js";
import { traces, type Registry } from "./files.js";

export function faults(registry: Registry, max: number) {
  value(max, 1, 200, "diagnostic limit");
  const summary = [];
  let total = 0;
  for (const row of registry.rejected) {
    total++;
    if (summary.length < max) summary.push({ roll: row.roll, section: null, from: null, to: null, why: row.reason });
  }
  for (const [, original] of registry.originals) {
    for (const broken of original.format.faults) {
      total++;
      if (summary.length < max) summary.push({ roll: original.format.id, section: broken.ordinal,
        from: broken.from, to: broken.to, why: broken.reason });
    }
  }
  return { total, valid: registry.originals.size, copies: Array.from(registry.duplicates.values()).reduce((n, x) => n + x, 0),
    disputedRecords: registry.conflicts.length, rows: summary, omitted: total - summary.length };
}

export function batchOrigins(registry: Registry, batch: string, maximum: number) {
  key(batch);
  value(maximum, 1, 200, "batch origins limit");
  const categories = ["ingredient", "claim", "screening", "allocation", "delivery"] as const;
  const all = [];
  for (const type of categories) {
    for (const entry of registry.all(type)) {
      if (entry.entry.batch === batch) all.push({ kind: type, id: entry.entry.id, refs: entry.sources });
    }
  }
  const contest = registry.conflicts.filter(row => row.versions.some(x => "batch" in x.entry && x.entry.batch === batch));
  const locations = traces(all.flatMap(row => row.refs));
  return { batch, count: all.length, records: all.slice(0, maximum), omitted: Math.max(0, all.length - maximum),
    contested: contest.map(row => ({ identity: row.identity, refs: traces(row.versions.flatMap(choice => choice.sources)) })),
    rolls: Array.from(new Set(locations.map(row => row.roll))) };
}

export function sectionAt(registry: Registry, roll: number, ordinal: number) {
  value(roll, 1, 0xffffffff, "source roll");
  value(ordinal, 1, 2400, "source section");
  const source = registry.originals.get(roll);
  if (!source) return { found: false as const, reason: "physical roll does not exist" };
  const matching = source.format.records.find(row => row.at.ordinal === ordinal);
  if (!matching) return { found: false as const, reason: "section unavailable",
    defects: source.format.faults.filter(x => x.ordinal === ordinal) };
  return { found: true as const, ticket: matching.entry, position: matching.at, digest: source.format.fingerprint };
}

export function transcribe(bytes: Buffer, edition: 1 | 2) {
  const found = decode(bytes);
  if (!found.complete) return { ok: false as const, reason: "damaged rolls cannot be transcribed", faults: found.faults };
  const content = encode(found.id, edition, found.records.map(row => row.entry));
  const result = decode(content);
  const equal = JSON.stringify(result.records.map(row => row.entry)) === JSON.stringify(found.records.map(row => row.entry));
  if (!result.complete || !equal) throw new RangeError("transcription altered ticket meaning");
  return { ok: true as const, roll: found.id, from: found.edition, to: result.edition, content, digest: result.fingerprint };
}

export function evidenceRanges(points: Citation[]) {
  const total = points.reduce((sum, x) => sum + x.to - x.from, 0);
  const merged: { roll: number; from: number; to: number; sections: number }[] = [];
  for (const ref of traces(points)) {
    const previous = merged.at(-1);
    if (previous && previous.roll === ref.roll && previous.to >= ref.from) {
      previous.to = Math.max(previous.to, ref.to);
      previous.sections++;
    } else merged.push({ roll: ref.roll, from: ref.from, to: ref.to, sections: 1 });
  }
  return { inflated: total, actual: merged.reduce((sum, row) => sum + row.to - row.from, 0), merged };
}
