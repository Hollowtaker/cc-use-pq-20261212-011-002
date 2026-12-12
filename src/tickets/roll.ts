import { kinds, sha, strip, tidy, value, type Entry } from "./entries.js";

const MAGIC = Buffer.from("TKR!");
const HEADER = 24;
const RECORD_HEADER = 12;
const MARKER = 0x4a52;
const LIMIT_ROWS = 2400;
export const ROLL_CAP = 5 * 1024 * 1024;
export const SECTION_CAP = 28 * 1024;

export type Citation = { roll: number; ordinal: number; from: number; to: number; digest: string };
export type Item = { entry: Entry; at: Citation };
export type Fault = { ordinal: number | null; from: number; to: number; reason: string };
export type Roll = { id: number; edition: 1 | 2; fingerprint: string; records: Item[]; faults: Fault[]; complete: boolean };

function checksum(bytes: Buffer) {
  return Number.parseInt(sha(bytes).slice(0, 8), 16);
}

function flip(data: Buffer) {
  const output = Buffer.alloc(data.length);
  for (let index = 0; index < data.length; index++) output[index] = data[index] ^ 0x20;
  return output;
}

function section(item: Entry, index: number, edition: 1 | 2) {
  const text = Buffer.from(JSON.stringify(strip(item)));
  const data = edition === 2 ? flip(text) : text;
  value(data.length, 1, SECTION_CAP, "ticket amount");
  const head = Buffer.alloc(RECORD_HEADER);
  head.writeUInt16LE(MARKER, 0);
  head[2] = kinds.indexOf(item.type) + 1;
  head[3] = edition;
  head.writeUInt16LE(index, 4);
  head.writeUInt16LE(data.length, 6);
  head.writeUInt32LE(checksum(data), 8);
  return Buffer.concat([head, data]);
}

export function encode(id: number, edition: 1 | 2, body: Entry[]) {
  value(id, 1, 0xffffffff, "roll number");
  value(edition, 1, 2, "ticket edition");
  value(body.length, 0, LIMIT_ROWS, "roll section count");
  const sections = body.map((item, index) => section(item, index + 1, edition));
  const length = HEADER + sections.reduce((count, data) => count + data.length, 0);
  value(length, HEADER, ROLL_CAP, "roll byte count");
  const head = Buffer.alloc(HEADER);
  MAGIC.copy(head);
  head[4] = edition;
  head.writeUInt32LE(id, 8);
  head.writeUInt32LE(body.length, 12);
  head.writeUInt32LE(length, 16);
  head.writeUInt32LE(checksum(head.subarray(0, 20)), 20);
  return Buffer.concat([head, ...sections], length);
}

function inspectHead(data: Buffer) {
  value(data.length, HEADER, ROLL_CAP, "physical roll length");
  if (!data.subarray(0, 4).equals(MAGIC)) throw new RangeError("ticket magic differs");
  const edition = value(data[4], 1, 2, "edition") as 1 | 2;
  if (data[5] || data.readUInt16LE(6) || data.readUInt32LE(20) !== checksum(data.subarray(0, 20))) {
    throw new RangeError("ticket header checksum or flags differ");
  }
  const id = value(data.readUInt32LE(8), 1, 0xffffffff, "roll id");
  const size = value(data.readUInt32LE(12), 0, LIMIT_ROWS, "roll row count");
  const expected = value(data.readUInt32LE(16), HEADER, ROLL_CAP, "declared roll length");
  if (data.length > expected) throw new RangeError("unannounced bytes after the ticket roll");
  return { edition, id, size, expected };
}

function readItem(data: Buffer, edition: 1 | 2, id: number, ordinal: number, from: number) {
  if (data.length - from < RECORD_HEADER) {
    return { stop: true as const, fault: { ordinal, from, to: data.length, reason: "truncated section header" } };
  }
  const length = data.readUInt16LE(from + 6);
  const start = from + RECORD_HEADER;
  const to = start + length;
  const kind = kinds[data[from + 2] - 1];
  if (data.readUInt16LE(from) !== MARKER || data[from + 3] !== edition || data.readUInt16LE(from + 4) !== ordinal) {
    return { stop: true as const, fault: { ordinal, from, to: data.length, reason: "section boundary cannot be trusted" } };
  }
  if (!length || length > SECTION_CAP || to > data.length) {
    return { stop: true as const, fault: { ordinal, from, to: data.length, reason: "section outside physical bounds" } };
  }
  const payload = data.subarray(start, to);
  if (!kind || data.readUInt32LE(from + 8) !== checksum(payload)) {
    return { stop: false as const, next: to, fault: { ordinal, from, to, reason: "section kind or checksum differs" } };
  }
  try {
    const original = edition === 2 ? flip(payload) : payload;
    const entry = tidy(kind, JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(original)));
    return { stop: false as const, next: to, record: { entry, at: { roll: id, ordinal, from, to, digest: sha(data.subarray(from, to)) } } };
  } catch (error) {
    if (!(error instanceof RangeError || error instanceof TypeError || error instanceof SyntaxError)) throw error;
    return { stop: false as const, next: to, fault: { ordinal, from, to, reason: "ticket content is not readable" } };
  }
}

export function decode(data: Buffer): Roll {
  const info = inspectHead(data);
  const records: Item[] = [];
  const faults: Fault[] = [];
  let from = HEADER;
  for (let ordinal = 1; ordinal <= info.size; ordinal++) {
    const item = readItem(data, info.edition, info.id, ordinal, from);
    if (item.fault) faults.push(item.fault);
    if (item.stop) return { id: info.id, edition: info.edition, fingerprint: sha(data), records, faults, complete: false };
    from = item.next;
    if (item.record) records.push(item.record);
  }
  if (from !== data.length || data.length !== info.expected) {
    faults.push({ ordinal: null, from, to: data.length, reason: "physical finish differs from roll header" });
  }
  return { id: info.id, edition: info.edition, fingerprint: sha(data), records, faults, complete: faults.length === 0 };
}
