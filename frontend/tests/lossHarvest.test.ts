import assert from "node:assert/strict";
import test from "node:test";
import { calculateLossHarvest } from "../src/lib/lossHarvest.ts";

const scheme = (loss_policy: string, gain: number, dividendTax = 200, withheld = 100) => ({
  loss_policy,
  capital_taxable_gain_cny: gain,
  capital_tax_cny: gain * 0.2,
  dividend_tax_cny: dividendTax,
  foreign_tax_paid_cny: withheld,
});

test("portfolio netting needs a loss equal to the gain and leaves dividend tax", () => {
  assert.deepEqual(calculateLossHarvest(scheme("portfolio_net", 5000), false), {
    lossCny: 5000, taxSavedCny: 1000, taxAfterCny: 100, usable: true,
  });
});

test("dividend offset stops once foreign tax credit covers the rest", () => {
  assert.deepEqual(calculateLossHarvest(scheme("portfolio_net", 5000), true), {
    lossCny: 5500, taxSavedCny: 1100, taxAfterCny: 0, usable: true,
  });
});

test("gain-only taxation gets no benefit from more losses", () => {
  assert.deepEqual(calculateLossHarvest(scheme("per_sale", 5000), false), {
    lossCny: 0, taxSavedCny: 0, taxAfterCny: 1100, usable: false,
  });
});

test("no loss is needed when nothing is due", () => {
  assert.equal(calculateLossHarvest(scheme("portfolio_net", 0, 50, 100), true).lossCny, 0);
});
