import { decode, encode } from "../tickets/roll.js";
import { key, maxTime, value } from "../tickets/entries.js";
import { comparePickup } from "../fair/comparison.js";
import { ingest } from "./files.js";
import { pickup } from "../fair/pickup.js";

export function evaluateRecovered(contents: readonly Buffer[], candidate: Buffer, requestedStall: string, at: number, limit: number) {
  key(requestedStall);
  value(at, 0, maxTime, "restoration date");
  value(limit, 1, 200, "restoration records limit");
  const known = ingest(contents);
  const examined = decode(candidate);
  const damaged = known.originals.get(examined.id);
  if (!damaged) return { accepted: false as const, reason: "cannot identify the previous roll", roll: examined.id };
  if (damaged.format.complete) return { accepted: false as const, reason: "saved roll is already complete", roll: examined.id };
  if (!examined.complete) return { accepted: false as const, reason: "candidate roll still has unresolved physical ranges", roll: examined.id };
  const byNumber = new Map(examined.records.map(x => [x.at.ordinal, x]));
  const observed = new Set<number>();
  for (const intact of damaged.format.records) {
    const next = byNumber.get(intact.at.ordinal);
    if (!next || JSON.stringify(next.entry) !== JSON.stringify(intact.entry)) {
      return { accepted: false as const, reason: "candidate rewrites an intact section", roll: examined.id, ordinal: intact.at.ordinal };
    }
    observed.add(intact.at.ordinal);
  }
  if (damaged.format.edition !== examined.edition) {
    return { accepted: false as const, reason: "candidate uses a different physical edition", roll: examined.id };
  }
  const associated = [candidate];
  for (const [id, stored] of known.originals) {
    if (id !== examined.id) associated.push(stored.raw);
  }
  const replay = ingest(associated);
  const changes = comparePickup(known, replay, requestedStall, at, at, limit);
  const newFaults = new Set(known.conflicts.map(row => row.identity));
  const competing = replay.conflicts.filter(row => !newFaults.has(row.identity));
  const oldPlan = pickup(known, requestedStall, at);
  const newPlan = pickup(replay, requestedStall, at);
  const stillCleared = new Set(newPlan.present ? newPlan.pickups.filter(row => row.state === "cleared").map(row => row.id) : []);
  const lostClearance = oldPlan.present && oldPlan.pickups.some(row => row.state === "cleared" && !stillCleared.has(row.id));
  if (lostClearance || competing.length) {
    return { accepted: false as const, reason: "recovery creates new business disputes", roll: examined.id,
      changes, competing: competing.map(x => x.identity) };
  }
  return { accepted: true as const, roll: examined.id, restored: examined.records.filter(row => !observed.has(row.at.ordinal))
    .map(row => row.at), defects: damaged.format.faults, previous: damaged.format.fingerprint, current: examined.fingerprint, changes };
}

export function compareEditions(a: Buffer, b: Buffer, limit: number) {
  value(limit, 1, 200, "edition difference limit");
  const old = decode(a);
  const now = decode(b);
  if (old.id !== now.id) return { paired: false as const, reason: "roll ids do not match" };
  const left = new Map(old.records.map(row => [row.at.ordinal, row]));
  const right = new Map(now.records.map(row => [row.at.ordinal, row]));
  const rows = [];
  const summary = { identical: 0, reencoded: 0, changed: 0, removed: 0, added: 0 };
  const list = Array.from(new Set([...left.keys(), ...right.keys()])).sort((x, y) => x - y);
  for (const ordinal of list) {
    const first = left.get(ordinal);
    const other = right.get(ordinal);
    const state = !first ? "added" : !other ? "removed"
      : JSON.stringify(first.entry) !== JSON.stringify(other.entry) ? "changed"
        : first.at.digest !== other.at.digest || first.at.from !== other.at.from ? "reencoded" : "identical";
    summary[state]++;
    if (state !== "identical" && rows.length < limit) {
      rows.push({ ordinal, state, previous: first?.at ?? null, current: other?.at ?? null });
    }
  }
  return { paired: true as const, roll: old.id, first: old.edition, current: now.edition,
    unreadable: [old.faults, now.faults], summary, rows, omitted: list.length - summary.identical - rows.length };
}

export function recheckContents(bytes: Buffer) {
  const read = decode(bytes);
  if (!read.complete) return { ok: false as const, reason: "cannot rebuild a partially read roll" };
  const copy = encode(read.id, read.edition, read.records.map(row => row.entry));
  return { ok: copy.equals(bytes), roll: read.id, received: bytes.length, expected: copy.length };
}
