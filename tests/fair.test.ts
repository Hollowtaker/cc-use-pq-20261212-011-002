import assert from "node:assert/strict";
import { test } from "node:test";
import { rolls, tasting } from "../examples/fair.js";
import { encode } from "../src/tickets/roll.js";
import { ingest } from "../src/receiving/files.js";
import { batchIdentity, reviewBatch } from "../src/fair/inspection.js";
import { pickup, hallSummary } from "../src/fair/pickup.js";
import { allocationTrace, comparePickup } from "../src/fair/comparison.js";
import { clearanceProfile, contestedSummary, inspectorLog, recipientHistory, venueMaterials } from "../src/fair/reports.js";
import { batchAccount, investigateOrder, lotConflicts } from "../src/fair/reconcile.js";
import { stallCalendar, tagCoverage } from "../src/fair/coverage.js";
import { evaluateRecovered } from "../src/receiving/restoration.js";
import { check, issue } from "../src/handoff/certificate.js";

const name = "PAVILION";
const date = 250;

function serve(registry = ingest(rolls()), moment = date, stall = name) {
  const plan = pickup(registry, stall, moment);
  assert.ok(plan.present);
  return plan;
}

test("full business chain keeps stock, capacity, clearance and pickup visible", () => {
  const plan = serve();
  assert.equal(plan.hall, "HALL");
  assert.deepEqual(plan.stock.accepted.map(x => [x.id, x.weight]), [["AT-DOOR", 2000]]);
  assert.equal(plan.stock.inventory[0].available, 800);
  assert.equal(plan.stock.inventory[0].used, 1200);
  assert.equal(plan.stock.remainingPortions, 56);
  assert.equal(plan.pickups[0].weight, 1200);
  assert.equal(plan.pickups[0].portions, 24);
  assert.deepEqual(plan.dispatched, ["TRAY-1"]);
  assert.deepEqual(plan.pickups[0].evidence.map(x => x.roll), [1, 1, 2, 2, 3, 3]);
});

test("a claim by a different carrier remains visible and cannot feed a release", () => {
  const f = tasting();
  const plan = serve(ingest(rolls({ claim: { ...f.claim, carrier: "VISITOR" } })));
  assert.deepEqual(plan.stock.inventory, []);
  assert.deepEqual(plan.stock.rejected.map(x => [x.id, x.reason]), [
    ["AT-DOOR", "carrier differs from declared supplier"],
    ["TRAY-1", "allocation exceeds received stock"],
  ]);
  assert.equal(plan.pickups[0].state, "deferred");
  assert.equal(plan.pickups[0].weight, 0);
  assert.equal(plan.pickups[0].portions, 0);
});

test("the stall capacity and received weight are enforced independently", () => {
  const f = tasting();
  const limited = serve(ingest(rolls({ stall: { ...f.stall, capacity: 20 } })));
  assert.equal(limited.stock.rejected[0].reason, "stall portion allowance exceeded");
  assert.equal(limited.stock.inventory[0].available, 2000);
  const gross = serve(ingest(rolls({ claim: { ...f.claim, weight: 1000 } })));
  assert.equal(gross.stock.rejected[0].reason, "allocation exceeds received stock");
  assert.equal(gross.stock.remainingPortions, 80);
  assert.equal(gross.stock.inventory[0].available, 1000);
});

test("another stall can claim the same batch only up to the supplier declaration", () => {
  const f = tasting();
  const other = { ...f.stall, id: "ANOTHER" };
  const extra = encode(10, 1, [other, { ...f.claim, id: "CONTENDER", stall: other.id, at: 70, weight: 1300 }]);
  const registry = ingest([...rolls(), extra]);
  const plan = serve(registry);
  assert.equal(plan.stock.rejected[0].reason, "claim exceeds remaining declared stock");
  const report = batchAccount(registry, "BATCH", date, 10);
  assert.equal(report.declared, 3200);
  assert.equal(report.counts.filed, 1300);
  assert.equal(report.notReceived, 1900);
  assert.equal(report.waitingPickup, 0);
  assert.equal(report.counts.pending, 1);
});

test("qualified screening must cover every declared tag and be independent", () => {
  const f = tasting();
  const g = { ...f.grain, tags: ["WHEAT", "SESAME"] };
  const registry = ingest(rolls({ grain: g }));
  const batch = batchIdentity(registry, g.batch);
  assert.ok(batch.ok);
  assert.deepEqual(reviewBatch(registry, f.stall, batch, 150).reasons, ["tag not reviewed: SESAME"]);
  const independent = ingest(rolls({ inspection: { ...f.inspection, inspector: f.stall.organizer } }));
  assert.equal(serve(independent).stock.rejected[0].reason, "no independent screening");
  const inspection = inspectorLog(independent, f.stall.organizer, 0, 190, 3);
  assert.equal(inspection.totals.outOfScope, 1);
  assert.equal(inspection.rows[0].actual, "outside independence requirement");
});

test("a later current hold blocks pickup without erasing the earlier valid allocation", () => {
  const f = tasting();
  const hold = encode(9, 1, [{ ...f.inspection, id: "LATER", at: 190, status: "hold" }]);
  const registry = ingest([hold, ...rolls()]);
  const before = serve(registry, 170);
  const after = serve(registry);
  assert.equal(before.stock.allocated[0].id, f.allocation.id);
  assert.equal(before.pickups.length, 0);
  assert.equal(after.stock.allocated.length, 1);
  assert.deepEqual(after.pickups[0].reasons, ["batch clearance missing for delivery"]);
  const visibility = clearanceProfile(registry, name, "BATCH", 80, 200, 8);
  assert.ok(visibility.available);
  assert.equal(visibility.openSeconds, 100);
  assert.equal(visibility.heldSeconds, 20);
  assert.deepEqual(visibility.rows.map(row => [row.start, row.cleared]), [[80, false], [90, true], [190, false]]);
});

test("receipt shared by two requested shipments is only allocated once", () => {
  const f = tasting();
  const another = encode(4, 2, [{ ...f.delivery, id: "MOVE-OTHER", at: 197, recipient: "GUEST" }]);
  const archive = ingest([...rolls(), another]);
  const plan = serve(archive);
  assert.deepEqual(plan.pickups.map(x => [x.recipient, x.state]), [["TEAM", "cleared"], ["GUEST", "deferred"]]);
  assert.deepEqual(plan.pickups[1].reasons, ["lot cannot be handed over: TRAY-1"]);
  const report = lotConflicts(archive, date, 10);
  assert.equal(report.total, 1);
  assert.equal(report.conflicts[0].winner, "MOVE-1");
  assert.deepEqual(report.conflicts[0].deferred, ["MOVE-OTHER"]);
  const trace = investigateOrder(archive, name, "MOVE-OTHER", date);
  assert.ok(trace.found);
  assert.equal(trace.lots[0].assignedTo, "MOVE-1");
  assert.equal(trace.lots[0].allowedPortions, 24);
});

test("copy changes are visible in historical readback, with bounded details", () => {
  const f = tasting();
  const before = ingest(rolls());
  const adjusted = ingest(rolls({ delivery: { ...f.delivery, recipient: f.grain.vendor } }));
  const views = comparePickup(before, adjusted, name, 240, 250, 1);
  assert.equal(views.stats.changed, 1);
  assert.equal(views.earlierPortions, 24);
  assert.equal(views.currentPortions, 0);
  assert.equal(views.delta[0].current?.state, "deferred");
  assert.equal(views.delta[0].current?.reasons[0], "recipient is not independent");
  assert.throws(() => comparePickup(before, adjusted, name, 251, 250, 1), /later date/);
});

test("a valid replacement of a truncated screening opens only the matching business flow", () => {
  const raw = rolls();
  const cut = raw[1].subarray(0, -4);
  const partial = [raw[0], cut, raw[2]];
  const restored = evaluateRecovered(partial, raw[1], name, date, 4);
  assert.ok(restored.accepted);
  assert.deepEqual(restored.restored.map(x => x.ordinal), [2]);
  assert.equal(restored.changes.stats.changed, 1);
  assert.equal(restored.changes.delta[0].previous?.state, "deferred");
  assert.equal(restored.changes.delta[0].current?.state, "cleared");
  assert.equal(evaluateRecovered(raw, raw[1], name, date, 4).accepted, false);
  const f = tasting();
  const replaced = encode(2, 2, [{ ...f.claim, weight: 3200 }, f.inspection]);
  const denial = evaluateRecovered(partial, replaced, name, date, 4);
  assert.equal(denial.accepted, false);
  assert.equal(denial.reason, "candidate rewrites an intact section");
});

test("reports preserve delivered and unallocated amounts across venue views", () => {
  const registry = ingest(rolls());
  assert.deepEqual(hallSummary(registry, "HALL", date, 1).totals, { stalls: 1, served: 1, deferred: 0, weight: 1200, portions: 24 });
  const venues = venueMaterials(registry, "HALL", date, 1);
  assert.deepEqual(venues.total, { claimed: 2000, used: 1200, delivered: 1200 });
  assert.equal(venues.rows[0].remaining, 800);
  assert.ok(venues.rows[0].coverage.actual > 0);
  const history = recipientHistory(registry, "TEAM", date, 1);
  assert.deepEqual(history.total, { requested: 1, fulfilled: 1, weight: 1200, portions: 24 });
  const trace = allocationTrace(registry, name, "BATCH", date, 1);
  assert.equal(trace.previous, 2000);
  assert.equal(trace.available, 800);
  assert.equal(trace.sent, 1);
  assert.equal(trace.rows[0].delivered, true);
});

test("calendar and metadata views avoid confusing an unconfirmed label with delivered portions", () => {
  const f = tasting();
  const raw = [...rolls(), encode(8, 1, [{ ...f.stall, id: "ALONGSIDE", open: 200, close: 550 }])];
  const registry = ingest(raw);
  const calendar = stallCalendar(registry, "HALL", 170, 450, 10);
  assert.equal(calendar.peak, 2);
  assert.equal(calendar.seconds, 280);
  assert.deepEqual(calendar.coverage.map(x => x.open), [1, 2, 1]);
  const selected = tagCoverage(registry, "HALL", "WHEAT", date, 3);
  assert.deepEqual(selected.totals, { matched: 1, confirmed: 1, waiting: 0, grams: 1200, portions: 24 });
  assert.equal(selected.reports[0].verified, 1);
  assert.equal(tagCoverage(registry, "HALL", "SESAME", date, 3).totals.confirmed, 0);
  const different = ingest([...raw, encode(9, 1, [{ ...f.grain, product: "OTHER" }])]);
  assert.equal(contestedSummary(different, "BATCH", 3).count, 1);
});

// A truncated sample keeps an original's bytes, so it is the same physical
// copy. Order and repeated delivery must not change the roll identity or the
// remaining amounts.
test("a truncated sample of a roll is the same physical copy wherever it appears in the group", () => {
  const raw = rolls();
  const cut = raw[1].subarray(0, -4);
  const orders = [
    [raw[0], raw[1], raw[2]],
    [raw[0], cut, raw[1], raw[2]],
    [raw[2], raw[1], cut, raw[0]],
    [cut, raw[2], raw[1], raw[0], raw[1]],
  ];
  const baseline = serve(ingest(orders[0]!));
  for (const group of orders) {
    const registry = ingest(group);
    assert.deepEqual([...registry.originals.keys()].sort(), [1, 2, 3]);
    assert.equal(registry.rejected.length, 0);
    const plan = serve(registry);
    assert.deepEqual(plan.stock.inventory.map(x => [x.filed, x.used]), [[2000, 1200]]);
    assert.equal(plan.stock.remainingPortions, baseline.stock.remainingPortions);
    assert.deepEqual(plan.pickups.map(x => [x.id, x.state, x.weight]), [["MOVE-1", "cleared", 1200]]);
  }
});

test("same-number files that are not the same physical copy are still refused", () => {
  const f = tasting();
  const competing = encode(1, 2, [f.stall, { ...f.grain, vendor: "OTHER" }]);
  const mixed = ingest([competing, ...rolls()]);
  assert.equal(mixed.get("ingredient", "GRAIN"), undefined);
  assert.ok(mixed.rejected.every(x => x.roll === 1));
});

function twin(hall: string, id: string, base: number, supply: number, claimed: number, servings = 24) {
  const f = tasting();
  const stall = { ...f.stall, id: id + "-STALL", hall };
  const grain = { ...f.grain, id: id + "-GRAIN", batch: "SHARED", weight: supply };
  const claim = { ...f.claim, id: id + "-CLAIM", stall: stall.id, batch: "SHARED", at: 80, weight: claimed };
  const screening = { ...f.inspection, id: id + "-INSP", stall: stall.id, batch: "SHARED", at: 90 };
  const allocation = { ...f.allocation, id: id + "-TRAY", stall: stall.id, batch: "SHARED", at: 140, servings };
  const delivery = { ...f.delivery, id: id + "-MOVE", stall: stall.id, batch: "SHARED", at: 195,
    lots: [allocation.id], recipient: "R-" + id };
  return [encode(base, 1, [stall, grain]), encode(base + 1, 2, [claim, screening]),
    encode(base + 2, 1, [allocation, delivery])];
}

test("two areas with the same batch name keep independent supply, review and handoffs", () => {
  const registry = ingest([...twin("HALL-A", "A", 1, 2000, 2000, 24), ...twin("HALL-B", "B", 11, 3200, 3000, 30)]);
  const first = serve(registry, date, "A-STALL");
  const second = serve(registry, date, "B-STALL");
  assert.deepEqual(first.stock.inventory.map(x => [x.filed, x.used]), [[2000, 1200]]);
  assert.deepEqual(second.stock.inventory.map(x => [x.filed, x.used]), [[3000, 1500]]);
  assert.deepEqual(first.pickups.map(x => [x.id, x.state, x.weight]), [["A-MOVE", "cleared", 1200]]);
  assert.deepEqual(second.pickups.map(x => [x.id, x.state, x.weight]), [["B-MOVE", "cleared", 1500]]);
  const account = batchAccount(registry, "SHARED", date, 10);
  assert.deepEqual(account.areas.map(x => [x.hall, x.declared, x.filed, x.used, x.delivered]),
    [["HALL-A", 2000, 2000, 1200, 1200], ["HALL-B", 3200, 3000, 1500, 1500]]);
  assert.equal(account.declared, 5200);
});

test("a declaration carried on one area's rolls cannot be borrowed by name in another area", () => {
  const f = tasting();
  const registry = ingest([
    encode(1, 1, [{ ...f.stall, id: "A-STALL", hall: "HALL-A" }, f.grain]),
    encode(2, 1, [{ ...f.stall, id: "B-STALL", hall: "HALL-B" }]),
    encode(3, 2, [{ ...f.claim, id: "B-CLAIM", stall: "B-STALL", batch: "BATCH", at: 80, weight: 2000 }]),
  ]);
  const owner = serve(registry, date, "A-STALL");
  assert.equal(owner.stock.rejected.length, 0);
  const other = serve(registry, date, "B-STALL");
  assert.deepEqual(other.stock.inventory, []);
  assert.deepEqual(other.stock.rejected.map(x => [x.id, x.reason]), [["B-CLAIM", "batch lacks a declaration"]]);
});

test("a declaration with no area origin stays a supplier record usable by any area", () => {
  const f = tasting();
  const registry = ingest([
    encode(1, 1, [f.grain]),
    encode(2, 1, [{ ...f.stall, id: "B-STALL", hall: "HALL-B" }]),
    encode(3, 2, [{ ...f.claim, id: "B-CLAIM", stall: "B-STALL", batch: "BATCH", at: 80, weight: 2000 }]),
  ]);
  const other = serve(registry, date, "B-STALL");
  assert.deepEqual(other.stock.inventory.map(x => [x.batch, x.filed]), [["BATCH", 2000]]);
  assert.deepEqual(other.stock.rejected, []);
});

test("a shortage in one area does not erase another area's valid intake", () => {
  const f = tasting();
  const registry = ingest([
    ...twin("HALL-A", "A", 1, 1000, 1000, 10),
    encode(11, 1, [{ ...f.stall, id: "B-STALL", hall: "HALL-B" }, { ...f.grain, id: "B-GRAIN", batch: "SHARED", weight: 2000 }]),
    encode(12, 2, [{ ...f.claim, id: "B-CLAIM", stall: "B-STALL", batch: "SHARED", at: 80, weight: 2000 }]),
  ]);
  assert.deepEqual(serve(registry, date, "A-STALL").pickups.map(x => x.state), ["cleared"]);
  assert.deepEqual(serve(registry, date, "B-STALL").stock.inventory.map(x => [x.filed, x.used]), [[2000, 0]]);
  const account = batchAccount(registry, "SHARED", date, 10);
  assert.deepEqual(account.areas.map(x => [x.hall, x.declared, x.filed]), [["HALL-A", 1000, 1000], ["HALL-B", 2000, 2000]]);
});

test("a receiver can only replay from material it actually holds", () => {
  const f = tasting();
  const raw = rolls();
  const competing = encode(2, 1, [f.claim, f.inspection]);
  const registry = ingest(raw);
  const certificate = issue(registry, name, "MOVE-1", date);
  assert.ok(certificate.ok);
  const sample = ingest([raw[0], raw[2]]);
  assert.equal(check(sample, certificate.certificate).ok, false);
  assert.equal(evaluateRecovered([raw[0], raw[2], competing], raw[1], name, date, 4).accepted, false);
});
