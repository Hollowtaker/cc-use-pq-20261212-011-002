import type { Registry } from "../receiving/files.js";
import { traces } from "../receiving/files.js";
import { key, maxTime, value } from "../tickets/entries.js";
import type { Citation } from "../tickets/roll.js";
import { checkStallStock } from "./stock.js";
import { batchIdentity, reviewBatch } from "./inspection.js";

type Claim = { id: string; recipient: string; batch: string; state: "cleared" | "deferred"; reasons: string[];
  lots: string[]; weight: number; portions: number; evidence: Citation[] };

export function pickup(registry: Registry, stall: string, time: number) {
  key(stall);
  value(time, 0, maxTime, "evaluation time");
  const identified = registry.get("stall", stall);
  if (!identified) {
    return { present: false as const, stall, reason: "stall registration missing or disputed" };
  }
  const settings = identified.entry;
  const stock = checkStallStock(registry, settings, time);
  const accessible = new Map(stock.allocated.map(row => [row.id, row]));
  const sent = new Set<string>();
  const pickups: Claim[] = [];
  const requests = registry.all("delivery").filter(({ entry }) => entry.stall === stall && entry.at <= time)
    .sort((a, b) => a.entry.at - b.entry.at || a.entry.id.localeCompare(b.entry.id, "en"));
  for (const { entry: order, sources } of requests) {
    const reasons = [];
    const identity = batchIdentity(registry, order.batch, settings.hall);
    const allowed = identity.ok ? reviewBatch(registry, settings, identity, order.at) : null;
    if (!allowed?.cleared) reasons.push("batch clearance missing for delivery");
    if (order.recipient === settings.organizer || (identity.ok && order.recipient === identity.material.vendor)) {
      reasons.push("recipient is not independent");
    }
    const lots = order.lots.flatMap(id => {
      const confirmed = accessible.get(id);
      const original = registry.get("allocation", id)?.entry;
      if (!confirmed || !original || original.at > order.at || order.batch !== confirmed.batch || sent.has(id)) {
        reasons.push("lot cannot be handed over: " + id);
        return [];
      }
      return [confirmed];
    });
    if (!reasons.length) for (const lot of lots) sent.add(lot.id);
    const cleared = reasons.length === 0;
    pickups.push({
      id: order.id, recipient: order.recipient, batch: order.batch, state: cleared ? "cleared" : "deferred", reasons,
      lots: lots.map(row => row.id), weight: cleared ? lots.reduce((sum, row) => sum + row.weight, 0) : 0,
      portions: cleared ? lots.reduce((sum, row) => sum + row.portions, 0) : 0,
      evidence: traces([...identified.sources, ...sources, ...lots.flatMap(row => row.evidence), ...(allowed?.evidence ?? [])]),
    });
  }
  return { present: true as const, stall, hall: settings.hall, time, stock, pickups, dispatched: Array.from(sent).sort() };
}

export function hallSummary(registry: Registry, hall: string, time: number, limit: number) {
  key(hall);
  value(limit, 1, 200, "hall summary limit");
  const rows = [];
  const totals = { stalls: 0, served: 0, deferred: 0, weight: 0, portions: 0 };
  for (const { entry } of registry.all("stall")) {
    if (entry.hall !== hall) continue;
    const report = pickup(registry, entry.id, time);
    if (!report.present) continue;
    totals.stalls++;
    const ready = report.pickups.filter(order => order.state === "cleared");
    totals.served += ready.length;
    totals.deferred += report.pickups.length - ready.length;
    totals.weight += ready.reduce((sum, row) => sum + row.weight, 0);
    totals.portions += ready.reduce((sum, row) => sum + row.portions, 0);
    if (rows.length < limit) {
      rows.push({ stall: entry.id, served: ready.length, total: report.pickups.length,
        weight: ready.reduce((sum, row) => sum + row.weight, 0), remainingPortions: report.stock.remainingPortions });
    }
  }
  return { hall, totals, rows, omitted: totals.stalls - rows.length };
}
