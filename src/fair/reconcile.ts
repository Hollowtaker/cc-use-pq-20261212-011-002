import { pickup } from "./pickup.js";
import { batchIdentity, reviewBatch } from "./inspection.js";
import { traces, type Registry } from "../receiving/files.js";
import { key, maxTime, value } from "../tickets/entries.js";

export function batchAccount(registry: Registry, batch: string, date: number, max: number) {
  key(batch);
  value(date, 0, maxTime, "account date");
  value(max, 1, 200, "account row count");
  const declaration = batchIdentity(registry, batch);
  const result = [];
  const counts = { filed: 0, used: 0, delivered: 0, shipmentCount: 0, pending: 0 };
  for (const { entry } of registry.all("stall")) {
    const view = pickup(registry, entry.id, date);
    if (!view.present) continue;
    const stock = view.stock.inventory.find(item => item.batch === batch);
    const orders = view.pickups.filter(row => row.batch === batch);
    if (!stock && !orders.length) continue;
    const sent = orders.filter(row => row.state === "cleared");
    const delivered = sent.reduce((n, order) => n + order.weight, 0);
    const review = declaration.ok ? reviewBatch(registry, entry, declaration, date) : null;
    counts.filed += stock?.filed ?? 0;
    counts.used += stock?.used ?? 0;
    counts.delivered += delivered;
    counts.shipmentCount += sent.length;
    counts.pending += orders.length - sent.length;
    result.push({ stall: entry.id, hall: entry.hall, received: stock?.filed ?? 0, issued: stock?.used ?? 0,
      dispatched: delivered, stillHeld: orders.filter(row => row.state === "deferred").map(row => row.id),
      check: review ? review.cleared ? "cleared" : "held" : "unknown",
      proof: traces([...(stock?.sources ?? []), ...(review?.evidence ?? []), ...sent.flatMap(row => row.evidence)]) });
  }
  const declared = declaration.ok ? declaration.material.weight : null;
  return { batch, date, declared, counts, notReceived: declared === null ? null : declared - counts.filed,
    unused: counts.filed - counts.used, waitingPickup: counts.used - counts.delivered, records: result.slice(0, max),
    omitted: Math.max(0, result.length - max), issue: declaration.ok ? null : declaration.reason };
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
  const batch = batchIdentity(registry, order.entry.batch);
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
