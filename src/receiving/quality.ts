import { ROLL_CAP, decode } from "../tickets/roll.js";
import { value } from "../tickets/entries.js";
import type { Registry } from "./files.js";

export function physicalProfile(registry: Registry, maximum: number) {
  value(maximum, 1, 200, "physical inventory limit");
  const layout = { direct: 0, transformed: 0, complete: 0, partial: 0 };
  const totals = { bytes: 0, sections: 0, faults: 0, unreadableBytes: 0 };
  const rows = [];
  for (const [number, row] of registry.originals) {
    const found = row.format;
    if (found.edition === 1) layout.direct++;
    else layout.transformed++;
    if (found.complete) layout.complete++;
    else layout.partial++;
    totals.bytes += row.raw.length;
    totals.sections += found.records.length;
    totals.faults += found.faults.length;
    const loss = found.faults.reduce((n, gap) => n + gap.to - gap.from, 0);
    totals.unreadableBytes += loss;
    if (rows.length < maximum) {
      rows.push({ roll: number, bytes: row.raw.length, edition: found.edition, complete: found.complete,
        checksum: found.fingerprint, sections: found.records.length, unreadableBytes: loss,
        firstRecord: found.records[0]?.at.from ?? null, endOfLast: found.records.at(-1)?.at.to ?? null });
    }
  }
  return { layout, totals, rows, omitted: registry.originals.size - rows.length, ignored: registry.rejected.length };
}

export function validateCandidates(clean: Buffer, candidates: readonly Buffer[], maximum: number) {
  value(maximum, 1, 200, "candidate listing allowance");
  if (!candidates.length || candidates.length > 30 || candidates.some(raw => raw.length > ROLL_CAP)) {
    throw new RangeError("wrong number or size of physical candidates");
  }
  const base = decode(clean);
  if (!base.complete) throw new RangeError("comparison original is incomplete");
  const observed = [];
  let exact = 0, matched = 0, incompatible = 0;
  const compare = JSON.stringify(base.records.map(row => row.entry));
  for (const [position, material] of candidates.entries()) {
    let outcome;
    try {
      const candidate = decode(material);
      const current = JSON.stringify(candidate.records.map(row => row.entry));
      if (candidate.fingerprint === base.fingerprint) {
        exact++;
        outcome = { position, state: "exact original", roll: candidate.id, edition: candidate.edition, notes: [] };
      } else if (candidate.complete && candidate.id === base.id && current === compare) {
        matched++;
        outcome = { position, state: "same complete contents", roll: candidate.id, edition: candidate.edition, notes: [] };
      } else {
        incompatible++;
        outcome = { position, state: "independent or incomplete", roll: candidate.id, edition: candidate.edition, notes: candidate.faults };
      }
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      incompatible++;
      outcome = { position, state: "unrecognized", roll: null, edition: null, notes: [error.message] };
    }
    if (observed.length < maximum) observed.push(outcome);
  }
  return { roll: base.id, exact, matched, incompatible, observed, omitted: candidates.length - observed.length };
}
