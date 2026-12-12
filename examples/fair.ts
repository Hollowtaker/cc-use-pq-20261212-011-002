import type { Stall, Ingredient, Claim, Screening, Allocation, Delivery } from "../src/tickets/entries.js";
import { encode } from "../src/tickets/roll.js";

export function tasting() {
  const stall: Stall = { type: "stall", id: "PAVILION", hall: "HALL", organizer: "MAKER", open: 100, close: 400, capacity: 80 };
  const grain: Ingredient = { type: "ingredient", id: "GRAIN", product: "BREAD", batch: "BATCH", vendor: "BAKER", tags: ["WHEAT"], weight: 3200 };
  const claim: Claim = { type: "claim", id: "AT-DOOR", stall: stall.id, batch: grain.batch, carrier: grain.vendor, at: 80, weight: 2000 };
  const inspection: Screening = { type: "screening", id: "INSP", stall: stall.id, batch: grain.batch, inspector: "REVIEWER",
    at: 90, permitted: ["WHEAT"], status: "clear" };
  const allocation: Allocation = { type: "allocation", id: "TRAY-1", stall: stall.id, batch: grain.batch, at: 140,
    servings: 24, perServing: 50, event: "VISIT" };
  const delivery: Delivery = { type: "delivery", id: "MOVE-1", stall: stall.id, batch: grain.batch,
    recipient: "TEAM", at: 195, lots: [allocation.id] };
  return { stall, grain, claim, inspection, allocation, delivery };
}

export function rolls(change: Partial<ReturnType<typeof tasting>> = {}) {
  const d = { ...tasting(), ...change };
  return [encode(1, 1, [d.stall, d.grain]), encode(2, 2, [d.claim, d.inspection]), encode(3, 1, [d.allocation, d.delivery])];
}
