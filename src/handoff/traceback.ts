import { check, issue, parseCertificate } from "./certificate.js";
import { traces, type Registry } from "../receiving/files.js";
import type { Citation } from "../tickets/roll.js";
import { key, value } from "../tickets/entries.js";

export function stateOfProof(registry: Registry, raw: unknown, maximum: number) {
  const saved = parseCertificate(raw);
  value(maximum, 1, 200, "physical evidence report limit");
  const rows = [];
  const totals = { verified: 0, "roll missing": 0, "range missing": 0, "different section": 0, "different roll": 0 };
  const original = new Map(saved.originals.map(row => [row.roll, row.digest]));
  for (const ref of saved.tickets) {
    const file = registry.originals.get(ref.roll);
    const inPlace = file?.format.records.find(row => row.at.ordinal === ref.ordinal);
    const status = !file ? "roll missing"
      : !inPlace ? "range missing"
      : !registry.material(ref) ? "different section"
      : file.format.fingerprint !== original.get(ref.roll) ? "different roll" : "verified";
    totals[status]++;
    if (rows.length < maximum) rows.push({ ref, status, observed: inPlace?.at ?? null });
  }
  const verdict = check(registry, saved);
  return { order: saved.order, recipient: saved.recipient, totals, rows, omitted: saved.tickets.length - rows.length, verdict };
}

function sourceMap(row: Citation[]) {
  return new Map(row.map(x => [`${x.roll}/${x.ordinal}`, x]));
}

export function compareProofs(a: unknown, b: unknown, maximum: number) {
  const old = parseCertificate(a);
  const now = parseCertificate(b);
  value(maximum, 1, 200, "proof change limit");
  if (old.order !== now.order || old.stall !== now.stall) return { comparable: false as const, reason: "certificates are for different orders" };
  const left = sourceMap(old.tickets);
  const right = sourceMap(now.tickets);
  const references = traces([...old.tickets, ...now.tickets]);
  const touched = new Set<string>();
  const summary = { unchanged: 0, reissued: 0, removed: 0, added: 0 };
  const changes = [];
  for (const ref of references) {
    const id = `${ref.roll}/${ref.ordinal}`;
    if (touched.has(id)) continue;
    touched.add(id);
    const x = left.get(id);
    const y = right.get(id);
    const status = !x ? "added" : !y ? "removed"
      : x.digest === y.digest && x.from === y.from && x.to === y.to ? "unchanged" : "reissued";
    summary[status]++;
    if (status !== "unchanged" && changes.length < maximum) changes.push({ id, status, former: x ?? null, next: y ?? null });
  }
  return { comparable: true as const, order: now.order, unchangedSummary: old.portions === now.portions && old.weight === now.weight,
    recipients: [old.recipient, now.recipient], summary, changes, omitted: touched.size - summary.unchanged - changes.length };
}

export function preflight(registry: Registry, stall: string, order: string, date: number) {
  key(stall);
  key(order);
  const response = issue(registry, stall, order, date);
  if (!response.ok) return response;
  const wanted = new Set(response.certificate.originals.map(x => x.roll));
  const parts = response.certificate.tickets.reduce((n, row) => n + row.to - row.from, 0);
  const entire = Array.from(registry.originals).filter(([roll]) => wanted.has(roll))
    .reduce((n, [, file]) => n + file.raw.length, 0);
  const verdict = check(registry, response.certificate);
  return { ok: verdict.ok, order, date, recipient: response.certificate.recipient, portions: response.certificate.portions,
    physical: { count: wanted.size, sections: response.certificate.tickets.length, provenBytes: parts, fullRollBytes: entire }, verdict };
}
