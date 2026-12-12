import { createHash } from "node:crypto";

export type Stall = { type: "stall"; id: string; hall: string; organizer: string; open: number; close: number; capacity: number };
export type Ingredient = { type: "ingredient"; id: string; product: string; batch: string; vendor: string; tags: string[]; weight: number };
export type Claim = { type: "claim"; id: string; stall: string; batch: string; carrier: string; at: number; weight: number };
export type Screening = { type: "screening"; id: string; stall: string; batch: string; inspector: string; at: number; status: "clear" | "hold"; permitted: string[] };
export type Allocation = { type: "allocation"; id: string; stall: string; batch: string; at: number; servings: number; perServing: number; event: string };
export type Delivery = { type: "delivery"; id: string; stall: string; batch: string; recipient: string; at: number; lots: string[] };
export type Entry = Stall | Ingredient | Claim | Screening | Allocation | Delivery;
export type Kind = Entry["type"];
export const kinds = ["stall", "ingredient", "claim", "screening", "allocation", "delivery"] as const;
export const maxTime = 4_102_444_800;

export function sha(data: Buffer | string) {
  return createHash("sha256").update(data).digest("hex");
}

export function key(input: unknown) {
  if (typeof input !== "string" || !/^[A-Z][A-Z0-9-]{0,23}$/.test(input)) throw new RangeError("invalid ticket code");
  return input;
}

export function value(input: unknown, lower: number, upper: number, label: string) {
  if (typeof input !== "number" || !Number.isSafeInteger(input) || input < lower || input > upper) {
    throw new RangeError("invalid " + label);
  }
  return input;
}

export function shape(input: unknown, fields: string[]) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new RangeError("invalid ticket fields");
  const allowed = input as Record<string, unknown>;
  if (Object.keys(allowed).length !== fields.length || fields.some(field => !Object.hasOwn(allowed, field))) {
    throw new RangeError("unexpected ticket fields");
  }
  return allowed;
}

function allCodes(input: unknown, maximum: number, minimum = 1) {
  if (!Array.isArray(input) || input.length < minimum || input.length > maximum) {
    throw new RangeError("wrong number of ticket references");
  }
  const codes = input.map(key);
  if (new Set(codes).size !== codes.length) throw new RangeError("duplicate ticket reference");
  return codes;
}

export function tidy(type: Kind, input: unknown): Entry {
  switch (type) {
    case "stall": {
      const row = shape(input, ["id", "hall", "organizer", "open", "close", "capacity"]);
      const open = value(row.open, 0, maxTime - 1, "stall opening");
      return { type, id: key(row.id), hall: key(row.hall), organizer: key(row.organizer), open,
        close: value(row.close, open + 1, maxTime, "stall closing"), capacity: value(row.capacity, 1, 2000, "stall service capacity") };
    }
    case "ingredient": {
      const row = shape(input, ["id", "product", "batch", "vendor", "tags", "weight"]);
      return { type, id: key(row.id), product: key(row.product), batch: key(row.batch), vendor: key(row.vendor),
        tags: allCodes(row.tags, 32, 0), weight: value(row.weight, 1, 1_000_000, "ingredient gram weight") };
    }
    case "claim": {
      const row = shape(input, ["id", "stall", "batch", "carrier", "at", "weight"]);
      return { type, id: key(row.id), stall: key(row.stall), batch: key(row.batch), carrier: key(row.carrier),
        at: value(row.at, 0, maxTime, "claim time"), weight: value(row.weight, 1, 1_000_000, "claimed gram weight") };
    }
    case "screening": {
      const row = shape(input, ["id", "stall", "batch", "inspector", "at", "status", "permitted"]);
      if (row.status !== "clear" && row.status !== "hold") throw new RangeError("unexpected screening decision");
      return { type, id: key(row.id), stall: key(row.stall), batch: key(row.batch), inspector: key(row.inspector),
        at: value(row.at, 0, maxTime, "screening time"), status: row.status, permitted: allCodes(row.permitted, 32, 0) };
    }
    case "allocation": {
      const row = shape(input, ["id", "stall", "batch", "at", "servings", "perServing", "event"]);
      const servings = value(row.servings, 1, 2000, "serving count");
      const perServing = value(row.perServing, 1, 2000, "grams per serving");
      value(servings * perServing, 1, 1_000_000, "allocation weight");
      return { type, id: key(row.id), stall: key(row.stall), batch: key(row.batch),
        at: value(row.at, 0, maxTime, "allocation time"), servings, perServing, event: key(row.event) };
    }
    case "delivery": {
      const row = shape(input, ["id", "stall", "batch", "recipient", "at", "lots"]);
      return { type, id: key(row.id), stall: key(row.stall), batch: key(row.batch), recipient: key(row.recipient),
        at: value(row.at, 0, maxTime, "delivery time"), lots: allCodes(row.lots, 150) };
    }
  }
}

export function strip(entry: Entry) {
  const { type, ...body } = entry;
  return Object.fromEntries(Object.entries(tidy(type, body)).filter(([name]) => name !== "type"));
}
