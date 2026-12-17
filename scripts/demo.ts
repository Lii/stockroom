// Ninety days of a small café's stockroom, then the reports a manager would
// look at on Monday morning: what the stock is worth, what it cost to sell,
// what is about to go off, and what to order.
//
//   npm run demo

import { Engine, type Event, type Stamped } from "../src/engine";
import { addDays, costOfGoods, expiring, reorderPlan, valuation } from "../src/plan";

const engine = new Engine();
let seq = 0;
const apply = (day: string, hour: number, event: Event) => engine.apply({ ...event, seq: ++seq, at: `${day}T${String(hour).padStart(2, "0")}:00:00.000Z` } as Stamped);

// A fixed pseudo-random sequence, so the demo prints the same thing every time.
let state = 42;
const rand = () => ((state = (state * 1103515245 + 12345) % 2147483648) / 2147483648);
const poisson = (mean: number) => {
  let k = 0;
  for (let p = Math.exp(-mean), s = p, u = rand(); u > s; k++) s += p = (p * mean) / (k + 1);
  return k;
};

const start = "2026-09-01";
apply(start, 7, { type: "item", sku: "BEANS-1KG", name: "Espresso beans, 1 kg", costing: "average", leadTimeDays: 4, orderCost: 1500, packSize: 6 });
apply(start, 7, { type: "item", sku: "MILK-OAT", name: "Oat milk, 1 l", perishable: true, leadTimeDays: 2, packSize: 12 });
apply(start, 7, { type: "item", sku: "CUP-12", name: "Takeaway cups, 12 oz", leadTimeDays: 10, packSize: 500, orderCost: 4000 });
apply(start, 7, { type: "item", sku: "MUG-LOGO", name: "Branded mug (retail)", leadTimeDays: 21, minOrder: 24 });

apply(start, 8, { type: "receive", sku: "BEANS-1KG", location: "back", qty: 36, unitCost: 1850 });
apply(start, 8, { type: "receive", sku: "CUP-12", location: "back", qty: 4000, unitCost: 9 });
apply(start, 8, { type: "receive", sku: "MUG-LOGO", location: "shop", qty: 24, unitCost: 640 });

let day = addDays(start, 1);
for (let d = 0; d < 90; d++) {
  // Deliveries: milk twice a week, beans and cups when they run low.
  if (d % 4 === 0) apply(day, 6, { type: "receive", sku: "MILK-OAT", location: "fridge", qty: 48, unitCost: 165 + (d > 45 ? 10 : 0), expires: addDays(day, 9) });
  if (engine.onHand("BEANS-1KG") < 12) apply(day, 6, { type: "receive", sku: "BEANS-1KG", location: "back", qty: 30, unitCost: 1850 + Math.floor(d / 30) * 75 });
  if (engine.onHand("CUP-12") < 600) apply(day, 6, { type: "receive", sku: "CUP-12", location: "back", qty: 3000, unitCost: 9 });
  if (engine.onHand("BEANS-1KG", "bar") < 3 && engine.onHand("BEANS-1KG", "back") >= 6) apply(day, 7, { type: "transfer", sku: "BEANS-1KG", from: "back", to: "bar", qty: 6 });
  if (engine.onHand("CUP-12", "bar") < 150) apply(day, 7, { type: "transfer", sku: "CUP-12", from: "back", to: "bar", qty: Math.min(500, engine.onHand("CUP-12", "back")) });

  const weekend = new Date(`${day}T00:00:00Z`).getUTCDay() % 6 === 0;
  const sales: [string, string, number][] = [
    ["BEANS-1KG", "bar", poisson(weekend ? 2.6 : 1.8)],
    ["MILK-OAT", "fridge", poisson(weekend ? 9 : 6)],
    ["CUP-12", "bar", poisson(weekend ? 140 : 95)],
    ["MUG-LOGO", "shop", rand() < 0.12 ? 1 : 0],
  ];
  for (const [sku, location, qty] of sales) {
    const can = Math.min(qty, engine.available(sku, location, day));
    if (can > 0) apply(day, 15, { type: "ship", sku, location, qty: can });
  }
  if (d % 4 === 3) apply(day, 21, { type: "expire" });
  if (d % 30 === 29) apply(day, 22, { type: "count", sku: "CUP-12", location: "bar", counted: Math.max(0, engine.onHand("CUP-12", "bar") - 12) });
  day = addDays(day, 1);
}

const money = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pad = (s: string | number, n: number) => String(s).padEnd(n);
const lpad = (s: string | number, n: number) => String(s).padStart(n);

console.log(`Stock on ${day}\n`);
const value = valuation(engine);
for (const l of value.lines) console.log(`  ${pad(l.name, 24)} ${lpad(l.qty, 6)}  ${lpad(money(l.value), 10)}  (${l.costing})`);
console.log(`  ${pad("Total", 24)} ${lpad("", 6)}  ${lpad(money(value.total), 10)}\n`);

const cogs = costOfGoods(engine, start, day);
console.log(`Cost of goods over the 90 days: ${money(cogs.totals.costOfGoodsSold)} sold, ${money(cogs.totals.expired)} expired, ${money(cogs.totals.shrinkage)} lost in counts\n`);

const soon = expiring(engine, 3, day);
console.log(`Expired or expiring within 3 days: ${soon.map((l) => `${l.qty} × ${l.sku} on ${l.expires}`).join(", ") || "nothing"}\n`);

console.log("Reorder plan\n");
console.log(`  ${pad("Item", 24)} ${lpad("a day", 6)} ${pad("  pattern", 15)} ${lpad("have", 6)} ${lpad("ROP", 6)} ${lpad("EOQ", 6)} ${lpad("order", 6)}`);
for (const l of reorderPlan(engine, { asOf: day })) {
  console.log(`  ${pad(l.name, 24)} ${lpad(l.forecast.daily.toFixed(1), 6)}   ${pad(l.forecast.pattern, 13)} ${lpad(l.position, 6)} ${lpad(l.reorderPoint, 6)} ${lpad(l.economicOrderQuantity, 6)} ${lpad(l.orderQty || "-", 6)}`);
}
console.log(`\n${engine.movements.length} stock movements from ${seq} events.`);
