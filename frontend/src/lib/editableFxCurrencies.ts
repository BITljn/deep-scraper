import type { TaxReport } from "@/api/types";

/** 官方年末价还没有的币种才允许手动设置。 */
export function editableFxCurrencies(report: TaxReport): string[] {
  const loaded = Object.keys(report.tax_fx_rates);
  // 一个汇率都没有时，至少给出 USD 的输入框。
  const currencies = loaded.length ? loaded : ["USD"];
  return currencies.filter(
    (currency) =>
      ["USD", "HKD"].includes(currency) &&
      (!loaded.includes(currency) ||
        Boolean(report.estimated_fx_rates?.includes(currency)) ||
        Boolean(report.manual_fx_rates?.includes(currency))),
  );
}
