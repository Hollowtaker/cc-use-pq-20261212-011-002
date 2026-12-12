import { pickup } from "./pickup.js";
import { maxTime, value } from "../tickets/entries.js";
import { type Registry } from "../receiving/files.js";

export function comparePickup(prior: Registry, current: Registry, stall: string, formerDate: number, date: number, limit: number) {
  value(formerDate, 0, maxTime, "earlier date");
  value(date, formerDate, maxTime, "later date");
  value(limit, 1, 200, "change list limit");
  const old = pickup(prior, stall, formerDate);
  const now = pickup(current, stall, date);
  const previous = new Map(old.present ? old.pickups.map(x => [x.id, x]) : []);
  const recent = new Map(now.present ? now.pickups.map(x => [x.id, x]) : []);
  const identities = Array.from(new Set([...previous.keys(), ...recent.keys()])).sort();
  const stats = { unchanged: 0, lost: 0, added: 0, changed: 0 };
  const delta = [];
  for (const id of identities) {
    const a = previous.get(id);
    const b = recent.get(id);
    const status = !a ? "added" : !b ? "lost"
      : a.state === b.state && a.weight === b.weight && JSON.stringify(a.lots) === JSON.stringify(b.lots)
        && JSON.stringify(a.reasons) === JSON.stringify(b.reasons) ? "unchanged" : "changed";
    stats[status]++;
    if (status === "unchanged" || delta.length >= limit) continue;
    delta.push({ id, status, previous: a ?? null, current: b ?? null });
  }
  const delivered = (view: typeof old) => view.present ? view.pickups.filter(x => x.state === "cleared")
    .reduce((acc, row) => acc + row.portions, 0) : 0;
  return { stall, from: formerDate, date, stats, delta, omitted: identities.length - stats.unchanged - delta.length,
    earlierPortions: delivered(old), currentPortions: delivered(now) };
}

export function allocationTrace(registry: Registry, stall: string, batch: string, date: number, limit: number) {
  value(limit, 1, 200, "allocation limit");
  const view = pickup(registry, stall, date);
  if (!view.present) return { known: false as const, reason: view.reason };
  const stock = view.stock.inventory.find(row => row.batch === batch);
  const cleared = view.stock.allocated.filter(row => row.batch === batch);
  const sent = new Set(view.dispatched);
  const rejected = view.stock.rejected.filter(row => registry.get("allocation", row.id)?.entry.batch === batch);
  const rows = cleared.slice(0, limit).map(row => ({ ...row, delivered: sent.has(row.id) }));
  return { known: Boolean(stock), stall, batch, available: stock?.available ?? 0, previous: stock?.filed ?? 0,
    rows, sent: cleared.filter(row => sent.has(row.id)).length, omitted: cleared.length - rows.length,
    rejected: rejected.slice(0, limit), rejectedUnlisted: Math.max(0, rejected.length - limit) };
}
