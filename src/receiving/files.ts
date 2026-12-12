import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { ROLL_CAP, decode, type Citation, type Item, type Roll } from "../tickets/roll.js";
import { sha, type Entry, type Kind } from "../tickets/entries.js";

export const FILE_CAP = 30;
export const GROUP_CAP = 20 * 1024 * 1024;
export type Tagged<T extends Entry = Entry> = { entry: T; sources: Citation[] };

export function traces(refs: Citation[]) {
  const ids = new Set<string>();
  const output = [];
  for (const entry of refs) {
    const mark = `${entry.roll}/${entry.ordinal}/${entry.digest}`;
    if (ids.has(mark)) continue;
    ids.add(mark);
    output.push(entry);
  }
  return output.sort((a, b) => a.roll - b.roll || a.ordinal - b.ordinal || a.digest.localeCompare(b.digest, "en"));
}

type Issue = { position: number; roll: number | null; reason: string };
type Conflict = { identity: string; versions: Tagged[] };

export class Registry {
  private readonly own = new Map<string, Tagged>();
  private readonly sorted = new Map<Kind, Tagged[]>();
  constructor(
    readonly originals: Map<number, { raw: Buffer; format: Roll }>,
    readonly rejected: Issue[],
    readonly duplicates: Map<number, number>,
    readonly conflicts: Conflict[],
    readonly bytes: number,
    accepted: Tagged[],
  ) {
    for (const row of accepted) {
      this.own.set(row.entry.type + "/" + row.entry.id, row);
      const group = this.sorted.get(row.entry.type) ?? [];
      group.push(row);
      this.sorted.set(row.entry.type, group);
    }
    for (const rows of this.sorted.values()) rows.sort((a, b) => a.entry.id.localeCompare(b.entry.id, "en"));
  }

  get<K extends Kind>(kind: K, id: string) {
    return this.own.get(kind + "/" + id) as Tagged<Extract<Entry, { type: K }>> | undefined;
  }

  all<K extends Kind>(kind: K) {
    return (this.sorted.get(kind) ?? []) as Tagged<Extract<Entry, { type: K }>>[];
  }

  material(reference: Citation) {
    const stored = this.originals.get(reference.roll);
    if (!stored) return null;
    const part = stored.format.records.find(row => row.at.ordinal === reference.ordinal);
    if (!part || reference.from !== part.at.from || reference.to !== part.at.to || reference.digest !== part.at.digest) return null;
    const source = stored.raw.subarray(reference.from, reference.to);
    return sha(source) === reference.digest ? source : null;
  }
}

function variants(items: Item[]) {
  const grouped = new Map<string, Map<string, Tagged>>();
  for (const { entry, at } of items) {
    const identity = entry.type + "/" + entry.id;
    const choices = grouped.get(identity) ?? new Map<string, Tagged>();
    const body = JSON.stringify(entry);
    const existing = choices.get(body);
    if (existing) existing.sources.push(at);
    else choices.set(body, { entry, sources: [at] });
    grouped.set(identity, choices);
  }
  const accepted = [];
  const conflicts = [];
  for (const [identity, choices] of grouped) {
    const versions = Array.from(choices).sort(([a], [b]) => a.localeCompare(b, "en"))
      .map(([, row]) => ({ entry: row.entry, sources: traces(row.sources) }));
    if (versions.length === 1) accepted.push(versions[0]);
    else conflicts.push({ identity, versions });
  }
  return { accepted, conflicts: conflicts.sort((a, b) => a.identity.localeCompare(b.identity, "en")) };
}

export function ingest(contents: readonly Buffer[]) {
  if (!contents.length || contents.length > FILE_CAP) throw new RangeError("invalid number of roll files");
  const bytes = contents.reduce((sum, row) => sum + row.length, 0);
  if (bytes > GROUP_CAP) throw new RangeError("roll files exceed intake allowance");
  const incoming = new Map<number, { raw: Buffer; format: Roll; position: number }[]>();
  const rejected: Issue[] = [];
  for (const [position, raw] of contents.entries()) {
    try {
      const format = decode(raw);
      const found = incoming.get(format.id) ?? [];
      found.push({ raw, format, position });
      incoming.set(format.id, found);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      rejected.push({ position, roll: null, reason: error.message });
    }
  }
  const originals = new Map<number, { raw: Buffer; format: Roll }>();
  const duplicates = new Map<number, number>();
  const documents = [];
  for (const [id, arrivals] of Array.from(incoming).sort(([a], [b]) => a - b)) {
    const seed = arrivals[0];
    if (arrivals.some(x => x.format.fingerprint !== seed.format.fingerprint)) {
      for (const { position } of arrivals) rejected.push({ position, roll: id, reason: "different originals have the same roll number" });
      continue;
    }
    originals.set(id, { raw: seed.raw, format: seed.format });
    duplicates.set(id, arrivals.length - 1);
    documents.push(...seed.format.records);
  }
  const { accepted, conflicts } = variants(documents);
  return new Registry(originals, rejected.sort((a, b) => a.position - b.position), duplicates, conflicts, bytes, accepted);
}

export async function load(path: string, remaining: number) {
  if (!path || path.includes("\0")) throw new RangeError("roll path is invalid");
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(remaining)) throw new RangeError("file violates physical intake limits");
    const data = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw new RangeError("roll shortened during reception");
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (before.size !== after.size || before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs) {
      throw new RangeError("roll changed while being received");
    }
    return data;
  } finally {
    await handle.close();
  }
}

export async function intake(paths: string[]) {
  if (!paths.length || paths.length > FILE_CAP) throw new RangeError("invalid number of roll paths");
  const files = [];
  let remains = GROUP_CAP;
  for (const path of paths) {
    const file = await load(path, Math.min(ROLL_CAP, remains));
    remains -= file.length;
    files.push(file);
  }
  return ingest(files);
}
