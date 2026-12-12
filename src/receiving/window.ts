import { ROLL_CAP } from "../tickets/roll.js";
import { value } from "../tickets/entries.js";
import { type Registry } from "./files.js";
import { evidenceRanges } from "./diagnostic.js";

export function physicalWindow(registry: Registry, roll: number, from: number, to: number, max: number) {
  value(roll, 1, 0xffffffff, "roll number");
  value(from, 0, ROLL_CAP - 1, "physical beginning");
  value(to, from + 1, ROLL_CAP, "physical end");
  value(max, 1, 200, "window row allowance");
  const original = registry.originals.get(roll);
  if (!original) return { found: false as const, reason: "unknown roll" };
  const inside = (part: { from: number; to: number }) => part.to > from && part.from < to;
  const entries = original.format.records.filter(row => inside(row.at));
  const gaps = original.format.faults.filter(inside);
  const source = entries.map(row => row.at);
  const records = entries.map(row => ({ ordinal: row.at.ordinal, kind: row.entry.type, id: row.entry.id,
    from: row.at.from, to: row.at.to, read: "available", reason: null }));
  const failures = gaps.map(row => ({ ordinal: row.ordinal, kind: null, id: null,
    from: row.from, to: row.to, read: "unavailable", reason: row.reason }));
  const combined = [...records, ...failures].sort((a, b) => a.from - b.from);
  return { found: true as const, roll, from, to, physicalEnd: original.raw.length, claimed: entries.length,
    unreadable: gaps.length, evidence: evidenceRanges(source),
    parts: combined.slice(0, max), omitted: Math.max(0, combined.length - max) };
}

export function locateTicket(registry: Registry, roll: number, offset: number) {
  value(roll, 1, 0xffffffff, "roll number");
  value(offset, 0, ROLL_CAP - 1, "material offset");
  const source = registry.originals.get(roll);
  if (!source) return { found: false as const, reason: "unknown roll" };
  if (offset >= source.raw.length) {
    return { found: false as const, reason: "offset beyond physical end", end: source.raw.length };
  }
  const item = source.format.records.find(row => row.at.from <= offset && offset < row.at.to);
  if (item) {
    return { found: true as const, relative: offset - item.at.from, entry: item.entry, evidence: item.at };
  }
  const region = source.format.faults.find(row => row.from <= offset && offset < row.to);
  if (region) {
    return { found: false as const, reason: region.reason, region };
  }
  return { found: false as const, reason: "offset is outside recognized ticket sections" };
}
