import assert from "node:assert/strict";
import test from "node:test";
import { summarizeProfit } from "../src/lib/profitByCategory.ts";

const sale = (symbol: string, gain_cny: string) => ({ symbol, gain_cny }) as never;

test("summarizeProfit splits stocks, options and dividends", () => {
  const result = summarizeProfit(
    {
      cost_trace: [
        sale("BRK.B.US", "100.50"),
        sale("700.HK", "-40.50"),
        sale("BRKB270115C500000.US", "300"),
        sale("NVDA270115P225000.US", "-50"),
      ],
      dividend_income_cny: "20",
      foreign_tax_paid_cny: "2",
    },
    [{ net_premium_cny: "70" } as never],
  );

  assert.deepEqual(result.rows.map((row) => [row.category, row.profitCny, row.lossCny, row.netCny, row.count]), [
    ["stock", 100.5, -40.5, 60, 2],
    ["option", 300, -50, 250, 2],
    ["dividend", 20, -2, 18, null],
  ]);
  assert.equal(result.total.netCny, 328);
  assert.equal(result.assignedPremiumCny, 70);
});

test("summarizeProfit reports assigned premium as unknown without an FX rate", () => {
  const result = summarizeProfit(
    { cost_trace: [], dividend_income_cny: "0", foreign_tax_paid_cny: "0" },
    [{ net_premium_cny: null } as never],
  );
  assert.equal(result.assignedPremiumCny, null);
  assert.equal(result.assignedPremiumCount, 1);
});
