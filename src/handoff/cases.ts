import { check, issue, type Certificate } from "./certificate.js";
import { ingest, type Registry } from "../receiving/files.js";
import { key, maxTime, sha, shape, value } from "../tickets/entries.js";
import { ROLL_CAP } from "../tickets/roll.js";

const BUDGET = 20 * 1024 * 1024;
const ORDER_MAX = 60;
type Selected = { stall: string; order: string; recipient: string };
type Packed = { title: string; files: Map<number, Buffer>; certificates: Certificate[] };

export function requests(input: unknown): Selected[] {
  if (!Array.isArray(input) || !input.length || input.length > ORDER_MAX) throw new RangeError("invalid shipment request count");
  const seen = new Set<string>();
  return input.map(unknown => {
    const row = shape(unknown, ["stall", "order", "recipient"]);
    const parsed = { stall: key(row.stall), order: key(row.order), recipient: key(row.recipient) };
    const identity = parsed.stall + "/" + parsed.order;
    if (seen.has(identity)) throw new RangeError("shipment order repeated");
    seen.add(identity);
    return parsed;
  });
}

export function planShipment(registry: Registry, orders: Selected[], date: number, ceiling: number) {
  value(date, 0, maxTime, "selection date");
  value(ceiling, 1, BUDGET, "shipment allowance");
  const packed = new Map<string, Packed>();
  const choices = [];
  let used = 0;
  for (const order of orders) {
    const receipt = issue(registry, order.stall, order.order, date);
    if (!receipt.ok || receipt.certificate.recipient !== order.recipient) {
      choices.push({ ...order, added: 0, status: "deferred", reason: receipt.ok ? "order belongs to another recipient" : receipt.reason });
      continue;
    }
    const group = packed.get(order.recipient) ?? { title: order.recipient, files: new Map<number, Buffer>(), certificates: [] };
    const add = receipt.certificate.originals.flatMap(({ roll }) => group.files.has(roll) ? []
      : [{ roll, raw: registry.originals.get(roll)!.raw }]);
    const amount = add.reduce((n, file) => n + file.raw.length, 0);
    if (amount + used > ceiling) {
      choices.push({ ...order, added: 0, status: "deferred", reason: "physical originals exceed remaining shipment allowance" });
      continue;
    }
    const proposed = new Map(group.files);
    for (const { roll, raw } of add) proposed.set(roll, raw);
    const recipientView = ingest(Array.from(proposed.values()));
    const certificates = group.certificates.concat(receipt.certificate);
    if (certificates.some(checked => !check(recipientView, checked).ok)) {
      choices.push({ ...order, added: 0, status: "deferred", reason: "shipment would change the replayed decisions" });
      continue;
    }
    group.certificates = certificates;
    group.files = proposed;
    packed.set(order.recipient, group);
    used += amount;
    choices.push({ ...order, added: amount, status: "packed", reason: null });
  }
  const groups = Array.from(packed.values()).map(row => ({
    recipient: row.title, certificates: row.certificates,
    files: Array.from(row.files).sort(([a], [b]) => a - b).map(([roll, raw]) => ({
      roll, bytes: raw.length, digest: sha(raw), content: raw.toString("base64"),
    })),
  }));
  return { choices, ceiling, used, remaining: ceiling - used, groups };
}

export function receiveShipment(input: unknown) {
  const plan = shape(input, ["choices", "ceiling", "used", "remaining", "groups"]);
  const cap = value(plan.ceiling, 1, BUDGET, "shipment ceiling");
  const expected = value(plan.used, 0, cap, "declared shipment");
  if (!Array.isArray(plan.groups) || plan.groups.length > ORDER_MAX) throw new RangeError("invalid shipment groups");
  const stored = new Set<string>();
  const outcomes = [];
  let used = 0;
  for (const raw of plan.groups) {
    const group = shape(raw, ["recipient", "certificates", "files"]);
    const recipient = key(group.recipient);
    if (stored.has(recipient)) throw new RangeError("duplicate shipment recipient");
    stored.add(recipient);
    if (!Array.isArray(group.files) || !group.files.length || group.files.length > 30
        || !Array.isArray(group.certificates) || !group.certificates.length || group.certificates.length > ORDER_MAX) {
      throw new RangeError("invalid shipment files or certificates");
    }
    const rollIds = new Set<number>();
    const physical = [];
    for (const rawFile of group.files) {
      const file = shape(rawFile, ["roll", "bytes", "digest", "content"]);
      const id = value(file.roll, 1, 0xffffffff, "shipment roll id");
      const length = value(file.bytes, 1, ROLL_CAP, "shipment roll length");
      if (rollIds.has(id)) throw new RangeError("shipment repeats a physical roll");
      rollIds.add(id);
      used += length;
      if (used > expected || used > cap) throw new RangeError("shipment exceeds declared budget");
      if (typeof file.content !== "string" || file.content.length !== Math.ceil(length / 3) * 4) throw new RangeError("wrong encoded shipment length");
      const decoded = Buffer.from(file.content, "base64");
      if (decoded.length !== length || decoded.toString("base64") !== file.content || sha(decoded) !== file.digest) {
        throw new RangeError("shipment evidence differs from the declaration");
      }
      physical.push(decoded);
    }
    const registry = ingest(physical);
    if (registry.originals.size !== rollIds.size || [...rollIds].some(id => !registry.originals.has(id))) {
      throw new RangeError("shipment roll identifiers do not match physical originals");
    }
    const results = group.certificates.map(x => {
      const received = check(registry, x);
      return received.ok && received.recipient !== recipient
        ? { ok: false as const, reason: "certificate was addressed to another recipient" } : received;
    });
    outcomes.push({ recipient, results });
  }
  if (used !== expected || plan.remaining !== cap - used) throw new RangeError("shipment totals differ");
  return { ok: outcomes.length > 0 && outcomes.every(row => row.results.every(x => x.ok)), used, outcomes };
}
