import { pickup } from "./pickup.js";
import { batchIdentity, reviewBatch } from "./inspection.js";
import { traces, type Registry } from "../receiving/files.js";
import { key, maxTime, value } from "../tickets/entries.js";
import type { Citation } from "../tickets/roll.js";

function declarationKey(evidence: Citation[]) {
  return traces(evidence).map(row => `${row.roll}/${row.ordinal}/${row.digest}`).join(",");
}

type Area = { hall: string | null; declared: number | null; shared: boolean; filed: number; used: number;
  delivered: number; pending: number; notReceived: number | null; unused: number; waitingPickup: number;
  issue: string | null; proof: Citation[] };

// Batch accounting is per area. Two areas receiving crates under the same name
// keep their own supply, checks and handoffs; a shared supplier declaration is
// counted once but still cannot give one area the other area's clearance.
export function batchAccount(registry: Registry, batch: string, date: number, max: number) {
  key(batch);
  value(date, 0, maxTime, "account date");
  value(max, 1, 200, "account row count");
  const result: { stall: string; hall: string; received: number; issued: number; dispatched: number;
    stillHeld: string[]; check: "cleared" | "held" | "unknown"; proof: Citation[] }[] = [];
  const counts = { filed: 0, used: 0, delivered: 0, shipmentCount: 0, pending: 0 };
  const areaHalls = new Set<string>();
  for (const stall of registry.all("stall")) {
    const view = pickup(registry, stall.entry.id, date);
    if (!view.present) continue;
    const stock = view.stock.inventory.find(item => item.batch === batch);
    const orders = view.pickups.filter(row => row.batch === batch);
    if (!stock && !orders.length) continue;
    areaHalls.add(stall.entry.hall);
    const areaDeclaration = batchIdentity(registry, batch, stall.entry.hall);
    const sent = orders.filter(row => row.state === "cleared");
    const delivered = sent.reduce((n, order) => n + order.weight, 0);
    const review = areaDeclaration.ok ? reviewBatch(registry, stall.entry, areaDeclaration, date) : null;
    counts.filed += stock?.filed ?? 0;
    counts.used += stock?.used ?? 0;
    counts.delivered += delivered;
    counts.shipmentCount += sent.length;
    counts.pending += orders.length - sent.length;
    result.push({ stall: stall.entry.id, hall: stall.entry.hall, received: stock?.filed ?? 0, issued: stock?.used ?? 0,
      dispatched: delivered, stillHeld: orders.filter(row => row.state === "deferred").map(row => row.id),
      check: review ? review.cleared ? "cleared" : "held" : "unknown",
      proof: traces([...(stock?.sources ?? []), ...(review?.evidence ?? []), ...sent.flatMap(row => row.evidence)]) });
  }
  if (!areaHalls.size) {
    // No area has this batch on its rolls, so there is no area total to show.
    const declaration = batchIdentity(registry, batch);
    return { batch, date, declared: declaration.ok ? declaration.material.weight : null, counts, notReceived: null,
      unused: 0, waitingPickup: 0, areas: [], records: [], omitted: 0,
      issue: declaration.ok ? null : declaration.reason };
  }
  const seen = new Set<string>();
  const areas: Area[] = [];
  let declaredTotal = 0;
  let anyDeclared = false;
  for (const hall of Array.from(areaHalls).sort((a, b) => a.localeCompare(b, "en"))) {
    const identity = batchIdentity(registry, batch, hall);
    const evidence = identity.ok ? identity.evidence : identity.other;
    const shared = identity.ok && seen.has(declarationKey(evidence));
    if (identity.ok) seen.add(declarationKey(evidence));
    const rows = result.filter(row => row.hall === hall);
    const filed = rows.reduce((n, row) => n + row.received, 0);
    const used = rows.reduce((n, row) => n + row.issued, 0);
    const delivered = rows.reduce((n, row) => n + row.dispatched, 0);
    const pending = rows.reduce((n, row) => n + row.stillHeld.length, 0);
    const declared = identity.ok ? identity.material.weight : null;
    if (declared !== null && !shared) {
      declaredTotal += declared;
      anyDeclared = true;
    }
    const issue = identity.ok ? null : identity.reason;
    areas.push({ hall, declared, shared, filed, used, delivered, pending,
      notReceived: declared === null ? null : declared - filed, unused: filed - used,
      waitingPickup: used - delivered, issue,
      proof: traces(rows.flatMap(row => row.proof)) });
  }
  const declared = anyDeclared ? declaredTotal : null;
  return { batch, date, declared, counts, notReceived: declared === null ? null : declared - counts.filed,
    unused: counts.filed - counts.used, waitingPickup: counts.used - counts.delivered, areas,
    records: result.slice(0, max), omitted: Math.max(0, result.length - max),
    issue: areas.find(row => row.issue)?.issue ?? null };
}

export function investigateOrder(registry: Registry, stallId: string, orderId: string, date: number) {
  key(stallId);
  key(orderId);
  value(date, 0, maxTime, "query date");
  const order = registry.get("delivery", orderId);
  if (!order || order.entry.stall !== stallId) return { found: false as const, reason: "order unavailable for stall" };
  if (order.entry.at > date) return { found: false as const, reason: "order was submitted after the requested date" };
  const report = pickup(registry, stallId, date);
  if (!report.present) return { found: false as const, reason: report.reason };
  const released = report.pickups.find(x => x.id === orderId);
  if (!released) return { found: false as const, reason: "order cannot be resolved" };
  const stall = registry.get("stall", stallId)!;
  const batch = batchIdentity(registry, order.entry.batch, stall.entry.hall);
  const clearance = batch.ok ? reviewBatch(registry, stall.entry, batch, order.entry.at) : null;
  const lots = order.entry.lots.map(id => {
    const lot = registry.get("allocation", id);
    const refusal = report.stock.rejected.find(row => row.id === id);
    const allocated = report.stock.allocated.find(row => row.id === id);
    const departure = report.pickups.find(row => row.state === "cleared" && row.lots.includes(id));
    return { id, hasRecord: Boolean(lot), recognizedBatch: lot?.entry.batch ?? null, at: lot?.entry.at ?? null,
      allowedPortions: allocated?.portions ?? 0, assignedTo: departure?.id ?? null, reason: refusal?.reason ?? null,
      cited: traces([...(lot?.sources ?? []), ...(refusal?.evidence ?? []), ...(allocated?.evidence ?? [])]) };
  });
  return { found: true as const, date, order: released, lots, clearance,
    requestedAt: order.entry.at, declaredVendor: batch.ok ? batch.material.vendor : null };
}

export function lotConflicts(registry: Registry, date: number, max: number) {
  value(date, 0, maxTime, "cutoff date");
  value(max, 1, 200, "conflict explanation limit");
  const results = [];
  for (const { entry } of registry.all("stall")) {
    const report = pickup(registry, entry.id, date);
    if (!report.present) continue;
    const byLot = new Map<string, string[]>();
    for (const order of registry.all("delivery")) {
      if (order.entry.stall !== entry.id || order.entry.at > date) continue;
      for (const lot of order.entry.lots) {
        const targets = byLot.get(lot) ?? [];
        targets.push(order.entry.id);
        byLot.set(lot, targets);
      }
    }
    for (const [lot, proposed] of byLot) {
      if (proposed.length < 2) continue;
      const delivered = report.pickups.find(row => row.state === "cleared" && row.lots.includes(lot));
      const related = proposed.map(id => report.pickups.find(row => row.id === id)).filter(row => row !== undefined);
      results.push({ stall: entry.id, lot, attempted: proposed,
        winner: delivered?.id ?? null, deferred: related.filter(row => row.state === "deferred").map(row => row.id),
        evidence: traces(related.flatMap(row => row.evidence)) });
    }
  }
  return { date, total: results.length, conflicts: results.slice(0, max), omitted: Math.max(0, results.length - max) };
}
