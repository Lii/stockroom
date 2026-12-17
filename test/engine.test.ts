import assert from "node:assert/strict";
import { test } from "node:test";
import { Engine, StockError, type Event, type Stamped } from "../src/engine";
import { costOfGoods, expiring, valuation } from "../src/plan";

/** An engine with a clock that moves forward one hour per event, starting on a given day. */
function ledger(start = "2026-03-02") {
  const engine = new Engine();
  let seq = 0;
  let time = Date.parse(`${start}T08:00:00Z`);
  const apply = (event: Event, at?: string) => {
    seq += 1;
    const stamp = at ?? new Date(time).toISOString();
    time = Math.max(time, Date.parse(stamp)) + 3_600_000;
    return engine.apply({ ...event, seq, at: stamp } as Stamped);
  };
  return { engine, apply };
}

function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("FIFO: what leaves first is what came in first, at what it cost", () => {
  const { engine, apply } = ledger();
  apply({ type: "item", sku: "MUG", name: "Mug" });
  apply({ type: "receive", sku: "MUG", location: "store", qty: 10, unitCost: 300 });
  apply({ type: "receive", sku: "MUG", location: "store", qty: 10, unitCost: 400 });
  const shipped = apply({ type: "ship", sku: "MUG", location: "store", qty: 15 });
  assert.equal(shipped.reduce((s, m) => s + m.value, 0), -(10 * 300 + 5 * 400));
  assert.equal(engine.onHand("MUG"), 5);
  assert.equal(engine.value("MUG"), 5 * 400);
});

test("average cost: a running average, and no value left behind when the last unit goes", () => {
  const { engine, apply } = ledger();
  apply({ type: "item", sku: "BEANS", name: "Coffee beans 1kg", costing: "average" });
  apply({ type: "receive", sku: "BEANS", location: "store", qty: 3, unitCost: 1000 });
  apply({ type: "receive", sku: "BEANS", location: "store", qty: 4, unitCost: 1100 });
  // 7 units worth 7,400: one unit is 1,057.14..., so rounding matters.
  const first = apply({ type: "ship", sku: "BEANS", location: "store", qty: 1 });
  assert.equal(first[0].value, -1057);
  apply({ type: "ship", sku: "BEANS", location: "store", qty: 5 });
  const last = apply({ type: "ship", sku: "BEANS", location: "store", qty: 1 });
  assert.equal(engine.onHand("BEANS"), 0);
  assert.equal(engine.value("BEANS"), 0);
  const total = engine.movements.filter((m) => m.kind === "ship").reduce((s, m) => s + m.value, 0);
  assert.equal(total, -7400, "every cent received is accounted for when everything has shipped");
  assert.ok(last[0].value < 0);
});

test("perishables are picked earliest expiry first and expired stock is never shipped", () => {
  const { engine, apply } = ledger("2026-03-02");
  apply({ type: "item", sku: "MILK", name: "Oat milk", perishable: true });
  apply({ type: "receive", sku: "MILK", location: "store", qty: 6, unitCost: 150, expires: "2026-03-20" });
  apply({ type: "receive", sku: "MILK", location: "store", qty: 6, unitCost: 160, expires: "2026-03-10" });
  apply({ type: "receive", sku: "MILK", location: "store", qty: 6, unitCost: 140, expires: "2026-03-01" }); // already out of date
  assert.equal(engine.onHand("MILK"), 18);
  assert.equal(engine.available("MILK", "store"), 12);
  const shipped = apply({ type: "ship", sku: "MILK", location: "store", qty: 8 });
  assert.deepEqual(
    shipped.map((m) => [m.qty, m.value]),
    [
      [-6, -960],
      [-2, -300],
    ],
    "the lot expiring on the 10th goes first, then the one expiring on the 20th",
  );
  assert.throws(() => apply({ type: "ship", sku: "MILK", location: "store", qty: 5 }), /only 4/);
  assert.throws(() => apply({ type: "receive", sku: "MILK", location: "store", qty: 1, unitCost: 1 }), /need an expiry date/);

  const soon = expiring(engine, 30);
  assert.deepEqual(
    soon.map((l) => [l.expires, l.qty, l.daysLeft]),
    [
      ["2026-03-01", 6, -1],
      ["2026-03-20", 4, 18],
    ],
  );
  const written = apply({ type: "expire" });
  assert.deepEqual(written.map((m) => [m.kind, m.qty, m.value]), [["expired", -6, -840]]);
  assert.equal(engine.onHand("MILK"), 4);
});

test("lots keep their cost and expiry when they move between locations", () => {
  const { engine, apply } = ledger();
  apply({ type: "item", sku: "JAM", name: "Jam", perishable: true });
  apply({ type: "receive", sku: "JAM", location: "warehouse", qty: 20, unitCost: 250, lot: "B-17", expires: "2026-09-01" });
  apply({ type: "transfer", sku: "JAM", from: "warehouse", to: "shop", qty: 8 });
  const [lot] = engine.lots("JAM", "shop");
  assert.deepEqual([lot.qty, lot.unitCost, lot.code, lot.expires], [8, 250, "B-17", "2026-09-01"]);
  assert.equal(engine.onHand("JAM", "warehouse"), 12);
  assert.equal(engine.value("JAM"), 20 * 250, "moving stock does not change what it is worth");
  assert.throws(() => apply({ type: "transfer", sku: "JAM", from: "shop", to: "shop", qty: 1 }), /different/);
});

test("reservations hold stock for an order; other orders cannot take it", () => {
  const { engine, apply } = ledger();
  apply({ type: "item", sku: "LAMP", name: "Desk lamp" });
  apply({ type: "receive", sku: "LAMP", location: "store", qty: 5, unitCost: 2000 });
  apply({ type: "reserve", order: "A-1", sku: "LAMP", location: "store", qty: 3 });
  assert.equal(engine.available("LAMP", "store"), 2);
  assert.throws(() => apply({ type: "reserve", order: "A-2", sku: "LAMP", location: "store", qty: 3 }), /only 2/);
  assert.throws(() => apply({ type: "ship", sku: "LAMP", location: "store", qty: 3, order: "A-2" }), StockError);
  assert.throws(() => apply({ type: "ship", sku: "LAMP", location: "store", qty: 3 }), /3 more is reserved/);
  // The order that holds the reservation can ship it, plus whatever is free.
  apply({ type: "ship", sku: "LAMP", location: "store", qty: 4, order: "A-1" });
  assert.equal(engine.onHand("LAMP"), 1);
  assert.equal(engine.reserved("LAMP"), 0, "a shipped reservation is used up");
  apply({ type: "reserve", order: "A-3", sku: "LAMP", location: "store", qty: 1 });
  apply({ type: "release", order: "A-3" });
  assert.equal(engine.available("LAMP", "store"), 1);
  assert.throws(() => apply({ type: "transfer", sku: "LAMP", from: "store", to: "back", qty: 2 }), /only 1/);
});

test("counts turn differences into adjustments valued at cost", () => {
  const { engine, apply } = ledger();
  apply({ type: "item", sku: "PEN", name: "Pen" });
  apply({ type: "receive", sku: "PEN", location: "store", qty: 100, unitCost: 50 });
  apply({ type: "receive", sku: "PEN", location: "store", qty: 100, unitCost: 60 });
  const lost = apply({ type: "count", sku: "PEN", location: "store", counted: 190 });
  assert.deepEqual(lost.map((m) => [m.kind, m.qty, m.value]), [["count-loss", -10, -500]]);
  const found = apply({ type: "count", sku: "PEN", location: "store", counted: 193 });
  assert.deepEqual(found.map((m) => [m.kind, m.qty, m.value]), [["count-gain", 3, 180]], "found stock is valued at the last price paid");
  assert.deepEqual(apply({ type: "count", sku: "PEN", location: "store", counted: 193 }), []);
  const report = costOfGoods(engine, "2026-03-01", "2026-04-01");
  assert.equal(report.totals.shrinkage, 500 - 180);
});

test("purchase orders track what is still to come", () => {
  const { engine, apply } = ledger();
  apply({ type: "item", sku: "TEA", name: "Tea" });
  apply({ type: "po", id: "PO-1", sku: "TEA", qty: 50, unitCost: 120, due: "2026-03-09" });
  assert.equal(engine.onOrder("TEA"), 50);
  apply({ type: "receive", sku: "TEA", location: "store", qty: 30, unitCost: 120, po: "PO-1" });
  assert.equal(engine.onOrder("TEA"), 20);
  assert.throws(() => apply({ type: "receive", sku: "TEA", location: "store", qty: 21, unitCost: 120, po: "PO-1" }), /only 20 left/);
  apply({ type: "po-close", id: "PO-1" });
  assert.equal(engine.onOrder("TEA"), 0);
  assert.throws(() => apply({ type: "receive", sku: "TEA", location: "store", qty: 1, unitCost: 120, po: "PO-1" }), /closed/);
  assert.throws(() => apply({ type: "po", id: "PO-1", sku: "TEA", qty: 1, unitCost: 1 }), /already exists/);
});

test("a refused event changes nothing", () => {
  const { engine, apply } = ledger();
  apply({ type: "item", sku: "BOX", name: "Box" });
  apply({ type: "receive", sku: "BOX", location: "a", qty: 5, unitCost: 100 });
  const before = JSON.stringify([engine.lots("BOX"), engine.movements, engine.sequence]);
  for (const bad of [
    { type: "ship", sku: "BOX", location: "a", qty: 6 },
    { type: "ship", sku: "BOX", location: "a", qty: 0 },
    { type: "ship", sku: "BOX", location: "a", qty: 1.5 },
    { type: "ship", sku: "NOPE", location: "a", qty: 1 },
    { type: "transfer", sku: "BOX", from: "a", to: "b", qty: 9 },
    { type: "receive", sku: "BOX", location: "a", qty: 1, unitCost: -1 },
    { type: "receive", sku: "BOX", location: "a", qty: 1, unitCost: 1, expires: "next week" },
    { type: "item", sku: "BOX", name: "Box", costing: "average" },
    { type: "release", order: "nobody" },
  ] as Event[]) {
    assert.throws(() => apply(bad), StockError);
  }
  assert.equal(JSON.stringify([engine.lots("BOX"), engine.movements, engine.sequence]), before);
});

test("against a simple model: random operations keep every total exact", () => {
  for (let round = 0; round < 40; round++) {
    const rand = random(round + 1);
    const int = (n: number) => Math.floor(rand() * n);
    const { engine, apply } = ledger();
    const skus = ["A", "B", "C"];
    const places = ["x", "y", "z"];
    apply({ type: "item", sku: "A", name: "A", costing: "fifo" });
    apply({ type: "item", sku: "B", name: "B", costing: "average" });
    apply({ type: "item", sku: "C", name: "C", costing: "fifo", perishable: true });
    const model = new Map<string, number>(); // sku@place -> on hand
    const at = (s: string, p: string) => model.get(`${s}@${p}`) ?? 0;
    let refused = 0;
    for (let step = 0; step < 300; step++) {
      const sku = skus[int(3)];
      const place = places[int(3)];
      const qty = 1 + int(12);
      const kind = int(10);
      try {
        if (kind < 4) {
          apply({ type: "receive", sku, location: place, qty, unitCost: 50 + int(500), ...(sku === "C" ? { expires: "2099-01-01" } : {}) });
          model.set(`${sku}@${place}`, at(sku, place) + qty);
        } else if (kind < 7) {
          apply({ type: "ship", sku, location: place, qty });
          model.set(`${sku}@${place}`, at(sku, place) - qty);
        } else if (kind < 9) {
          const to = places[int(3)];
          apply({ type: "transfer", sku, from: place, to, qty });
          model.set(`${sku}@${place}`, at(sku, place) - qty);
          model.set(`${sku}@${to}`, at(sku, to) + qty);
        } else {
          const counted = int(30);
          apply({ type: "count", sku, location: place, counted });
          model.set(`${sku}@${place}`, counted);
        }
      } catch (error) {
        assert.ok(error instanceof StockError, String(error));
        refused += 1;
      }
      for (const s of skus) for (const p of places) assert.equal(engine.onHand(s, p), at(s, p), `round ${round} step ${step}: ${s} at ${p}`);
    }
    assert.ok(refused > 0 && refused < 200, "the random walk should hit both allowed and refused operations");
    for (const s of skus) {
      for (const p of places) assert.ok(at(s, p) >= 0, "stock never goes negative");
      // The value of stock is exactly the sum of every movement's value: nothing is lost to rounding.
      const ledgerValue = engine.movements.filter((m) => m.sku === s).reduce((sum, m) => sum + m.value, 0);
      assert.equal(engine.value(s), ledgerValue, `round ${round}: ${s} value`);
      assert.ok(engine.value(s) >= 0);
      if (engine.onHand(s) === 0) assert.equal(engine.value(s), 0);
    }
    assert.equal(valuation(engine).total, engine.movements.reduce((sum, m) => sum + m.value, 0));
  }
});
