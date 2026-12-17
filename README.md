# stockroom

[![CI](https://github.com/Lii/stockroom/actions/workflows/ci.yml/badge.svg)](https://github.com/Lii/stockroom/actions/workflows/ci.yml)

Inventory for a small business, built from scratch in TypeScript on Node's built-in SQLite. You get a stock ledger that never loses a cent, FIFO and average costing, lots with expiry dates, stock reserved for orders and purchase orders. A reorder plan forecasts demand and tells you what to buy and how much. There are no runtime dependencies.

```
$ npm run demo          # ninety days of a café's stockroom, then Monday morning's reports

Stock on 2026-12-01

  Espresso beans, 1 kg         29     $578.69  (average)
  Takeaway cups, 12 oz       3185     $286.65  (fifo)
  Oat milk, 1 l               110     $192.50  (fifo)
  Branded mug (retail)          3      $19.20  (fifo)
  Total                             $1,077.04

Cost of goods over the 90 days: $5,589.72 sold, $659.00 expired, $3.24 lost in counts

Reorder plan

  Item                      a day   pattern         have    ROP    EOQ  order
  Espresso beans, 1 kg        2.9   smooth            29     17     80      -
  Takeaway cups, 12 oz      108.2   smooth          3185   1204  11850      -
  Oat milk, 1 l               7.3   smooth           110     22     65      -
  Branded mug (retail)        0.2   intermittent       3      9     49     49
```

## What it does

- **A ledger, not a counter.** Every change is an event: receive, ship, transfer, count, reserve, release, raise or close a purchase order, write off expired stock. Events are written to SQLite and replayed on start-up. Any number in a report can be traced back to the events that produced it, and the state can always be rebuilt from the log.
- **Lots that keep their history.** Each receipt is a lot with its own cost, supplier lot code and expiry date. A lot keeps all of them when part of it moves from the warehouse to the shop floor.
- **Costing that adds up.** FIFO items are costed by the lots that actually leave. Average-cost items use a running average. On the last unit, the average item takes whatever value is left, so rounding never leaves value behind with no stock. Money is in integer cents throughout.
- **Perishables.** Perishable stock is picked earliest-expiry first, expired stock is never shipped or promised, and a report lists what is about to go off.
- **Reservations.** An order can hold stock so no other order can take it. *Available* means unexpired stock that is not already promised. When an order ships, its reservation is used up.
- **Counts.** A stock count turns the difference into a loss or gain, valued at cost, so shrinkage shows up in the cost-of-goods report.
- **A reorder plan.** For each item it forecasts daily demand, sets a reorder point that covers the lead time with a chosen service level, and suggests an order quantity in whole packs. It counts what is already on order and reserved.
- **Safe retries.** Requests can carry an idempotency key. Retrying a delivery after a timeout returns the first result instead of receiving the goods twice, and reusing a key for a different request is refused.

## How the reorder plan works

1. **Forecast.** Daily sales come from the ledger, counted from the day the item was first stocked, because days before that are not days with no demand. Items that sell on most days are forecast with simple exponential smoothing. Items that sell only now and then (on fewer than one day in 1.32, Syntetos and Boylan's cut-off) use Croston's method with their bias correction. Smoothing would badly over-forecast those items.
2. **Safety stock** is `z × σ × √lead time`. σ is the forecast's own one-day-ahead error, and z comes from the service level: 1.645 for 95%, so stock runs out in about one replenishment cycle in twenty. The normal quantile is Acklam's approximation with one Halley refinement step, accurate to about 1e-14.
3. **Reorder point** is forecast demand over the lead time plus safety stock. When the stock position (on hand − reserved + on order) is at or below it, the plan orders the larger of the economic order quantity `√(2DS/H)` and enough to get back above the reorder point. The result is rounded up to whole packs and is never below the supplier's minimum.
4. **Spoilage.** The EOQ formula knows nothing about it, so for perishables the batch is capped at what will sell before the last delivery's shelf life runs out. In the demo, the formula alone would order 550 litres of milk that keeps for nine days; the cap brings that down to 65.

## How it is tested

- **Against a simple model.** For 40 random runs of 300 operations each (receipts, shipments, transfers and counts across three items, three locations and both costing methods), on-hand stock must match a plain map of numbers after every step. Stock must never go negative. Each item's value must equal the exact sum of its ledger movements, and must be zero when the stock is.
- **Refused means unchanged.** Invalid or impossible events (overselling, negative costs, bad dates, changing an item's costing method while it has stock) throw an error and leave the state exactly as it was.
- **By hand.** FIFO layers, the average-cost rounding, earliest-expiry picking, reservations, counts and purchase orders are each checked against worked numbers.
- **The maths.** The normal quantile is checked against published z values to 1e-13, and the smoothing, Croston, EOQ and safety-stock formulas against hand-worked cases.
- **Persistence.** A database closed and reopened rebuilds the same ledger and lots. Two stores sharing one file see each other's writes before applying their own, so one cannot oversell stock the other has shipped.
- **The API.** A day in the shop runs over HTTP. The tests also cover idempotent retries, the API key, and unknown JSON fields being dropped before they reach the log.

## Run it

```sh
npm install
npm run demo
npm test

STOCKROOM_API_KEY=change-me npm start      # http://localhost:7171, data in stockroom.db
```

```sh
curl -X PUT localhost:7171/items/BEANS -H 'authorization: Bearer change-me' \
  -d '{"name":"Espresso beans, 1 kg","costing":"average","leadTimeDays":4,"packSize":6}'
curl localhost:7171/receipts -H 'authorization: Bearer change-me' -H 'idempotency-key: delivery-1042' \
  -d '{"sku":"BEANS","location":"back","qty":36,"unitCost":1850}'
curl localhost:7171/reorder -H 'authorization: Bearer change-me'
```

| Endpoint | |
| --- | --- |
| `PUT /items/:sku`, `GET /items`, `GET /items/:sku` | items, with stock by location and lots |
| `POST /receipts` `/shipments` `/transfers` `/counts` | stock movements |
| `POST /reservations`, `DELETE /reservations/:order` | hold and release stock for an order |
| `POST /purchase-orders`, `POST /purchase-orders/:id/close` | what is on order |
| `POST /expire` | write off stock past its date |
| `GET /valuation`, `/cost-of-goods?from=&to=`, `/expiring?days=`, `/reorder` | reports |
| `GET /movements?sku=`, `/events?after=` | the ledger and the raw event log |

## Layout

```
src/engine.ts     the ledger: events, lots, costing, reservations, purchase orders
src/forecast.ts   exponential smoothing, Croston, the normal quantile, EOQ, safety stock
src/plan.ts       the reorder plan, valuation, cost of goods, expiring stock
src/store.ts      the SQLite event log, replay, idempotency keys
src/server.ts     the HTTP API
scripts/demo.ts   ninety days of a café
```
