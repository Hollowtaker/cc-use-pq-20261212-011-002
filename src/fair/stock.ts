import type { Allocation, Claim, Stall } from "../tickets/entries.js";
import { traces, type Registry, type Tagged } from "../receiving/files.js";
import type { Citation } from "../tickets/roll.js";
import { batchIdentity, reviewBatch } from "./inspection.js";

type Rejected = { id: string; reason: string; evidence: Citation[] };
type Taken = { id: string; weight: number; sources: Citation[] };

function ordered<T extends Tagged<Claim | Allocation>>(a: T, b: T) {
  return a.entry.at - b.entry.at || a.entry.id.localeCompare(b.entry.id, "en");
}

export function checkStallStock(registry: Registry, stall: Stall, date: number) {
  const accepted: Taken[] = [];
  const rejected: Rejected[] = [];
  const stock = new Map<string, { filed: number; used: number; sources: Citation[] }>();
  const assigned = new Map<string, Tagged<Claim>[]>();
  const declared = new Map<string, ReturnType<typeof batchIdentity>>();
  const declaration = (batch: string) => {
    let state = declared.get(batch);
    if (!state) {
      state = batchIdentity(registry, batch, stall.hall);
      declared.set(batch, state);
    }
    return state;
  };
  const history = registry.all("claim").filter(row => row.entry.at <= date).sort(ordered);
  const issued = new Map<string, Map<string, number>>();
  for (const { entry: claim, sources } of history) {
    const host = registry.get("stall", claim.stall)?.entry;
    const obtain = declaration(claim.batch);
    // A declaration carried on the stall rolls of one area is that area's own
    // supply; only its own claims draw it down. A declaration with no area
    // origin is a shared supplier record and every area's claims draw the same
    // balance, so no name can be used to borrow another area's qualification.
    const scoped = obtain.ok && registry.hallsOf(obtain.evidence).size > 0;
    const consume = !scoped || host?.hall === stall.hall;
    const ledger = issued.get(claim.batch) ?? new Map<string, number>();
    const key = obtain.ok ? obtain.material.id + "\0" + obtain.material.vendor : "";
    const already = ledger.get(key) ?? 0;
    const reason = !host ? "stall has no registration"
      : claim.at >= host.close ? "claim after stall closes"
      : !obtain.ok ? obtain.reason
      : claim.carrier !== obtain.material.vendor ? "carrier differs from declared supplier"
      : already + claim.weight > obtain.material.weight ? "claim exceeds remaining declared stock" : null;
    const evidence = traces([...sources, ...(obtain.ok ? obtain.evidence : obtain.other)]);
    if (reason) {
      if (claim.stall === stall.id) rejected.push({ id: claim.id, reason, evidence });
      continue;
    }
    if (consume) {
      ledger.set(key, already + claim.weight);
      issued.set(claim.batch, ledger);
    }
    if (claim.stall !== stall.id) continue;
    const previous = stock.get(claim.batch) ?? { filed: 0, used: 0, sources: [] };
    previous.filed += claim.weight;
    previous.sources.push(...evidence);
    stock.set(claim.batch, previous);
    const confirmations = assigned.get(claim.batch) ?? [];
    confirmations.push({ entry: claim, sources: evidence });
    assigned.set(claim.batch, confirmations);
    accepted.push({ id: claim.id, weight: claim.weight, sources: evidence });
  }
  const allocated: { id: string; event: string; batch: string; portions: number; weight: number; evidence: Citation[] }[] = [];
  let portions = 0;
  for (const { entry, sources } of registry.all("allocation").filter(x => x.entry.stall === stall.id && x.entry.at <= date).sort(ordered)) {
    const bin = stock.get(entry.batch);
    const part = declaration(entry.batch);
    const held = part.ok ? reviewBatch(registry, stall, part, entry.at) : null;
    const weight = entry.servings * entry.perServing;
    const previouslyClaimed = (assigned.get(entry.batch) ?? []).filter(row => row.entry.at <= entry.at);
    const knownWeight = previouslyClaimed.reduce((sum, row) => sum + row.entry.weight, 0);
    const reason = entry.at < stall.open || entry.at >= stall.close ? "allocation outside opening"
      : !bin || weight > knownWeight - bin.used ? "allocation exceeds received stock"
      : portions + entry.servings > stall.capacity ? "stall portion allowance exceeded"
      : !held?.cleared ? held?.reasons[0] ?? "ingredient clearance unavailable" : null;
    const evidence = traces([...sources, ...previouslyClaimed.flatMap(row => row.sources),
      ...(part.ok ? part.evidence : part.other), ...(held?.evidence ?? [])]);
    if (reason || !bin) {
      rejected.push({ id: entry.id, reason: reason ?? "received stock unavailable", evidence });
      continue;
    }
    bin.used += weight;
    portions += entry.servings;
    allocated.push({ id: entry.id, event: entry.event, batch: entry.batch, portions: entry.servings, weight, evidence });
  }
  return {
    accepted,
    rejected,
    allocated,
    portions,
    remainingPortions: stall.capacity - portions,
    inventory: Array.from(stock, ([batch, row]) => ({ batch, filed: row.filed, used: row.used,
      available: row.filed - row.used, sources: traces(row.sources) })).sort((a, b) => a.batch.localeCompare(b.batch, "en")),
  };
}
