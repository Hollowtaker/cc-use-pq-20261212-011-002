import { key, maxTime, sha, shape, value } from "../tickets/entries.js";
import { ROLL_CAP, type Citation } from "../tickets/roll.js";
import { type Registry, traces } from "../receiving/files.js";
import { pickup } from "../fair/pickup.js";

type ProofBody = {
  schema: "TRAY-CERT-1"; stall: string; order: string; recipient: string; date: number;
  portions: number; weight: number; tickets: Citation[];
  originals: { roll: number; digest: string }[];
};
export type Certificate = ProofBody & { proof: string };
const MAX_REFS = 1200;

function hash(input: unknown) {
  if (typeof input !== "string" || !/^[a-f0-9]{64}$/.test(input)) throw new RangeError("invalid certificate digest");
  return input;
}

function citation(raw: unknown): Citation {
  const record = shape(raw, ["roll", "ordinal", "from", "to", "digest"]);
  const from = value(record.from, 24, ROLL_CAP - 1, "ticket start");
  return { roll: value(record.roll, 1, 0xffffffff, "citation roll"),
    ordinal: value(record.ordinal, 1, 2400, "citation ordinal"),
    from, to: value(record.to, from + 1, ROLL_CAP, "ticket end"), digest: hash(record.digest) };
}

export function parseCertificate(input: unknown): Certificate {
  const row = shape(input, ["schema", "stall", "order", "recipient", "date", "portions", "weight", "tickets", "originals", "proof"]);
  if (row.schema !== "TRAY-CERT-1") throw new RangeError("unsupported certificate version");
  if (!Array.isArray(row.originals) || !row.originals.length || row.originals.length > 30) throw new RangeError("invalid source rolls");
  let previous = 0;
  const originals = row.originals.map(input => {
    const ref = shape(input, ["roll", "digest"]);
    const roll = value(ref.roll, previous + 1, 0xffffffff, "ordered roll ids");
    previous = roll;
    return { roll, digest: hash(ref.digest) };
  });
  if (!Array.isArray(row.tickets) || !row.tickets.length || row.tickets.length > MAX_REFS) {
    throw new RangeError("invalid certificate references");
  }
  const tickets = row.tickets.map(citation);
  const sorted = traces(tickets);
  if (sorted.length !== tickets.length || sorted.some((x, index) => x !== tickets[index])) {
    throw new RangeError("unsorted or duplicate ticket references");
  }
  const used = new Set(tickets.map(row => row.roll));
  if (used.size !== originals.length || originals.some(x => !used.has(x.roll))) throw new RangeError("unmatched certificate roll");
  const body: ProofBody = { schema: row.schema, stall: key(row.stall), order: key(row.order), recipient: key(row.recipient),
    date: value(row.date, 0, maxTime, "certificate time"), portions: value(row.portions, 1, 2000, "certificate counts"),
    weight: value(row.weight, 1, 1_000_000, "certificate weight"), tickets, originals };
  const proof = hash(row.proof);
  if (sha(JSON.stringify(body)) !== proof) throw new RangeError("certificate contents have changed");
  return { ...body, proof };
}

export function issue(registry: Registry, stall: string, order: string, date: number) {
  key(order);
  const view = pickup(registry, stall, date);
  if (!view.present) return { ok: false as const, reason: view.reason };
  const result = view.pickups.find(row => row.id === order);
  if (!result || result.state !== "cleared") return { ok: false as const, reason: "order is not cleared" };
  const tickets = result.evidence;
  if (tickets.length > MAX_REFS || tickets.some(ref => !registry.material(ref))) {
    return { ok: false as const, reason: "complete physical evidence cannot be confirmed" };
  }
  const originals = Array.from(new Set(tickets.map(row => row.roll))).map(roll => ({
    roll, digest: registry.originals.get(roll)!.format.fingerprint,
  }));
  const body: ProofBody = { schema: "TRAY-CERT-1", stall, order, recipient: result.recipient, date,
    portions: result.portions, weight: result.weight, tickets, originals };
  return { ok: true as const, certificate: { ...body, proof: sha(JSON.stringify(body)) } };
}

export function check(registry: Registry, input: unknown) {
  let receipt;
  try {
    receipt = parseCertificate(input);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { ok: false as const, reason: error.message };
  }
  const lost = receipt.originals.find(row => registry.originals.get(row.roll)?.format.fingerprint !== row.digest);
  if (lost) return { ok: false as const, reason: "certificate original missing or modified", roll: lost.roll };
  const absent = receipt.tickets.find(ref => !registry.material(ref));
  if (absent) return { ok: false as const, reason: "certificate section missing or modified", ref: absent };
  const now = issue(registry, receipt.stall, receipt.order, receipt.date);
  if (!now.ok || now.certificate.proof !== receipt.proof) return { ok: false as const, reason: "certificate no longer replays" };
  return { ok: true as const, recipient: receipt.recipient, portions: receipt.portions, weight: receipt.weight };
}
