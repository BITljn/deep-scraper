import assert from "node:assert/strict";
import test from "node:test";
import { applyDividendOffset } from "../src/lib/dividendOffset.ts";

function apply(realized: string, taxable: string, dividend = "1000", withheld = "100") {
  const scheme = {
    capital_realized_gain_cny: realized,
    capital_taxable_gain_cny: taxable,
    capital_tax_cny: String(Number(taxable) * 0.2),
    dividend_income_cny: dividend,
    dividend_tax_cny: String(Number(dividend) * 0.2),
    foreign_tax_paid_cny: withheld,
    is_explainable: true,
  };
  const report = applyDividendOffset({ schemes: [scheme], best_scheme: null } as never);
  const result = report.schemes[0]!;
  return [result.dividend_loss_offset_cny, result.dividend_tax_cny, result.foreign_tax_credit_used_cny, result.tax_due_cny];
}

test("a net gain after portfolio netting leaves no loss for dividends", () => {
  assert.deepEqual(apply("500", "500"), [0, 200, 100, 200]);
});

test("a remaining net loss partly offsets dividends", () => {
  assert.deepEqual(apply("-400", "0"), [400, 120, 100, 20]);
});

test("unused per-sale losses offset dividends only up to dividend income", () => {
  assert.deepEqual(apply("-1000", "2000"), [1000, 0, 100, 300]);
});

test("foreign tax credit never exceeds the remaining tax", () => {
  assert.deepEqual(apply("-5000", "0"), [1000, 0, 0, 0]);
});
