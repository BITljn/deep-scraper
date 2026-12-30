import type { TaxReport, TaxScheme } from "../api/types";

const taxRate = 0.2;
const roundCny = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

// 只使用亏损抵扣方式尚未用掉的亏损，避免同一笔亏损抵两次。
export function unusedLossCny(scheme: Pick<TaxScheme, "capital_taxable_gain_cny" | "capital_realized_gain_cny">): number {
  return Math.max(0, roundCny(Number(scheme.capital_taxable_gain_cny) - Number(scheme.capital_realized_gain_cny)));
}

function offsetScheme(scheme: TaxScheme): TaxScheme {
  const income = Number(scheme.dividend_income_cny);
  const offset = Math.min(income, unusedLossCny(scheme));
  const dividendTax = roundCny((income - offset) * taxRate);
  const grossTax = Number(scheme.capital_tax_cny) + dividendTax;
  const credit = Math.min(Number(scheme.foreign_tax_paid_cny), grossTax);
  return {
    ...scheme,
    risk_level: "aggressive",
    is_explainable: false,
    dividend_loss_offset_cny: offset,
    dividend_tax_cny: dividendTax,
    foreign_tax_credit_used_cny: roundCny(credit),
    tax_due_cny: roundCny(grossTax - credit),
  };
}

export function applyDividendOffset(report: TaxReport): TaxReport {
  return {
    ...report,
    schemes: report.schemes.map(offsetScheme),
    best_scheme: report.best_scheme && offsetScheme(report.best_scheme),
  };
}
