// Demand forecasting and the textbook inventory formulas.
//
// Small shops sell most things in two patterns: steadily (some every day) or
// intermittently (nothing for days, then a few). Simple exponential smoothing
// suits the first and badly over-forecasts the second, so demand is
// classified by how often it occurs and intermittent items are forecast with
// Croston's method, using Syntetos and Boylan's bias correction.

/** The inverse of the standard normal distribution: z such that P(Z <= z) = p. */
export function normalQuantile(p: number): number {
  if (!(p > 0 && p < 1)) throw new RangeError("p must be between 0 and 1");
  // Acklam's rational approximation (relative error under 1.2e-9)...
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const low = 0.02425;
  let x: number;
  if (p < low) {
    const q = Math.sqrt(-2 * Math.log(p));
    x = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  } else if (p <= 1 - low) {
    const q = p - 0.5;
    const r = q * q;
    x = ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    x = -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  // ...then one step of Halley's method brings it to full double precision.
  const e = 0.5 * erfc(-x / Math.SQRT2) - p;
  const u = e * Math.sqrt(2 * Math.PI) * Math.exp((x * x) / 2);
  return x - u / (1 + (x * u) / 2);
}

/** The complementary error function, to about 1e-16 (W. J. Cody's rational approximations). */
export function erfc(x: number): number {
  const z = Math.abs(x);
  let result: number;
  if (z < 0.5) {
    result = 1 - erfSmall(x);
    return result;
  }
  if (z < 4) {
    const p = [3.004592610201616e2, 4.519189537118729e2, 3.393208167343437e2, 1.529892850469404e2, 4.316222722205674e1, 7.211758250883094, 5.641955174789740e-1, -1.368648573827167e-7];
    const q = [3.004592609569833e2, 7.909509253278980e2, 9.313540948506096e2, 6.389802644656312e2, 2.775854447439876e2, 7.700015293522947e1, 1.278272731962942e1, 1];
    let num = 0;
    let den = 0;
    for (let i = p.length - 1; i >= 0; i--) {
      num = num * z + p[i];
      den = den * z + q[i];
    }
    result = Math.exp(-z * z) * (num / den);
  } else {
    const p = [-2.99610707703542174e-3, -4.94730910623250734e-2, -2.26956593539686930e-1, -2.78661308609647788e-1, -2.23192459734184686e-2];
    const q = [1.06209230528467918e-2, 1.91308926107829841e-1, 1.05167510706793207, 1.98733201817135256, 1];
    const zz = 1 / (z * z);
    let num = 0;
    let den = 0;
    for (let i = p.length - 1; i >= 0; i--) {
      num = num * zz + p[i];
      den = den * zz + q[i];
    }
    result = (Math.exp(-z * z) / z) * (1 / Math.sqrt(Math.PI) + (zz * num) / den);
  }
  return x < 0 ? 2 - result : result;
}

function erfSmall(x: number): number {
  const p = [3.20937758913846947e3, 3.77485237685302021e2, 1.13864154151050156e2, 3.16112374387056560, 1.85777706184603153e-1];
  const q = [2.84423683343917062e3, 1.28261652607737228e3, 2.44024637934444173e2, 2.36012909523441209e1, 1];
  const t = x * x;
  let num = 0;
  let den = 0;
  for (let i = p.length - 1; i >= 0; i--) {
    num = num * t + p[i];
    den = den * t + q[i];
  }
  return (x * num) / den;
}

export type Pattern = "none" | "smooth" | "intermittent";

export interface Forecast {
  /** Expected demand per day. */
  daily: number;
  /** The standard deviation of one day's forecast error. */
  sigma: number;
  pattern: Pattern;
  method: "none" | "ses" | "croston-sba";
  /** Average days between days with demand. */
  interval: number;
}

/**
 * Syntetos and Boylan's cut-off: when demand occurs on fewer than about one
 * day in 1.32, it is treated as intermittent.
 */
export const INTERMITTENT_INTERVAL = 1.32;

/**
 * Forecasts daily demand from a history of daily totals (oldest first,
 * zeros included). alpha is the smoothing weight given to the newest
 * observation.
 */
export function forecast(history: number[], alpha = 0.2): Forecast {
  const demandDays = history.filter((q) => q > 0).length;
  if (demandDays === 0) return { daily: 0, sigma: 0, pattern: "none", method: "none", interval: Infinity };
  const interval = history.length / demandDays;
  if (interval < INTERMITTENT_INTERVAL) {
    const { level, sigma } = ses(history, alpha);
    return { daily: level, sigma, pattern: "smooth", method: "ses", interval };
  }
  const { daily, sigma } = croston(history, alpha);
  return { daily, sigma, pattern: "intermittent", method: "croston-sba", interval };
}

/**
 * Simple exponential smoothing. Starts from the mean of the first few days
 * and measures the one-step-ahead errors on the rest.
 */
export function ses(history: number[], alpha: number): { level: number; sigma: number } {
  const warm = Math.min(history.length, 7);
  let level = history.slice(0, warm).reduce((s, q) => s + q, 0) / warm;
  const errors: number[] = [];
  for (let i = warm; i < history.length; i++) {
    errors.push(history[i] - level);
    level += alpha * (history[i] - level);
  }
  return { level, sigma: rmse(errors, history) };
}

/**
 * Croston's method: smooth the size of non-zero demands and the gaps between
 * them separately, and forecast size / gap. The (1 - alpha / 2) factor is
 * Syntetos and Boylan's correction for the original method's upward bias.
 */
export function croston(history: number[], alpha: number): { daily: number; sigma: number } {
  let size = -1;
  let gap = 0;
  let sinceLast = 0;
  const errors: number[] = [];
  for (const q of history) {
    sinceLast += 1;
    if (size >= 0) errors.push(q - ((1 - alpha / 2) * size) / gap);
    if (q > 0) {
      if (size < 0) {
        size = q;
        gap = sinceLast;
      } else {
        size += alpha * (q - size);
        gap += alpha * (sinceLast - gap);
      }
      sinceLast = 0;
    }
  }
  return { daily: ((1 - alpha / 2) * size) / gap, sigma: rmse(errors, history) };
}

/** Root mean square error, or the plain standard deviation of the data when there are too few errors to judge. */
function rmse(errors: number[], history: number[]): number {
  if (errors.length >= 5) return Math.sqrt(errors.reduce((s, e) => s + e * e, 0) / errors.length);
  const mean = history.reduce((s, q) => s + q, 0) / history.length;
  return Math.sqrt(history.reduce((s, q) => s + (q - mean) ** 2, 0) / Math.max(1, history.length - 1));
}

/** Safety stock for a lead time, so stock runs out in no more than (1 - serviceLevel) of replenishment cycles. */
export function safetyStock(sigmaDaily: number, leadTimeDays: number, serviceLevel: number): number {
  return normalQuantile(serviceLevel) * sigmaDaily * Math.sqrt(leadTimeDays);
}

/** The economic order quantity: the batch size that balances ordering cost against holding cost. */
export function economicOrderQuantity(annualDemand: number, orderCost: number, holdingCostPerUnitYear: number): number {
  if (annualDemand <= 0 || holdingCostPerUnitYear <= 0) return 0;
  return Math.sqrt((2 * annualDemand * orderCost) / holdingCostPerUnitYear);
}
