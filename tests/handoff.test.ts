import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { rolls, tasting } from "../examples/fair.js";
import { encode } from "../src/tickets/roll.js";
import { ingest, load } from "../src/receiving/files.js";
import { locateTicket } from "../src/receiving/window.js";
import { check, issue, parseCertificate } from "../src/handoff/certificate.js";
import { planShipment, receiveShipment, requests } from "../src/handoff/cases.js";
import { compareProofs, preflight, stateOfProof } from "../src/handoff/traceback.js";
import { command } from "../src/main.js";

const info = { stall: "PAVILION", order: "MOVE-1", recipient: "TEAM" };
const cutoff = 250;

function valid() {
  const raw = rolls();
  const registry = ingest(raw);
  const amount = raw.reduce((n, row) => n + row.length, 0);
  const created = issue(registry, info.stall, info.order, cutoff);
  assert.ok(created.ok);
  return { raw, registry, amount, receipt: created.certificate };
}

test("certificate gives the exact reproducible source and recipient information", () => {
  const { raw, registry, receipt } = valid();
  assert.equal(receipt.stall, info.stall);
  assert.equal(receipt.portions, 24);
  assert.equal(receipt.weight, 1200);
  assert.equal(receipt.date, cutoff);
  assert.deepEqual(parseCertificate(receipt), receipt);
  assert.deepEqual(receipt.originals.map(x => x.roll), [1, 2, 3]);
  assert.deepEqual(check(registry, receipt), { ok: true, recipient: "TEAM", portions: 24, weight: 1200 });
  assert.deepEqual(check(ingest([...raw.toReversed(), raw[0]]), receipt), check(registry, receipt));
  assert.equal(issue(registry, info.stall, "MISSING", cutoff).ok, false);
});

test("tampered fields do not pass as credible old paperwork", () => {
  const { registry, receipt } = valid();
  assert.deepEqual(check(registry, { ...receipt, weight: receipt.weight + 1 }),
    { ok: false, reason: "certificate contents have changed" });
  assert.deepEqual(check(registry, { ...receipt, schema: "TRAY-OLD" }),
    { ok: false, reason: "unsupported certificate version" });
  assert.throws(() => parseCertificate({ ...receipt, tickets: [...receipt.tickets, receipt.tickets[0]] }), /duplicate ticket references/);
  assert.throws(() => parseCertificate({ ...receipt, originals: receipt.originals.slice(1) }), /unmatched certificate roll/);
  assert.throws(() => parseCertificate({ ...receipt, originals: receipt.originals.toReversed() }), /ordered roll ids/);
});

test("an altered archive can be independently diagnosed without changing the certificate", () => {
  const { raw, receipt } = valid();
  const partial = ingest([raw[0], raw[1], raw[2].subarray(0, -5)]);
  const view = stateOfProof(partial, receipt, 2);
  assert.equal(view.verdict.ok, false);
  assert.equal(view.totals["range missing"], 1);
  assert.equal(view.totals["different roll"], 1);
  assert.equal(view.totals.verified, 4);
  assert.equal(view.omitted, 4);
  assert.deepEqual(check(partial, receipt), { ok: false, reason: "certificate original missing or modified", roll: 3 });
  const first = receipt.tickets.find(ref => ref.roll === 3)!;
  const physical = locateTicket(partial, 3, first.from);
  assert.ok(physical.found);
  assert.equal(physical.relative, 0);
  assert.equal(physical.entry.type, "allocation");
  const missing = locateTicket(partial, 3, first.to);
  assert.equal(missing.found, false);
  assert.equal(missing.reason, "section outside physical bounds");
});

test("proof comparison identifies reissued physical rows and preserves identical totals", () => {
  const { raw, amount, receipt } = valid();
  const f = tasting();
  const revised = [raw[0], encode(2, 1, [f.claim, f.inspection]), raw[2]];
  const next = issue(ingest(revised), info.stall, info.order, cutoff);
  assert.ok(next.ok);
  const diff = compareProofs(receipt, next.certificate, 1);
  assert.ok(diff.comparable);
  assert.equal(diff.unchangedSummary, true);
  assert.deepEqual(diff.summary, { unchanged: 4, reissued: 2, removed: 0, added: 0 });
  assert.equal(diff.omitted, 1);
  const status = preflight(ingest(raw), info.stall, info.order, cutoff);
  assert.ok(status.ok);
  assert.equal(status.physical.fullRollBytes, amount);
  assert.equal(status.physical.sections, 6);
  assert.equal(status.physical.provenBytes, amount - 3 * 24);
});

test("shipping allowance charges physical roll bytes and retains under-budget orders", () => {
  const { registry, amount } = valid();
  const required = planShipment(registry, [info], cutoff, amount);
  assert.equal(required.used, amount);
  assert.equal(required.remaining, 0);
  assert.equal(required.choices[0].status, "packed");
  assert.equal(required.groups[0].files.length, 3);
  const confirmed = receiveShipment(required);
  assert.ok(confirmed.ok);
  assert.deepEqual(confirmed.outcomes[0].results, [{ ok: true, recipient: "TEAM", portions: 24, weight: 1200 }]);
  const short = planShipment(registry, [info], cutoff, amount - 1);
  assert.equal(short.choices[0].status, "deferred");
  assert.equal(short.groups.length, 0);
  assert.equal(short.used, 0);
  const wrong = planShipment(registry, [{ ...info, recipient: "OTHER" }], cutoff, amount);
  assert.equal(wrong.choices[0].reason, "order belongs to another recipient");
});

test("receiving a package validates physical bounds, duplicate rolls and declared totals", () => {
  const { registry, amount } = valid();
  const ready = planShipment(registry, [info], cutoff, amount);
  const group = ready.groups[0];
  assert.throws(() => receiveShipment({ ...ready, groups: [group, group] }), /duplicate shipment recipient/);
  assert.throws(() => receiveShipment({ ...ready, groups: [{ ...group, files: [...group.files, group.files[0]] }] }), /repeats a physical roll/);
  assert.throws(() => receiveShipment({ ...ready, remaining: 1 }), /shipment totals differ/);
  const shortened = { ...group.files[0], content: group.files[0].content.slice(4) };
  assert.throws(() => receiveShipment({ ...ready, groups: [{ ...group, files: [shortened, ...group.files.slice(1)] }] }), /encoded shipment length/);
  assert.throws(() => requests([info, info]), /shipment order repeated/);
  assert.throws(() => requests([{ ...info, note: "wrong contract" }]), /unexpected ticket fields/);
});

test("physical workflow runs through the normal offline CLI with independent file outputs", async () => {
  const base = await mkdtemp(join(tmpdir(), "ticket-roll-"));
  try {
    const { raw, receipt, amount } = valid();
    const files = raw.map((_, i) => join(base, "roll-" + i));
    const cert = join(base, "certificate.json");
    const shipment = join(base, "shipment.json");
    const order = join(base, "request.json");
    await Promise.all(files.map((path, index) => writeFile(path, raw[index])));
    await writeFile(order, JSON.stringify([info]));
    const saved = await command(["certificate", info.stall, info.order, "250", cert, ...files]);
    assert.ok(typeof saved === "object" && "ok" in saved && saved.ok);
    assert.deepEqual(JSON.parse(await readFile(cert, "utf8")), receipt);
    await assert.rejects(command(["certificate", info.stall, info.order, "250", cert, ...files]), { code: "EEXIST" });
    assert.deepEqual(await command(["verify", cert, ...files.toReversed()]), { ok: true, recipient: "TEAM", portions: 24, weight: 1200 });
    const plan = await command(["shipment", order, "250", String(amount), ...files]);
    await writeFile(shipment, JSON.stringify(plan));
    const received = await command(["receive", shipment]);
    assert.ok(typeof received === "object" && "ok" in received && received.ok);
    await assert.rejects(load(files[0], raw[0].length - 1), /physical intake limits/);
    const child = join(base, "different");
    await mkdir(child);
    await assert.rejects(load(child, 1024), /physical intake limits/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("the regular shipping view never combines unrelated ready and unsent orders", () => {
  const { raw, amount } = valid();
  const f = tasting();
  const unresolved = encode(6, 2, [{ ...f.delivery, id: "INCOMPLETE", lots: ["OTHER-LOT"] }]);
  const registry = ingest([...raw, unresolved]);
  const decisions = planShipment(registry, [info, { ...info, order: "INCOMPLETE" }], cutoff, amount);
  assert.equal(decisions.groups.length, 1);
  assert.equal(decisions.groups[0].certificates.length, 1);
  assert.deepEqual(decisions.choices.map(row => row.status), ["packed", "deferred"]);
  assert.equal(decisions.used, amount);
});
