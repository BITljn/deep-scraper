import type { TaxScheme } from "../api/types";

const taxRate = 0.2;
const roundCny = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

export interface LossHarvest {
  // 再实现这么多净亏损，税额降到最低。再多亏损不会继续省税。
  lossCny: number;
  taxSavedCny: number;
  taxAfterCny: number;
  // 当前方案是否允许新增亏损抵税。
  usable: boolean;
}

export function calculateLossHarvest(
  scheme: Pick<
    TaxScheme,
    "loss_policy" | "capital_taxable_gain_cny" | "capital_tax_cny" | "dividend_tax_cny" | "foreign_tax_paid_cny"
  >,
  offsetDividends: boolean,
): LossHarvest {
  const nettable = scheme.loss_policy === "portfolio_net";
  const dividendTax = Number(scheme.dividend_tax_cny);
  const grossTax = Number(scheme.capital_tax_cny) + dividendTax;
  const credit = Number(scheme.foreign_tax_paid_cny);
  const due = Math.max(0, grossTax - credit);
  const offsettable = (nettable ? Number(scheme.capital_taxable_gain_cny) : 0) + (offsetDividends ? dividendTax / taxRate : 0);
  // 境外已缴税能抵掉的那部分税，不需要再用亏损去抵。
  const loss = Math.min(offsettable, due / taxRate);
  const after = Math.max(0, due - loss * taxRate);
  return {
    lossCny: roundCny(loss),
    taxSavedCny: roundCny(due - after),
    taxAfterCny: roundCny(after),
    usable: nettable || offsetDividends,
  };
}
