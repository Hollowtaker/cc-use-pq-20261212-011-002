import { key, maxTime, value } from "../tickets/entries.js";
import { traces, type Registry } from "../receiving/files.js";
import { evidenceRanges } from "../receiving/diagnostic.js";
import { batchIdentity, reviewBatch } from "./inspection.js";
import { pickup } from "./pickup.js";
import type { Citation } from "../tickets/roll.js";

export function inspectorLog(registry: Registry, inspector: string, from: number, until: number, limit: number) {
  key(inspector);
  value(from, 0, maxTime - 1, "inspection start");
  value(until, from + 1, maxTime, "inspection end");
  value(limit, 1, 200, "inspection report limit");
  const rows = [];
  const totals = { reviewed: 0, confirmed: 0, blocked: 0, outOfScope: 0 };
  for (const { entry, sources } of registry.all("screening")) {
    if (entry.inspector !== inspector || entry.at < from || entry.at >= until) continue;
    totals.reviewed++;
    const stall = registry.get("stall", entry.stall);
    const material = batchIdentity(registry, entry.batch, stall?.entry.hall);
    const independent = stall && material.ok && stall.entry.organizer !== inspector && material.material.vendor !== inspector;
    const result = independent ? reviewBatch(registry, stall.entry, material, entry.at) : null;
    if (!result) totals.outOfScope++;
    else if (result.cleared) totals.confirmed++;
    else totals.blocked++;
    if (rows.length < limit) {
      rows.push({ screening: entry.id, date: entry.at, stall: entry.stall, batch: entry.batch,
        actual: result ? result.cleared ? "cleared" : "held" : "outside independence requirement", stated: entry.status,
        reasons: result?.reasons ?? [], references: traces([...sources, ...(result?.evidence ?? [])]) });
    }
  }
  return { inspector, from, until, totals, rows, omitted: totals.reviewed - rows.length };
}

export function venueMaterials(registry: Registry, hall: string, date: number, limit: number) {
  key(hall);
  value(date, 0, maxTime, "exhibition date");
  value(limit, 1, 200, "material report limit");
  type BatchStat = { batch: string; stalls: Set<string>; claimed: number; used: number; delivered: number; evidence: Citation[] };
  const ledger = new Map<string, BatchStat>();
  for (const { entry } of registry.all("stall")) {
    if (entry.hall !== hall) continue;
    const group = pickup(registry, entry.id, date);
    if (!group.present) continue;
    for (const row of group.stock.inventory) {
      const existing = ledger.get(row.batch) ?? { batch: row.batch, stalls: new Set<string>(), claimed: 0, used: 0, delivered: 0, evidence: [] };
      existing.stalls.add(entry.id);
      existing.claimed += row.filed;
      existing.used += row.used;
      existing.evidence.push(...row.sources);
      const handoff = group.pickups.filter(order => order.batch === row.batch && order.state === "cleared");
      existing.delivered += handoff.reduce((sum, result) => sum + result.weight, 0);
      existing.evidence.push(...handoff.flatMap(result => result.evidence));
      ledger.set(row.batch, existing);
    }
  }
  const sorted = Array.from(ledger.values()).sort((a, b) => a.batch.localeCompare(b.batch, "en"));
  const rows = sorted.slice(0, limit).map(row => ({ batch: row.batch, stalls: Array.from(row.stalls).sort(),
    claimed: row.claimed, used: row.used, delivered: row.delivered, remaining: row.claimed - row.used,
    coverage: evidenceRanges(row.evidence) }));
  const total = sorted.reduce((all, record) => ({
    claimed: all.claimed + record.claimed,
    used: all.used + record.used,
    delivered: all.delivered + record.delivered,
  }), { claimed: 0, used: 0, delivered: 0 });
  return { hall, date, total, rows, omitted: sorted.length - rows.length };
}

export function recipientHistory(registry: Registry, recipient: string, date: number, max: number) {
  key(recipient);
  value(date, 0, maxTime, "receiving date");
  value(max, 1, 200, "recipient report limit");
  const total = { requested: 0, fulfilled: 0, weight: 0, portions: 0 };
  const rows = [];
  for (const { entry } of registry.all("stall")) {
    const report = pickup(registry, entry.id, date);
    if (!report.present) continue;
    for (const order of report.pickups) {
      if (order.recipient !== recipient) continue;
      total.requested++;
      if (order.state === "cleared") {
        total.fulfilled++;
        total.weight += order.weight;
        total.portions += order.portions;
      }
      if (rows.length < max) rows.push({ stall: report.stall, hall: report.hall, ...order });
    }
  }
  return { recipient, date, total, rows, omitted: total.requested - rows.length };
}

export function clearanceProfile(registry: Registry, stallId: string, batch: string, since: number, now: number, limit: number) {
  key(stallId);
  key(batch);
  value(since, 0, maxTime - 1, "review window start");
  value(now, since + 1, maxTime, "review window end");
  value(limit, 1, 200, "review window result limit");
  const stall = registry.get("stall", stallId);
  const found = batchIdentity(registry, batch, stall?.entry.hall);
  if (!stall || !found.ok) return { available: false as const, reason: !stall ? "unknown stall" : "unverified batch identity" };
  const points = new Set([since, now]);
  for (const { entry } of registry.all("screening")) {
    if (entry.stall === stallId && entry.batch === batch && entry.at > since && entry.at < now) points.add(entry.at);
  }
  const sorted = Array.from(points).sort((a, b) => a - b);
  const rows = [];
  let openSeconds = 0;
  let heldSeconds = 0;
  for (let i = 0; i + 1 < sorted.length; i++) {
    const start = sorted[i];
    const stop = sorted[i + 1];
    const current = reviewBatch(registry, stall.entry, found, start);
    if (current.cleared) openSeconds += stop - start;
    else heldSeconds += stop - start;
    if (rows.length < limit) rows.push({ start, stop, ...current });
  }
  return { available: true as const, from: since, to: now, openSeconds, heldSeconds, rows,
    omitted: sorted.length - 1 - rows.length };
}

export function contestedSummary(registry: Registry, batch: string, limit: number) {
  key(batch);
  value(limit, 1, 200, "contested report limit");
  const found = registry.conflicts.filter(row => row.versions.some(x => "batch" in x.entry && x.entry.batch === batch));
  const records = found.slice(0, limit).map(row => ({
    identity: row.identity,
    pictured: row.versions.map(({ entry, sources }) => ({ kind: entry.type, sources })),
    locations: traces(row.versions.flatMap(row => row.sources)),
  }));
  return { batch, count: found.length, records, omitted: found.length - records.length };
}
