import { key, maxTime, value } from "../tickets/entries.js";
import { type Registry, traces } from "../receiving/files.js";
import { batchIdentity } from "./inspection.js";
import { pickup } from "./pickup.js";

export function tagCoverage(registry: Registry, hall: string, tag: string, date: number, max: number) {
  key(hall);
  key(tag);
  value(date, 0, maxTime, "coverage date");
  value(max, 1, 200, "tag coverage limit");
  const available = Array.from(new Set(registry.all("ingredient").filter(row => row.entry.tags.includes(tag)
    && (registry.hallsOf(row.sources).size === 0 || registry.hallsOf(row.sources).has(hall)))
    .map(row => row.entry.batch))).sort();
  const candidates = new Set(available);
  const incidents = [];
  const reports = [];
  const totals = { matched: available.length, confirmed: 0, waiting: 0, grams: 0, portions: 0 };
  for (const batch of available) {
    const declaration = batchIdentity(registry, batch, hall);
    if (!declaration.ok) incidents.push({ batch, reason: declaration.reason, evidence: declaration.other });
  }
  for (const { entry } of registry.all("stall")) {
    if (entry.hall !== hall) continue;
    const report = pickup(registry, entry.id, date);
    if (!report.present) continue;
    for (const result of report.pickups) {
      if (!candidates.has(result.batch)) continue;
      if (result.state === "cleared") {
        totals.confirmed++;
        totals.grams += result.weight;
        totals.portions += result.portions;
      } else {
        totals.waiting++;
      }
      if (reports.length < max) {
        reports.push({ stall: entry.id, order: result.id, state: result.state, reasons: result.reasons,
          batch: result.batch, verified: result.lots.length, evidence: result.evidence });
      }
    }
  }
  return { hall, tag, date, totals, reports, omitted: totals.confirmed + totals.waiting - reports.length, incidents };
}

export function stallCalendar(registry: Registry, hall: string, start: number, end: number, max: number) {
  key(hall);
  value(start, 0, maxTime - 1, "coverage start");
  value(end, start + 1, maxTime, "coverage end");
  value(max, 1, 200, "coverage report limit");
  const openings = [];
  const ends = new Map<number, number>();
  const starts = new Map<number, number>();
  const proofs = [];
  for (const { entry, sources } of registry.all("stall")) {
    if (entry.hall !== hall || entry.open >= end || entry.close <= start) continue;
    const open = Math.max(start, entry.open);
    const close = Math.min(end, entry.close);
    starts.set(open, (starts.get(open) ?? 0) + 1);
    ends.set(close, (ends.get(close) ?? 0) + 1);
    openings.push({ stall: entry.id, open, close, capacity: entry.capacity, sources });
    proofs.push(...sources);
  }
  const points = Array.from(new Set([start, end, ...starts.keys(), ...ends.keys()])).sort((a, b) => a - b);
  let peak = 0, open = 0, seconds = 0;
  const coverage = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const at = points[i];
    open += (starts.get(at) ?? 0) - (ends.get(at) ?? 0);
    peak = Math.max(peak, open);
    if (open) seconds += points[i + 1] - at;
    if (coverage.length < max) coverage.push({ from: at, to: points[i + 1], open });
  }
  openings.sort((a, b) => a.open - b.open || a.stall.localeCompare(b.stall, "en"));
  return { hall, start, end, peak, seconds, coverage, openings: openings.slice(0, max), total: openings.length,
    omittedIntervals: points.length - 1 - coverage.length, evidence: traces(proofs) };
}
