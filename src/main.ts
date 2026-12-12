import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { key, maxTime, value } from "./tickets/entries.js";
import { ROLL_CAP } from "./tickets/roll.js";
import { intake, load } from "./receiving/files.js";
import { batchOrigins, faults, sectionAt, transcribe } from "./receiving/diagnostic.js";
import { compareEditions, evaluateRecovered, recheckContents } from "./receiving/restoration.js";
import { checkStallStock } from "./fair/stock.js";
import { allocationTrace, comparePickup } from "./fair/comparison.js";
import { hallSummary, pickup } from "./fair/pickup.js";
import { check, issue } from "./handoff/certificate.js";
import { planShipment, receiveShipment, requests } from "./handoff/cases.js";
import { clearanceProfile, contestedSummary, inspectorLog, recipientHistory, venueMaterials } from "./fair/reports.js";
import { locateTicket, physicalWindow } from "./receiving/window.js";
import { batchAccount, investigateOrder, lotConflicts } from "./fair/reconcile.js";
import { compareProofs, preflight, stateOfProof } from "./handoff/traceback.js";
import { stallCalendar, tagCoverage } from "./fair/coverage.js";
import { physicalProfile, validateCandidates } from "./receiving/quality.js";

const help = [
  "faults LIMIT FILE...",
  "profile LIMIT FILE...",
  "candidate-rolls LIMIT ORIGINAL FILE...",
  "material BATCH LIMIT FILE...",
  "section ROLL ORDINAL FILE...",
  "window ROLL FROM TO LIMIT FILE...",
  "locate ROLL OFFSET FILE...",
  "check-roll FILE",
  "edition-diff LIMIT OLDER NEWER",
  "convert EDITION SOURCE TARGET",
  "stock STALL TIME FILE...",
  "pickup STALL TIME FILE...",
  "trace STALL BATCH TIME LIMIT FILE...",
  "hall HALL TIME LIMIT FILE...",
  "materials HALL TIME LIMIT FILE...",
  "inspect INSPECTOR FROM TO LIMIT FILE...",
  "recipient RECIPIENT TIME LIMIT FILE...",
  "clearance STALL BATCH FROM TO LIMIT FILE...",
  "disputes BATCH LIMIT FILE...",
  "account BATCH TIME LIMIT FILE...",
  "investigate STALL ORDER TIME FILE...",
  "lot-conflicts TIME LIMIT FILE...",
  "calendar HALL FROM TO LIMIT FILE...",
  "tag HALL TAG TIME LIMIT FILE...",
  "compare STALL FROM TO LIMIT OLD... -- NEW...",
  "recovery STALL TIME LIMIT CANDIDATE FILE...",
  "certificate STALL ORDER TIME OUTPUT FILE...",
  "verify CERTIFICATE FILE...",
  "proof-state CERTIFICATE LIMIT FILE...",
  "proof-diff LIMIT OLDER NEWER",
  "preflight STALL ORDER TIME FILE...",
  "shipment REQUESTS TIME BYTES FILE...",
  "receive SHIPMENT",
].join("\n");

function number(text: string, maximum: number, name: string, minimum = 1) {
  if (!/^(0|[1-9][0-9]{0,9})$/.test(text)) throw new RangeError("invalid " + name);
  return value(Number(text), minimum, maximum, name);
}

const reportLimit = (raw: string) => number(raw, 200, "result limit");
const time = (raw: string) => number(raw, maxTime, "event time", 0);

async function document(path: string, maximum = 4 * 1024 * 1024) {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await load(path, maximum))) as unknown;
}

export async function command(args: string[]) {
  const [action, ...fields] = args;
  switch (action) {
    case undefined:
    case "--help": return help;
    case "faults": return faults(await intake(fields.slice(1)), reportLimit(fields[0]));
    case "profile": return physicalProfile(await intake(fields.slice(1)), reportLimit(fields[0]));
    case "candidate-rolls": {
      const candidatePaths = fields.slice(2);
      if (!candidatePaths.length || candidatePaths.length > 30) throw new RangeError("wrong candidate count");
      const files = [];
      let budget = 20 * 1024 * 1024;
      for (const path of candidatePaths) {
        const file = await load(path, Math.min(ROLL_CAP, budget));
        files.push(file);
        budget -= file.length;
      }
      return validateCandidates(await load(fields[1], ROLL_CAP), files, reportLimit(fields[0]));
    }
    case "material": return batchOrigins(await intake(fields.slice(2)), key(fields[0]), reportLimit(fields[1]));
    case "section": return sectionAt(await intake(fields.slice(2)), number(fields[0], 0xffffffff, "roll"), number(fields[1], 2400, "ordinal"));
    case "window": return physicalWindow(await intake(fields.slice(4)), number(fields[0], 0xffffffff, "roll"),
      number(fields[1], ROLL_CAP, "beginning", 0), number(fields[2], ROLL_CAP, "end"), reportLimit(fields[3]));
    case "locate": return locateTicket(await intake(fields.slice(2)), number(fields[0], 0xffffffff, "roll"),
      number(fields[1], ROLL_CAP - 1, "offset", 0));
    case "check-roll": return recheckContents(await load(fields[0], ROLL_CAP));
    case "edition-diff": return compareEditions(await load(fields[1], ROLL_CAP), await load(fields[2], ROLL_CAP), reportLimit(fields[0]));
    case "convert": {
      const result = transcribe(await load(fields[1], ROLL_CAP), number(fields[0], 2, "edition") as 1 | 2);
      if (!result.ok) return result;
      const { content, ...summary } = result;
      await writeFile(fields[2], content, { flag: "wx" });
      return { ...summary, bytes: content.length };
    }
    case "stock": {
      const registry = await intake(fields.slice(2));
      const found = registry.get("stall", key(fields[0]));
      return found ? checkStallStock(registry, found.entry, time(fields[1])) : { found: false, reason: "stall unavailable" };
    }
    case "pickup": return pickup(await intake(fields.slice(2)), key(fields[0]), time(fields[1]));
    case "trace": return allocationTrace(await intake(fields.slice(4)), key(fields[0]), key(fields[1]), time(fields[2]), reportLimit(fields[3]));
    case "hall": return hallSummary(await intake(fields.slice(3)), key(fields[0]), time(fields[1]), reportLimit(fields[2]));
    case "materials": return venueMaterials(await intake(fields.slice(3)), key(fields[0]), time(fields[1]), reportLimit(fields[2]));
    case "inspect": return inspectorLog(await intake(fields.slice(4)), key(fields[0]), time(fields[1]), time(fields[2]), reportLimit(fields[3]));
    case "recipient": return recipientHistory(await intake(fields.slice(3)), key(fields[0]), time(fields[1]), reportLimit(fields[2]));
    case "clearance": return clearanceProfile(await intake(fields.slice(5)), key(fields[0]), key(fields[1]), time(fields[2]), time(fields[3]), reportLimit(fields[4]));
    case "disputes": return contestedSummary(await intake(fields.slice(2)), key(fields[0]), reportLimit(fields[1]));
    case "account": return batchAccount(await intake(fields.slice(3)), key(fields[0]), time(fields[1]), reportLimit(fields[2]));
    case "investigate": return investigateOrder(await intake(fields.slice(3)), key(fields[0]), key(fields[1]), time(fields[2]));
    case "lot-conflicts": return lotConflicts(await intake(fields.slice(2)), time(fields[0]), reportLimit(fields[1]));
    case "calendar": return stallCalendar(await intake(fields.slice(4)), key(fields[0]), time(fields[1]), time(fields[2]), reportLimit(fields[3]));
    case "tag": return tagCoverage(await intake(fields.slice(4)), key(fields[0]), key(fields[1]), time(fields[2]), reportLimit(fields[3]));
    case "compare": {
      const split = fields.indexOf("--", 4);
      if (split < 5 || fields.length <= split + 1) throw new RangeError("separate the two groups of rolls by --");
      return comparePickup(await intake(fields.slice(4, split)), await intake(fields.slice(split + 1)),
        key(fields[0]), time(fields[1]), time(fields[2]), reportLimit(fields[3]));
    }
    case "recovery": {
      const registry = await intake(fields.slice(4));
      const files = Array.from(registry.originals.values()).map(row => row.raw);
      if (!files.length) return { accepted: false, reason: "no recognized source rolls" };
      return evaluateRecovered(files, await load(fields[3], ROLL_CAP), key(fields[0]), time(fields[1]), reportLimit(fields[2]));
    }
    case "certificate": {
      const result = issue(await intake(fields.slice(4)), key(fields[0]), key(fields[1]), time(fields[2]));
      if (!result.ok) return result;
      await writeFile(fields[3], JSON.stringify(result.certificate) + "\n", { flag: "wx" });
      return { ok: true, file: fields[3], digest: result.certificate.proof };
    }
    case "verify": return check(await intake(fields.slice(1)), await document(fields[0]));
    case "proof-state": return stateOfProof(await intake(fields.slice(2)), await document(fields[0]), reportLimit(fields[1]));
    case "proof-diff": return compareProofs(await document(fields[1]), await document(fields[2]), reportLimit(fields[0]));
    case "preflight": return preflight(await intake(fields.slice(3)), key(fields[0]), key(fields[1]), time(fields[2]));
    case "shipment": return planShipment(await intake(fields.slice(3)), requests(await document(fields[0])),
      time(fields[1]), number(fields[2], 20 * 1024 * 1024, "shipment allowance"));
    case "receive": return receiveShipment(await document(fields[0], 48 * 1024 * 1024));
    default: throw new RangeError(help);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const data = await command(process.argv.slice(2));
    process.stdout.write((typeof data === "string" ? data : JSON.stringify(data, null, 2)) + "\n");
  } catch (error) {
    process.exitCode = 1;
    process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  }
}
