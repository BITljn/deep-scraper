import type { TaxReport, TaxScheme } from "../api/types";

const usOptionSymbol = /^[A-Z.]+\d{6}[CP]\d+\.US$/i;

export type ProfitCategory = "stock" | "option" | "dividend";

export interface ProfitCategoryRow {
  category: ProfitCategory;
  profitCny: number;
  lossCny: number;
  netCny: number;
  count: number | null;
}

export interface ProfitSummary {
  rows: ProfitCategoryRow[];
  total: Omit<ProfitCategoryRow, "category" | "count">;
  // 已指派的权利金税务处理未定，单列，不计入合计。缺汇率时为 null。
  assignedPremiumCny: number | null;
  assignedPremiumCount: number;
}

export function summarizeProfit(
  scheme: Pick<TaxScheme, "cost_trace" | "dividend_income_cny" | "foreign_tax_paid_cny">,
  assignments: TaxReport["option_assignments"] = [],
): ProfitSummary {
  const stock: ProfitCategoryRow = { category: "stock", profitCny: 0, lossCny: 0, netCny: 0, count: 0 };
  const option: ProfitCategoryRow = { category: "option", profitCny: 0, lossCny: 0, netCny: 0, count: 0 };
  for (const sale of scheme.cost_trace ?? []) {
    const row = usOptionSymbol.test(sale.symbol) ? option : stock;
    const gain = Number(sale.gain_cny);
    if (gain >= 0) row.profitCny += gain;
    else row.lossCny += gain;
    row.netCny += gain;
    row.count = (row.count ?? 0) + 1;
  }
  const gross = Number(scheme.dividend_income_cny);
  const withheld = Number(scheme.foreign_tax_paid_cny);
  const dividend: ProfitCategoryRow = {
    category: "dividend", profitCny: gross, lossCny: 0 - withheld, netCny: gross - withheld, count: null,
  };
  const rows = [stock, option, dividend];
  const sum = (key: "profitCny" | "lossCny" | "netCny") => rows.reduce((total, row) => total + row[key], 0);
  return {
    rows,
    total: { profitCny: sum("profitCny"), lossCny: sum("lossCny"), netCny: sum("netCny") },
    assignedPremiumCny: assignments.some((item) => item.net_premium_cny == null)
      ? null
      : assignments.reduce((total, item) => total + Number(item.net_premium_cny), 0),
    assignedPremiumCount: assignments.length,
  };
}
