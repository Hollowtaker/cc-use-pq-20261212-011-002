import assert from "node:assert/strict";
import { test } from "node:test";
import { rolls, tasting } from "../examples/fair.js";
import { key, sha, strip, tidy, value } from "../src/tickets/entries.js";
import { decode, encode, ROLL_CAP } from "../src/tickets/roll.js";
import { ingest, traces } from "../src/receiving/files.js";
import { batchOrigins, evidenceRanges, faults, sectionAt, transcribe } from "../src/receiving/diagnostic.js";
import { compareEditions, recheckContents } from "../src/receiving/restoration.js";
import { physicalProfile, validateCandidates } from "../src/receiving/quality.js";
import { physicalWindow } from "../src/receiving/window.js";

test("two ticket editions agree on business content and retain physical offsets", () => {
  const t = tasting();
  const entries = [t.stall, t.grain, t.claim, t.inspection, t.allocation, t.delivery];
  const encoded = [encode(14, 1, entries), encode(14, 2, entries)];
  const decoded = encoded.map(x => decode(x));
  assert.deepEqual(decoded[0].records.map(x => x.entry), entries);
  assert.deepEqual(decoded[1].records.map(x => x.entry), entries);
  assert.notEqual(decoded[0].fingerprint, decoded[1].fingerprint);
  for (const [index, roll] of decoded.entries()) {
    assert.equal(roll.id, 14);
    assert.equal(roll.complete, true);
    assert.equal(roll.records[0].at.from, 24);
    for (const row of roll.records) {
      assert.equal(row.at.digest, sha(encoded[index].subarray(row.at.from, row.at.to)));
    }
  }
});

test("unknown outer layout and out of bounds file lengths reject before intake", () => {
  const [file] = rolls();
  assert.throws(() => decode(file.subarray(0, 23)), /physical roll length/);
  assert.throws(() => decode(Buffer.alloc(ROLL_CAP + 1)), /physical roll length/);
  const unsupported = Buffer.from(file);
  unsupported[4] = 3;
  assert.throws(() => decode(unsupported), /invalid edition/);
  const magic = Buffer.from(file);
  magic[0] ^= 1;
  assert.throws(() => decode(magic), /ticket magic/);
  assert.throws(() => decode(Buffer.concat([file, Buffer.from(" ") ])), /unannounced bytes/);
});

test("ordinary cutoff at a partial final section preserves earlier complete records", () => {
  const raw = rolls()[2];
  const partial = raw.subarray(0, -3);
  const full = decode(raw);
  const found = decode(partial);
  assert.equal(found.complete, false);
  assert.deepEqual(found.records, full.records.slice(0, 1));
  assert.equal(found.faults[0].ordinal, 2);
  assert.equal(found.faults[0].from, full.records[0].at.to);
  assert.equal(found.faults[0].to, partial.length);
  assert.match(found.faults[0].reason, /section outside physical bounds/);
});

test("damage inside a trusted section leaves a later section readable", () => {
  const original = rolls()[2];
  const data = Buffer.from(original);
  const { from } = decode(data).records[0].at;
  data[from + 13] ^= 1;
  const outcome = decode(data);
  assert.equal(outcome.complete, false);
  assert.deepEqual(outcome.records.map(x => x.entry.type), ["delivery"]);
  assert.equal(outcome.faults[0].ordinal, 1);
  assert.equal(outcome.faults[0].reason, "section kind or checksum differs");
  const rejected = transcribe(data, 2);
  assert.equal(rejected.ok, false);
  assert.equal(recheckContents(data).ok, false);
});

test("a missing section header cannot nominate an unverified later boundary", () => {
  const raw = rolls()[1];
  const part = decode(raw).records[0];
  const clipped = raw.subarray(0, part.at.to + 5);
  const outcome = decode(clipped);
  assert.equal(outcome.faults[0].reason, "truncated section header");
  assert.equal(outcome.records[0].entry.type, "claim");
  const damaged = Buffer.from(raw);
  damaged[part.at.to] = 0;
  assert.equal(decode(damaged).faults[0].reason, "section boundary cannot be trusted");
});

test("ticket input verifies unique references and bounded typed fields", () => {
  const f = tasting();
  assert.equal(key("HALL-1"), "HALL-1");
  assert.equal(value(200, 1, 200, "portion"), 200);
  assert.throws(() => key("hall"), /ticket code/);
  assert.throws(() => value(0.5, 0, 200, "portion"), /invalid portion/);
  assert.throws(() => tidy("stall", { ...strip(f.stall), spare: true }), /unexpected ticket fields/);
  assert.throws(() => tidy("delivery", { ...strip(f.delivery), lots: ["TRAY-1", "TRAY-1"] }), /duplicate ticket reference/);
  assert.throws(() => tidy("allocation", { ...strip(f.allocation), servings: 1000, perServing: 2000 }), /allocation weight/);
});

test("equivalent transcriptions and missing records are different physical conclusions", () => {
  const clean = rolls()[0];
  const transformed = transcribe(clean, 2);
  assert.ok(transformed.ok);
  assert.equal(transformed.to, 2);
  assert.notEqual(transformed.digest, sha(clean));
  const compare = compareEditions(clean, transformed.content, 1);
  assert.ok(compare.paired);
  assert.deepEqual(compare.summary, { identical: 0, reencoded: 2, changed: 0, removed: 0, added: 0 });
  assert.equal(compare.omitted, 1);
  const impossible = compareEditions(clean, rolls()[1], 2);
  assert.deepEqual(impossible, { paired: false, reason: "roll ids do not match" });
  assert.equal(recheckContents(transformed.content).ok, true);
});

test("physical candidate review distinguishes duplicates, transcriptions and partially read variants", () => {
  const raw = rolls()[0];
  const result = transcribe(raw, 2);
  assert.ok(result.ok);
  const report = validateCandidates(raw, [raw, result.content, raw.subarray(0, -4), Buffer.alloc(24)], 3);
  assert.equal(report.exact, 1);
  assert.equal(report.matched, 1);
  assert.equal(report.incompatible, 2);
  assert.equal(report.omitted, 1);
  assert.deepEqual(report.observed.map(x => x.state), ["exact original", "same complete contents", "independent or incomplete"]);
});

test("duplicate files and same-number competing files have different archive states", () => {
  const contents = rolls();
  const normal = ingest([...contents, contents[0]]);
  const f = tasting();
  const competing = encode(1, 2, [f.stall, { ...f.grain, vendor: "OTHER" }]);
  const mixed = ingest([competing, ...contents]);
  assert.equal(faults(normal, 5).copies, 1);
  assert.equal(faults(mixed, 5).copies, 0);
  assert.equal(faults(mixed, 5).total, 2);
  assert.equal(normal.get("ingredient", "GRAIN")!.sources.length, 1);
  assert.equal(mixed.get("ingredient", "GRAIN"), undefined);
  assert.ok(mixed.rejected.every(x => x.roll === 1));
});

test("semantic conflicts retain both independent original citations", () => {
  const f = tasting();
  const alternate = encode(9, 2, [{ ...f.grain, weight: 3100 }]);
  const registry = ingest([...rolls(), alternate]);
  assert.equal(registry.get("ingredient", f.grain.id), undefined);
  assert.equal(registry.conflicts[0].identity, "ingredient/GRAIN");
  const batch = batchOrigins(registry, "BATCH", 2);
  assert.equal(batch.contested[0].identity, "ingredient/GRAIN");
  assert.deepEqual(batch.contested[0].refs.map(x => x.roll), [1, 9]);
  assert.equal(batch.omitted, 2);
});

test("window output preserves limits, distinct errors and enough offsets to recover actual citations", () => {
  const original = rolls();
  const partial = original[2].subarray(0, -3);
  const registry = ingest([original[0], original[1], partial]);
  const report = physicalWindow(registry, 3, 0, partial.length, 1);
  assert.ok(report.found);
  assert.equal(report.claimed, 1);
  assert.equal(report.unreadable, 1);
  assert.equal(report.omitted, 1);
  const checked = sectionAt(registry, 3, 1);
  assert.ok(checked.found);
  assert.deepEqual(registry.material(checked.position), partial.subarray(checked.position.from, checked.position.to));
  assert.equal(registry.material({ ...checked.position, digest: "0".repeat(64) }), null);
  assert.equal(sectionAt(registry, 3, 2).found, false);
  const merged = evidenceRanges([checked.position, checked.position]);
  assert.equal(merged.inflated, merged.actual * 2);
  assert.equal(traces([checked.position, checked.position]).length, 1);
  assert.equal(physicalProfile(registry, 1).layout.partial, 1);
});

test("every possible ordinary truncation of the sample rolls has a bounded reading outcome", () => {
  for (const raw of rolls()) {
    const complete = decode(raw);
    for (let cutoff = 0; cutoff < raw.length; cutoff++) {
      const candidate = raw.subarray(0, cutoff);
      if (cutoff < 24) {
        assert.throws(() => decode(candidate), /physical roll length/);
        continue;
      }
      const result = decode(candidate);
      assert.equal(result.complete, false);
      assert.deepEqual(result.records, complete.records.filter(row => row.at.to <= cutoff));
      assert.ok(result.faults.every(fault => fault.to <= cutoff));
      assert.ok(result.records.every(row => row.at.from < row.at.to));
    }
  }
});

test("a header encoded from zero records and an interrupted ticker are distinguishable", () => {
  const empty = encode(24, 2, []);
  const normal = decode(empty);
  assert.equal(normal.complete, true);
  assert.equal(normal.records.length, 0);
  assert.equal(normal.faults.length, 0);
  assert.equal(empty.length, 24);
  assert.throws(() => decode(empty.subarray(0, -1)), /physical roll length/);
  const reports = ingest([empty, rolls()[0]]);
  assert.equal(reports.originals.size, 2);
  assert.equal(physicalProfile(reports, 1).omitted, 1);
});
