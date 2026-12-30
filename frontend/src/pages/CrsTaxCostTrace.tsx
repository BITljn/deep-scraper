import { useQuery } from "@tanstack/react-query";
import * as Tooltip from "@radix-ui/react-tooltip";
import { motion } from "framer-motion";
import { useEffect, useMemo, useState } from "react";
import { flushSync } from "react-dom";
import { useNavigate, useSearchParams } from "react-router-dom";
import { fetchTaxReport } from "@/api/tax";
import { applyDividendOffset } from "@/lib/dividendOffset";
import type { TaxCostTraceMatch, TaxCostTraceSale, TaxReport, TaxScheme } from "@/api/types";
import { toNumber } from "@/lib/format";

type Lang = "en" | "zh";
type OptionOpeningSide = "Buy" | "Sell";
type ShortOption = NonNullable<TaxReport["short_options"]>[number];
type OptionAssignment = NonNullable<TaxReport["option_assignments"]>[number];
type DividendBySymbol = NonNullable<TaxReport["dividends"]["by_symbol"]>[number];
type PnlSort = "default" | "gains" | "losses";
type PnlGrouping = "category" | "underlying";

const US_OPTION_SYMBOL = /^([A-Z.]+)\d{6}([CP])\d+\.US$/i;

const copy = {
  en: {
    back: "Back",
    title: "Cost trace",
    subtitle:
      "Trace every sale back to matched buy lots. Keep this as an audit trail for the selected tax calculation method.",
    loading: "Loading cost trace...",
    missing: "No cost trace found for this scheme.",
    method: "Method",
    year: "Year",
    sales: "Sales",
    positiveGain: "Positive gains",
    negativeGain: "Negative gains",
    actualLossOffset: "Actual loss offset",
    dividendLossOffset: "Loss used against dividends",
    symbolPnlChart: "Gains, losses and dividends by symbol",
    stocks: "Stocks",
    options: "Options",
    dividends: "Dividends",
    sortBy: "Sort by",
    groupBy: "Group by",
    byCategory: "By category",
    byUnderlying: "By underlying",
    groupNet: "Underlying net",
    categoryNet: "Total net gain",
    defaultSort: "Default",
    gainsFirst: "Highest net gain first",
    lossesFirst: "Largest net loss first",
    grossDividend: "Gross dividend",
    dividendWithheld: "Dividend withholding and fees",
    netDividend: "Net dividend",
    unknownSymbol: "Unknown symbol",
    missingDividendFx: "FX rate unavailable",
    closedPosition: "Closed",
    openPosition: "Open",
    pendingSettlement: "Settlement unverified",
    netGain: "Realized net gain",
    openPremium: "Open net premium",
    assignmentPremium: "Assigned net premium",
    assigned: "Assigned",
    assignmentTaxReview: "Tax treatment pending review",
    missingPremiumFx: "FX rate unavailable",
    noRealizedGain: "No realized gain yet",
    remainingShares: "Remaining shares",
    remainingContracts: "Remaining contracts",
    closedContracts: "Closed contracts",
    unknownDirection: "Direction unverified",
    viewTrades: "View trades",
    hideTrades: "Hide trades",
    positiveGainSummary: "Positive gains by symbol",
    negativeGainSummary: "Negative gains by symbol",
    summaryTotal: "Total",
    symbol: "Symbol",
    tradeCount: "Trades",
    totalShares: "Total shares",
    totalGain: "Total gain CNY",
    tradeDate: "Date",
    tradeGain: "Gain CNY",
    taxDue: "Tax due",
    sale: "Sale",
    sellTime: "Sell time",
    sellOrder: "Sell order",
    sellTrade: "Sell trade",
    sellPrice: "Sell price",
    sellQty: "Sell qty",
    matchedQty: "Matched qty",
    unmatchedQty: "Unmatched qty",
    proceeds: "Proceeds CNY",
    cost: "Cost CNY",
    gain: "Gain CNY",
    buyTime: "Buy time",
    buyOrder: "Buy order",
    buyTrade: "Buy trade",
    buyPrice: "Buy price",
    buyQty: "Matched buy qty",
    unitCost: "Unit cost CNY",
    matchedCost: "Matched cost CNY",
    buyFee: "Buy fee CNY",
    summary: "Summary",
    taxAmount: "Tax amount",
    sharesSold: "Shares sold",
    buyRemaining: "Buy remaining",
    beforeRemaining: "Before remaining",
    tradeShares: "Trade shares",
    afterRemaining: "After remaining",
    sellShares: "Sell shares",
    allocatedProceeds: "Allocated proceeds CNY",
    print: "Print",
    generateReport: "Generate tax report",
    hideReport: "Hide tax report",
  },
  zh: {
    back: "返回",
    title: "成本追踪明细",
    subtitle: "逐笔核对已实现损益、开平仓成交和匹配成本，作为所选税务计算方法的留档材料。",
    loading: "正在加载成本追踪...",
    missing: "该方案暂无成本追踪明细。",
    method: "成本方法",
    year: "年度",
    sales: "已实现损益笔数",
    positiveGain: "正收益合计",
    negativeGain: "负收益合计",
    actualLossOffset: "实际抵扣亏损",
    dividendLossOffset: "用于抵扣股息的亏损",
    symbolPnlChart: "标的盈亏与股息",
    stocks: "股票",
    options: "期权",
    dividends: "股息",
    sortBy: "排序",
    groupBy: "分组",
    byCategory: "按类别",
    byUnderlying: "按标的",
    groupNet: "标的净额",
    categoryNet: "收益总额",
    defaultSort: "默认顺序",
    gainsFirst: "净收益优先",
    lossesFirst: "净亏损优先",
    grossDividend: "股息毛额",
    dividendWithheld: "股息预扣税及费用",
    netDividend: "股息净额",
    unknownSymbol: "未识别标的",
    missingDividendFx: "缺少折算汇率",
    closedPosition: "已清仓",
    openPosition: "持仓中",
    pendingSettlement: "到期待核对",
    netGain: "已实现净收益",
    openPremium: "未平仓净权利金",
    assignmentPremium: "已指派净权利金",
    assigned: "已被指派",
    assignmentTaxReview: "税务处理待核对",
    missingPremiumFx: "缺少折算汇率",
    noRealizedGain: "暂无已实现损益",
    remainingShares: "剩余持仓",
    remainingContracts: "剩余持仓",
    closedContracts: "已平仓张数",
    unknownDirection: "方向待核对",
    viewTrades: "查看交易",
    hideTrades: "收起交易",
    positiveGainSummary: "正收益按股票汇总",
    negativeGainSummary: "负收益按股票汇总",
    summaryTotal: "总额",
    symbol: "标的",
    tradeCount: "交易次数",
    totalShares: "卖出股数",
    totalGain: "收益合计 CNY",
    tradeDate: "时间",
    tradeGain: "每次收益 CNY",
    taxDue: "应补税额",
    sale: "卖出",
    sellTime: "卖出时间",
    sellOrder: "卖出订单",
    sellTrade: "卖出成交",
    sellPrice: "卖出价",
    sellQty: "卖出数量",
    matchedQty: "匹配数量",
    unmatchedQty: "未匹配数量",
    proceeds: "卖出收入 CNY",
    cost: "成本 CNY",
    gain: "收益 CNY",
    buyTime: "买入时间",
    buyOrder: "买入订单",
    buyTrade: "买入成交",
    buyPrice: "买入价",
    buyQty: "匹配买入数量",
    unitCost: "单位成本 CNY",
    matchedCost: "匹配成本 CNY",
    buyFee: "买入费用 CNY",
    summary: "汇总",
    taxAmount: "纳税额",
    sharesSold: "Share 卖出占比",
    buyRemaining: "买单剩余 share",
    beforeRemaining: "交易前剩余",
    tradeShares: "本次交易 share",
    afterRemaining: "交易后剩余",
    sellShares: "卖出数量",
    allocatedProceeds: "分摊卖出收入 CNY",
    print: "打印",
    generateReport: "生成报税表格",
    hideReport: "收起报税表格",
  },
} satisfies Record<Lang, Record<string, string>>;

function money(v: number | string | null | undefined): string {
  return `¥${toNumber(v).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function compactNumber(v: number | string | null | undefined): string {
  return toNumber(v).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function dateOnly(value: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value.slice(0, 10);
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(parsed);
}

function methodLabel(method: string, lang: Lang): string {
  if (method === "fifo") return "FIFO";
  if (method === "lifo") return lang === "zh" ? "后进先出" : "LIFO";
  if (method === "weighted_average") return lang === "zh" ? "移动加权" : "Weighted avg";
  if (method === "highest_cost") return lang === "zh" ? "高成本优先" : "High cost";
  return method;
}

function lossLabel(policy: string, lang: Lang): string {
  if (policy === "per_sale") return lang === "zh" ? "盈利计税（亏损不抵）" : "Gain-only";
  if (policy === "symbol_net") return lang === "zh" ? "同标的抵扣" : "Same-symbol netting";
  if (policy === "portfolio_net") return lang === "zh" ? "盈亏相抵" : "Portfolio netting";
  return policy;
}

function normalizeSchemeKey(value: string | null): string {
  return (value ?? "highest_cost:portfolio_net").replace(":symbol_net", ":portfolio_net");
}

export function CrsTaxCostTrace() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const year = Number(params.get("year") ?? new Date().getFullYear() - 1);
  const schemeKey = normalizeSchemeKey(params.get("scheme_key"));
  const lang: Lang = params.get("lang") === "en" ? "en" : "zh";
  const offsetDividends = params.get("dividend_offset") === "1";
  const t = copy[lang];
  const [showTaxReport, setShowTaxReport] = useState(false);
  const [isPrinting, setIsPrinting] = useState(false);

  useEffect(() => {
    const beforePrint = () => flushSync(() => setIsPrinting(true));
    const afterPrint = () => setIsPrinting(false);
    window.addEventListener("beforeprint", beforePrint);
    window.addEventListener("afterprint", afterPrint);
    return () => {
      window.removeEventListener("beforeprint", beforePrint);
      window.removeEventListener("afterprint", afterPrint);
    };
  }, []);

  const reportQuery = useQuery({
    queryKey: ["tax-report", year],
    queryFn: () => fetchTaxReport(year),
    select: offsetDividends ? applyDividendOffset : undefined,
  });

  const scheme = reportQuery.data?.schemes.find((item) => item.scheme_key === schemeKey) ?? null;
  const dividendRows = reportQuery.data?.dividends.by_symbol ?? [];
  const trace = scheme?.cost_trace ?? [];
  const reportRows = useMemo(() => buildReportRows(trace), [trace]);
  const lossOffsetCny = reportQuery.data && scheme ? calculateLossOffsetCny(reportQuery.data, scheme) : 0;
  const positiveGainCny = useMemo(() => calculatePositiveGainCny(trace), [trace]);
  const positiveGainRows = useMemo(() => buildPositiveGainSummary(trace), [trace]);
  const negativeGainRows = useMemo(() => buildNegativeGainSummary(trace), [trace]);
  const symbolPnlRows = useMemo(
    () => buildSymbolPnlRows(
      trace,
      reportQuery.data?.current_position_quantities ?? reportQuery.data?.position_quantities,
      reportQuery.data?.short_options,
      reportQuery.data?.option_assignments,
    ),
    [trace, reportQuery.data?.current_position_quantities, reportQuery.data?.position_quantities,
      reportQuery.data?.short_options, reportQuery.data?.option_assignments],
  );
  const negativeGainCny = useMemo(
    () => negativeGainRows.reduce((sum, row) => sum + row.totalGainCny, 0),
    [negativeGainRows],
  );

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="cost-trace-print mx-auto max-w-[1280px] space-y-6 pb-12">
      <header className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
        <div>
          <button
            type="button"
            onClick={() => navigate(`/crs-tax?year=${year}&scheme_key=${encodeURIComponent(schemeKey)}&lang=${lang}${offsetDividends ? "&dividend_offset=1" : ""}`)}
            className="no-print mb-4 rounded-md border border-white/[0.08] bg-white/[0.03] px-3 py-2 font-mono text-xs text-[var(--text-secondary)] transition-colors hover:border-white/[0.16]"
          >
            {t.back}
          </button>
          <h1 className="font-heading text-2xl font-semibold text-[var(--text-primary)]">{t.title}</h1>
          <p className="mt-2 max-w-3xl font-mono text-xs leading-5 text-[var(--text-secondary)]">{t.subtitle}</p>
        </div>
        <div className="no-print flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex h-10 w-fit items-center justify-center rounded-md border border-white/[0.12] bg-white/[0.03] px-4 font-mono text-xs font-semibold text-[var(--text-primary)] transition-colors hover:border-white/[0.2] disabled:cursor-not-allowed disabled:text-[var(--text-secondary)]"
            disabled={!scheme}
          >
            {t.print}
          </button>
          <button
            type="button"
            onClick={() => setShowTaxReport((value) => !value)}
            className="inline-flex h-10 w-fit items-center justify-center rounded-md border border-[var(--cyan)]/40 bg-[var(--cyan)]/10 px-4 font-mono text-xs font-semibold text-[var(--cyan)] transition-colors hover:bg-[var(--cyan)]/16 disabled:cursor-not-allowed disabled:border-white/[0.08] disabled:text-[var(--text-secondary)]"
            disabled={!scheme}
          >
            {showTaxReport ? t.hideReport : t.generateReport}
          </button>
        </div>
      </header>

      <section className="grid grid-cols-2 gap-3 md:grid-cols-6">
        <MiniStat label={t.year} value={String(year)} />
        <MiniStat label={t.method} value={scheme ? `${methodLabel(scheme.cost_method, lang)} · ${lossLabel(scheme.loss_policy, lang)}` : schemeKey} />
        <MiniStat label={t.sales} value={String(trace.length || scheme?.sale_count || 0)} />
        <MiniStat label={t.positiveGain} value={money(positiveGainCny)} />
        <MiniStat label={t.negativeGain} value={money(negativeGainCny)} />
        {scheme?.loss_policy !== "per_sale" && <MiniStat label={t.actualLossOffset} value={money(lossOffsetCny)} />}
        {offsetDividends && <MiniStat label={t.dividendLossOffset} value={money(scheme?.dividend_loss_offset_cny)} />}
        <MiniStat label={t.taxDue} value={money(scheme?.tax_due_cny)} />
      </section>

      {!showTaxReport && (
        <>
          <Tooltip.Provider delayDuration={150} disableHoverableContent>
            <SymbolPnlChart rows={symbolPnlRows} dividends={dividendRows} lang={lang} />
          </Tooltip.Provider>
          <GainSummary rows={positiveGainRows} lang={lang} title={t.positiveGainSummary} tone="green" />
          <GainSummary rows={negativeGainRows} lang={lang} title={t.negativeGainSummary} tone="red" />
        </>
      )}

      {showTaxReport && reportQuery.data && scheme && (
        <ChinaUsTaxReport report={reportQuery.data} scheme={scheme} rows={reportRows} />
      )}

      {(reportQuery.isLoading || (!symbolPnlRows.length && !dividendRows.length)) && (
        <p className="glass-card p-4 font-mono text-xs text-[var(--text-secondary)]">
          {reportQuery.isLoading ? t.loading : t.missing}
        </p>
      )}
      {isPrinting && trace.length > 0 && (
        <section className="glass-card hidden divide-y divide-white/[0.06] print:block">
          {trace.map((sale) => <SaleTrace key={saleKey(sale)} sale={sale} lang={lang} />)}
        </section>
      )}
    </motion.div>
  );
}

interface ReportRow {
  key: string;
  asset: string;
  acquiredDate: string;
  soldDate: string;
  quantity: number | string;
  proceedsCny: number;
  costCny: number;
  adjustmentCny: number;
  gainCny: number;
  term: "short" | "long";
  evidence: string;
}

interface PositiveGainEvent {
  key: string;
  date: string;
  quantity: number;
  gainCny: number;
}

interface PositiveGainSummaryRow {
  symbol: string;
  events: PositiveGainEvent[];
  totalQuantity: number;
  totalGainCny: number;
}

interface SymbolPnlRow {
  symbol: string;
  trades: TaxCostTraceSale[];
  positiveGainCny: number;
  negativeGainCny: number;
  netGainCny: number;
  soldQuantity: number;
  remainingQuantity: number;
  isClosed: boolean;
  openingSides: Set<OptionOpeningSide>;
  shortOption?: ShortOption;
  assignments: OptionAssignment[];
  assignmentPremiumCny: number | null;
}

function buildReportRows(trace: TaxCostTraceSale[]): ReportRow[] {
  return trace.flatMap((sale) =>
    sale.matches.map((match, index) => {
      const matchedCost = toNumber(match.matched_cost_cny);
      const saleMatchedQty = toNumber(sale.matched_quantity);
      const matchQty = toNumber(match.matched_quantity);
      const allocatedProceeds = toNumber(match.matched_proceeds_cny
        ?? (saleMatchedQty ? (toNumber(sale.proceeds_cny) * matchQty) / saleMatchedQty : 0));
      const gain = allocatedProceeds - matchedCost;
      const acquiredDate = dateOnly(match.buy_time);
      const soldDate = dateOnly(sale.sell_time);
      return {
        key: `${sale.index}-${sale.sell_trade_id}-${match.buy_trade_id}-${index}`,
        asset: `${sale.symbol} 境外证券 · 数量 ${compactNumber(match.matched_quantity)}`,
        acquiredDate,
        soldDate,
        quantity: compactNumber(match.matched_quantity),
        proceedsCny: allocatedProceeds,
        costCny: matchedCost,
        adjustmentCny: 0,
        gainCny: gain,
        term: holdingTerm(acquiredDate, soldDate),
        evidence: sale.realization === "buy_to_close"
          ? `卖出开仓 ${match.buy_trade_id} / 买回平仓 ${sale.sell_trade_id}`
          : `卖出成交 ${sale.sell_trade_id} / 买入成交 ${match.buy_trade_id}`,
      };
    }),
  );
}

function buildPositiveGainSummary(trace: TaxCostTraceSale[]): PositiveGainSummaryRow[] {
  const bySymbol = new Map<string, PositiveGainSummaryRow>();
  trace.forEach((sale) => {
    const gain = toNumber(sale.gain_cny);
    if (gain <= 0) return;

    const matchedQty = toNumber(sale.matched_quantity);
    const current = bySymbol.get(sale.symbol) ?? {
      symbol: sale.symbol,
      events: [],
      totalQuantity: 0,
      totalGainCny: 0,
    };
    current.events.push({
      key: `${sale.index}-${sale.sell_trade_id}`,
      date: dateOnly(sale.sell_time),
      quantity: matchedQty,
      gainCny: gain,
    });
    current.totalQuantity += matchedQty;
    current.totalGainCny += gain;
    bySymbol.set(sale.symbol, current);
  });

  return Array.from(bySymbol.values()).sort((a, b) => b.totalGainCny - a.totalGainCny);
}

function buildNegativeGainSummary(trace: TaxCostTraceSale[]): PositiveGainSummaryRow[] {
  const bySymbol = new Map<string, PositiveGainSummaryRow>();
  trace.forEach((sale) => {
    const gain = toNumber(sale.gain_cny);
    if (gain >= 0) return;

    const matchedQty = toNumber(sale.matched_quantity);
    const current = bySymbol.get(sale.symbol) ?? {
      symbol: sale.symbol,
      events: [],
      totalQuantity: 0,
      totalGainCny: 0,
    };
    current.events.push({
      key: `${sale.index}-${sale.sell_trade_id}`,
      date: dateOnly(sale.sell_time),
      quantity: matchedQty,
      gainCny: gain,
    });
    current.totalQuantity += matchedQty;
    current.totalGainCny += gain;
    bySymbol.set(sale.symbol, current);
  });

  return Array.from(bySymbol.values()).sort((a, b) => a.totalGainCny - b.totalGainCny);
}

function buildSymbolPnlRows(
  trace: TaxCostTraceSale[],
  positionQuantities?: Record<string, number | string>,
  shortOptions: ShortOption[] = [],
  assignments: OptionAssignment[] = [],
): SymbolPnlRow[] {
  const bySymbol = new Map<string, SymbolPnlRow>();
  function getRow(symbol: string): SymbolPnlRow {
    const existing = bySymbol.get(symbol);
    if (existing) return existing;
    const row: SymbolPnlRow = {
      symbol,
      trades: [],
      assignments: [],
      assignmentPremiumCny: null,
      positiveGainCny: 0,
      negativeGainCny: 0,
      netGainCny: 0,
      soldQuantity: 0,
      remainingQuantity: 0,
      isClosed: true,
      openingSides: new Set<OptionOpeningSide>(),
    };
    bySymbol.set(symbol, row);
    return row;
  }

  trace.forEach((sale) => {
    const current = getRow(sale.symbol);
    current.trades.push(sale);
    const gain = toNumber(sale.gain_cny);
    if (gain >= 0) {
      current.positiveGainCny += gain;
    } else {
      current.negativeGainCny += gain;
    }
    current.netGainCny += gain;
    const matchedQuantity = toNumber(sale.matched_quantity);
    current.soldQuantity += matchedQuantity;
    if (matchedQuantity > 0) {
      current.openingSides.add(sale.realization === "buy_to_close" ? "Sell" : "Buy");
    }
  });

  shortOptions.forEach((position) => {
    const row = getRow(position.symbol);
    row.shortOption = position;
    row.openingSides.add("Sell");
  });

  assignments.forEach((assignment) => {
    const row = getRow(assignment.symbol);
    row.assignments.push(assignment);
    row.openingSides.add("Sell");
    if (assignment.net_premium_cny != null) {
      row.assignmentPremiumCny = (row.assignmentPremiumCny ?? 0) + toNumber(assignment.net_premium_cny);
    }
  });

  bySymbol.forEach((row) => {
    const remaining = row.shortOption
      ? -100 * toNumber(row.shortOption.contracts)
      : toNumber(positionQuantities?.[row.symbol] ?? 0);
    row.remainingQuantity = remaining;
    row.isClosed = Math.abs(remaining) <= 0.005;
  });

  return Array.from(bySymbol.values()).sort((a, b) =>
    Number(Boolean(b.shortOption || b.assignments.length)) - Number(Boolean(a.shortOption || a.assignments.length))
    || Math.abs(b.netGainCny) - Math.abs(a.netGainCny),
  );
}

function saleKey(sale: TaxCostTraceSale): string {
  return `${sale.index}-${sale.symbol}-${sale.sell_trade_id}`;
}

function calculatePositiveGainCny(trace: TaxCostTraceSale[]): number {
  return trace.reduce((sum, sale) => {
    const gain = toNumber(sale.gain_cny);
    return gain > 0 ? sum + gain : sum;
  }, 0);
}

function holdingTerm(acquiredDate: string, soldDate: string): "short" | "long" {
  const acquired = new Date(`${acquiredDate}T00:00:00`);
  const sold = new Date(`${soldDate}T00:00:00`);
  if (Number.isNaN(acquired.getTime()) || Number.isNaN(sold.getTime())) return "short";
  const days = (sold.getTime() - acquired.getTime()) / 86_400_000;
  return days > 365 ? "long" : "short";
}

function calculateLossOffsetCny(report: TaxReport, scheme: TaxScheme): number {
  if (scheme.loss_policy === "per_sale") return 0;
  const gainOnlyScheme = report.schemes.find(
    (item) => item.cost_method === scheme.cost_method && item.loss_policy === "per_sale",
  );
  if (!gainOnlyScheme) return 0;
  return Math.max(0, toNumber(gainOnlyScheme.capital_taxable_gain_cny) - toNumber(scheme.capital_taxable_gain_cny));
}

function ChinaUsTaxReport({ report, scheme, rows }: { report: TaxReport; scheme: TaxScheme; rows: ReportRow[] }) {
  const totalProceeds = rows.reduce((sum, row) => sum + row.proceedsCny, 0);
  const totalCost = rows.reduce((sum, row) => sum + row.costCny, 0);
  const totalGain = rows.reduce((sum, row) => sum + row.gainCny, 0);
  const shortRows = rows.filter((row) => row.term === "short");
  const longRows = rows.filter((row) => row.term === "long");
  const lossOffsetCny = calculateLossOffsetCny(report, scheme);
  const hasMissingData = report.status !== "complete" || report.missing_fx_rates.length > 0 || report.unmatched_cost_lots.length > 0;

  return (
    <section className="glass-card overflow-hidden border-[var(--cyan)]/20">
      <div className="border-b border-white/[0.08] bg-white/[0.025] p-5">
        <div className="grid gap-4 lg:grid-cols-[1fr_auto]">
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <span className="rounded-sm border border-[var(--cyan)]/35 px-2 py-1 font-mono text-[10px] font-semibold text-[var(--cyan)]">
                Form 8949-style
              </span>
              <span className="font-mono text-[10px] uppercase text-[var(--text-secondary)]">
                Sales and Other Dispositions of Capital Assets / 中国境外证券财产转让所得底稿
              </span>
            </div>
            <h2 className="font-heading text-xl font-semibold text-[var(--text-primary)]">资本资产出售和其他处置明细表</h2>
            <p className="max-w-5xl text-sm leading-6 text-[var(--text-secondary)]">
              版式按 IRS Form 8949 的主结构生成：先区分短期和长期，再用 (a) 至 (h) 列列示资产描述、取得日期、处置日期、转让收入、成本基础、调整代码、调整金额和收益/亏损。中国个税不因持有期改变财产转让所得税率，本表保留短期/长期分区仅用于模拟美国表格格式和留档核对。
            </p>
          </div>
          <div className="grid min-w-[300px] grid-cols-2 gap-2">
            <FormField label="姓名" value="个人境外证券投资者" />
            <FormField label="纳税年度" value={String(report.year)} />
            <FormField label="纳税人识别号" value="留档不展示" />
            <FormField label="汇率日期" value={report.tax_fx_rate_date} />
          </div>
        </div>
      </div>

      <div className="border-b border-white/[0.06] p-5">
        <div className="grid gap-3 md:grid-cols-4">
          <MiniStat label="逐笔明细行数" value={String(rows.length)} />
          <MiniStat label="明细转让收入" value={money(totalProceeds)} />
          <MiniStat label="明细财产原值" value={money(totalCost)} />
          <MiniStat label="明细所得/亏损" value={money(totalGain)} />
        </div>
      </div>

      <div className="space-y-5 p-5">
        <Form8949Part
          title="Part I 短期交易"
          subtitle="持有 1 年或以下的资本资产交易。中国申报口径下仅用于模拟 Form 8949 分类，不改变 20% 财产转让所得税率。"
          checkboxRows={[
            ["A", "已由券商税表报告，且成本基础已报告给税务机关", false],
            ["B", "已由券商税表报告，但成本基础未报告给税务机关", false],
            ["C", "未收到美国 Form 1099-B/1099-DA；使用券商流水和自有记录生成", true],
          ]}
          rows={shortRows}
        />
        <Form8949Part
          title="Part II 长期交易"
          subtitle="持有超过 1 年的资本资产交易。该分区用于保留 IRS Form 8949 的 Part II 结构。"
          checkboxRows={[
            ["D", "已由券商税表报告，且成本基础已报告给税务机关", false],
            ["E", "已由券商税表报告，但成本基础未报告给税务机关", false],
            ["F", "未收到美国 Form 1099-B/1099-DA；使用券商流水和自有记录生成", true],
          ]}
          rows={longRows}
        />
        <FormDividendPart report={report} scheme={scheme} />
      </div>

      <div className="grid gap-4 border-t border-white/[0.06] p-5 lg:grid-cols-[0.92fr_1.08fr]">
        <div className="rounded-md border border-white/[0.06] bg-white/[0.02] p-4">
          <h3 className="font-heading text-sm font-semibold text-[var(--text-primary)]">Schedule D 风格年度汇总</h3>
          <div className="mt-3 space-y-2">
            <ReportSplit label="状态" value={hasMissingData ? "需复核" : "数据完整"} accent={hasMissingData ? "amber" : "green"} />
            <ReportSplit label="成本方法" value={`${methodLabel(scheme.cost_method, "zh")} · ${lossLabel(scheme.loss_policy, "zh")}`} />
            <ReportSplit label="税法汇率日期" value={report.tax_fx_rate_date} />
            <ReportSplit label="处置收入及已结算权利金" value={money(scheme.capital_proceeds_cny)} />
            <ReportSplit label="成本及相关费用" value={money(scheme.capital_cost_cny)} />
            {scheme.loss_policy !== "per_sale" && <ReportSplit label="实际抵扣亏损" value={money(lossOffsetCny)} />}
            <ReportSplit label="资本应税收益" value={money(scheme.capital_taxable_gain_cny)} />
            <ReportSplit label="资本税额 20%" value={money(scheme.capital_tax_cny)} />
            {scheme.dividend_loss_offset_cny != null && (
              <ReportSplit label="股息抵扣亏损（待税务确认）" value={money(scheme.dividend_loss_offset_cny)} accent="amber" />
            )}
            <ReportSplit label="股息税额 20%" value={money(scheme.dividend_tax_cny)} />
            <ReportSplit label="境外税抵免使用" value={`-${money(scheme.foreign_tax_credit_used_cny)}`} />
            <ReportSplit label="预计应补税额" value={money(scheme.tax_due_cny)} accent="cyan" />
          </div>
        </div>

        <div className="rounded-md border border-white/[0.06] bg-white/[0.02] p-4">
          <h3 className="font-heading text-sm font-semibold text-[var(--text-primary)]">法律信息与职能作用概述</h3>
          <div className="mt-3 grid gap-3 text-sm leading-6 text-[var(--text-secondary)] md:grid-cols-2">
            <p>
              美国 IRS Form 8949 的作用是列示资本资产出售或交换，并与 Form 1099-B、1099-DA、1099-S 或券商替代表单中的收入、成本基础进行勾稽；其小计再进入 Schedule D 计算整体资本利得或损失。
            </p>
            <p>
              结合中国个人所得税规则，境外证券处置一般按“财产转让所得”做留档测算：应纳税所得额以转让收入扣除财产原值和合理费用后的余额确定，适用比例税率 20%；有价证券原值通常包括买入价及买入时相关费用。
            </p>
            <p>
              本页面的职能不是生成正式税局表单，而是把交易流水、成本匹配、人民币折算、境外已缴税和应补税额组织成可追溯的工作底稿，便于后续人工复核、申报填报或交给专业人士审阅。
            </p>
            <p>
              若存在缺失汇率、未匹配成本批次或需要确认的成本方法，本表应作为“待复核版本”使用；正式申报前应以主管税务机关要求、完整券商材料和专业意见为准。
            </p>
          </div>
        </div>
      </div>

      <div className="border-t border-white/[0.06] p-5">
        <h3 className="font-heading text-sm font-semibold text-[var(--text-primary)]">附件与复核提示</h3>
        <div className="mt-3 grid gap-3 text-sm leading-6 text-[var(--text-secondary)] md:grid-cols-3">
          <p>建议随本表留存券商年度 tax statement、成交记录、订单费用、分红及预扣税流水、汇率来源记录。</p>
          <p>本表的“调整 CNY”预留给成本修正、费用调整、税法不认可损失或其他申报调整；当前基于系统数据默认填 0。</p>
          <p>参考来源：IRS Form 8949 / Schedule D；《中华人民共和国个人所得税法》及其实施条例关于财产转让所得、财产原值和合理费用的规则。</p>
        </div>
      </div>
    </section>
  );
}

function FormField({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-sm border border-white/[0.08] bg-white/[0.02] px-3 py-2">
      <p className="font-mono text-[10px] text-[var(--text-secondary)]">{label}</p>
      <p className="mt-1 truncate font-mono text-xs text-[var(--text-primary)]">{value}</p>
    </div>
  );
}

function Form8949Part({
  title,
  subtitle,
  checkboxRows,
  rows,
}: {
  title: string;
  subtitle: string;
  checkboxRows: Array<[string, string, boolean]>;
  rows: ReportRow[];
}) {
  const totals = rows.reduce(
    (acc, row) => {
      acc.proceeds += row.proceedsCny;
      acc.cost += row.costCny;
      acc.adjustment += row.adjustmentCny;
      acc.gain += row.gainCny;
      return acc;
    },
    { proceeds: 0, cost: 0, adjustment: 0, gain: 0 },
  );

  return (
    <div className="overflow-hidden rounded-md border border-white/[0.08] bg-white/[0.015]">
      <div className="border-b border-white/[0.06] bg-white/[0.025] p-4">
        <h3 className="font-heading text-base font-semibold text-[var(--text-primary)]">{title}</h3>
        <p className="mt-1 text-xs leading-5 text-[var(--text-secondary)]">{subtitle}</p>
        <div className="mt-3 grid gap-2 text-xs text-[var(--text-secondary)] lg:grid-cols-3">
          {checkboxRows.map(([code, label, checked]) => (
            <div key={code} className="flex items-start gap-2 rounded-sm border border-white/[0.06] bg-white/[0.02] px-3 py-2">
              <span className={`mt-0.5 inline-flex h-4 w-4 items-center justify-center border font-mono text-[10px] ${checked ? "border-[var(--cyan)] text-[var(--cyan)]" : "border-white/[0.18] text-transparent"}`}>
                X
              </span>
              <span>
                <span className="font-mono text-[var(--text-primary)]">({code}) </span>
                {label}
              </span>
            </div>
          ))}
        </div>
      </div>

      <div className="overflow-auto">
        <table className="w-full min-w-[1600px] text-left font-mono text-xs">
          <thead className="text-[var(--text-secondary)]">
            <tr className="border-b border-white/[0.06]">
              <th className="w-[34px] px-3 py-3 font-medium">#</th>
              <th className="px-3 py-3 font-medium">(a) 资产描述</th>
              <th className="px-3 py-3 font-medium">(b) 取得日期</th>
              <th className="px-3 py-3 font-medium">(c) 出售或处置日期</th>
              <th className="px-3 py-3 text-right font-medium">(d) 转让收入</th>
              <th className="px-3 py-3 text-right font-medium">(e) 成本或其他基础</th>
              <th className="px-3 py-3 font-medium">(f) 调整代码</th>
              <th className="px-3 py-3 text-right font-medium">(g) 调整金额</th>
              <th className="px-3 py-3 text-right font-medium">(h) 收益或亏损</th>
              <th className="px-3 py-3 font-medium">附件凭证</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={row.key} className="border-b border-white/[0.04]">
                <td className="px-3 py-3 text-[var(--text-primary)]">{index + 1}</td>
                <td className="px-3 py-3 text-[var(--text-primary)]">{row.asset}</td>
                <td className="px-3 py-3 text-[var(--text-secondary)]">{row.acquiredDate}</td>
                <td className="px-3 py-3 text-[var(--text-secondary)]">{row.soldDate}</td>
                <td className="px-3 py-3 text-right text-[var(--text-secondary)]">{money(row.proceedsCny)}</td>
                <td className="px-3 py-3 text-right text-[var(--text-secondary)]">{money(row.costCny)}</td>
                <td className="px-3 py-3 text-[var(--text-secondary)]">—</td>
                <td className="px-3 py-3 text-right text-[var(--text-secondary)]">{money(row.adjustmentCny)}</td>
                <td className={`px-3 py-3 text-right ${row.gainCny >= 0 ? "text-[var(--green)]" : "text-[var(--red)]"}`}>
                  {money(row.gainCny)}
                </td>
                <td className="px-3 py-3 text-[var(--text-secondary)]">{row.evidence}</td>
              </tr>
            ))}
            {!rows.length && (
              <tr>
                <td className="px-3 py-5 text-[var(--text-secondary)]" colSpan={10}>
                  本分区暂无交易。
                </td>
              </tr>
            )}
            <tr className="bg-white/[0.025] text-[var(--text-primary)]">
              <td className="px-3 py-3" colSpan={4}>
                第 2 行小计
              </td>
              <td className="px-3 py-3 text-right">{money(totals.proceeds)}</td>
              <td className="px-3 py-3 text-right">{money(totals.cost)}</td>
              <td className="px-3 py-3">—</td>
              <td className="px-3 py-3 text-right">{money(totals.adjustment)}</td>
              <td className="px-3 py-3 text-right">{money(totals.gain)}</td>
              <td className="px-3 py-3 text-[var(--text-secondary)]">转入年度汇总</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}

function FormDividendPart({ report, scheme }: { report: TaxReport; scheme: TaxScheme }) {
  const dividendIncome = toNumber(report.dividends.dividend_income_cny);
  const dividendTax = toNumber(scheme.dividend_tax_cny);
  const foreignTaxPaid = toNumber(scheme.foreign_tax_paid_cny);
  const dividendCreditReference = Math.min(dividendTax, foreignTaxPaid);
  const dividendTaxDueReference = Math.max(0, dividendTax - foreignTaxPaid);
  const countryRows = Object.entries(report.dividends.dividend_income_by_country ?? {}).filter(([, value]) => toNumber(value) > 0);

  return (
    <div className="overflow-hidden rounded-md border border-white/[0.08] bg-white/[0.015]">
      <div className="border-b border-white/[0.06] bg-white/[0.025] p-4">
        <h3 className="font-heading text-base font-semibold text-[var(--text-primary)]">Part III 股息收入</h3>
        <p className="mt-1 text-xs leading-5 text-[var(--text-secondary)]">
          汇总年度境外股票股息、现金分红及对应预扣税。股息按 20% 测算个人所得税，境外已缴税在可用额度内作为抵免参考。
        </p>
      </div>

      <div className="grid gap-3 border-b border-white/[0.06] p-4 md:grid-cols-5">
        <MiniStat label="股息收入" value={money(dividendIncome)} />
        <MiniStat label="股息税额 20%" value={money(dividendTax)} />
        <MiniStat label="境外已缴税" value={money(foreignTaxPaid)} />
        <MiniStat label="股息抵免参考" value={`-${money(dividendCreditReference)}`} />
        <MiniStat label="股息应补参考" value={money(dividendTaxDueReference)} />
      </div>

      <div className="overflow-auto">
        <table className="w-full min-w-[960px] text-left font-mono text-xs">
          <thead className="text-[var(--text-secondary)]">
            <tr className="border-b border-white/[0.06]">
              <th className="w-[34px] px-3 py-3 font-medium">#</th>
              <th className="px-3 py-3 font-medium">(a) 来源国家/地区</th>
              <th className="px-3 py-3 text-right font-medium">(b) 股息收入 CNY</th>
              <th className="px-3 py-3 text-right font-medium">(c) 测算税额 20%</th>
              <th className="px-3 py-3 font-medium">(d) 说明</th>
            </tr>
          </thead>
          <tbody>
            {countryRows.map(([country, amount], index) => {
              const income = toNumber(amount);
              return (
                <tr key={country} className="border-b border-white/[0.04]">
                  <td className="px-3 py-3 text-[var(--text-primary)]">{index + 1}</td>
                  <td className="px-3 py-3 text-[var(--text-primary)]">{country}</td>
                  <td className="px-3 py-3 text-right text-[var(--text-secondary)]">{money(income)}</td>
                  <td className="px-3 py-3 text-right text-[var(--text-secondary)]">{money(income * 0.2)}</td>
                  <td className="px-3 py-3 text-[var(--text-secondary)]">按年度 12 月 31 日汇率中间价折算</td>
                </tr>
              );
            })}
            {!countryRows.length && (
              <tr>
                <td className="px-3 py-5 text-[var(--text-secondary)]" colSpan={5}>
                  本年度暂无可识别股息收入。
                </td>
              </tr>
            )}
            <tr className="bg-white/[0.025] text-[var(--text-primary)]">
              <td className="px-3 py-3" colSpan={2}>
                Part III 小计
              </td>
              <td className="px-3 py-3 text-right">{money(dividendIncome)}</td>
              <td className="px-3 py-3 text-right">{money(dividendTax)}</td>
              <td className="px-3 py-3 text-[var(--text-secondary)]">
                境外已缴税 {money(foreignTaxPaid)}，整体抵免使用 {money(scheme.foreign_tax_credit_used_cny)}
                {Boolean(scheme.dividend_loss_offset_cny) && `；税额已按抵扣亏损 ${money(scheme.dividend_loss_offset_cny)} 后计算`}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}

function GainSummary({
  rows,
  lang,
  title,
  tone,
}: {
  rows: PositiveGainSummaryRow[];
  lang: Lang;
  title: string;
  tone: "green" | "red";
}) {
  const t = copy[lang];
  if (!rows.length) return null;
  const totalGainCny = rows.reduce((sum, row) => sum + row.totalGainCny, 0);
  const toneClass = tone === "green" ? "text-[var(--green)]" : "text-[var(--red)]";

  return (
    <section className="glass-card overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.06] p-4">
        <h2 className="font-heading text-sm font-semibold text-[var(--text-primary)]">{title}</h2>
        <div className="font-mono text-xs text-[var(--text-secondary)]">
          {t.summaryTotal}: <span className={toneClass}>{money(totalGainCny)}</span>
        </div>
      </div>
      <div className="overflow-auto">
        <table className="w-full min-w-[980px] text-left font-mono text-xs">
          <thead className="text-[var(--text-secondary)]">
            <tr className="border-b border-white/[0.06]">
              <th className="px-4 py-3 font-medium">{t.symbol}</th>
              <th className="px-4 py-3 text-right font-medium">{t.tradeCount}</th>
              <th className="px-4 py-3 text-right font-medium">{t.totalShares}</th>
              <th className="px-4 py-3 text-right font-medium">{t.totalGain}</th>
              <th className="px-4 py-3 font-medium">{t.tradeDate}</th>
              <th className="px-4 py-3 text-right font-medium">{t.sellQty}</th>
              <th className="px-4 py-3 text-right font-medium">{t.tradeGain}</th>
            </tr>
          </thead>
          <tbody>
            {rows.flatMap((row) =>
              row.events.map((event, eventIndex) => (
                <tr key={`${row.symbol}-${event.key}`} className="border-b border-white/[0.04]">
                  {eventIndex === 0 && (
                    <>
                      <td rowSpan={row.events.length} className="px-4 py-3 align-top font-semibold text-[var(--text-primary)]">
                        {row.symbol}
                      </td>
                      <td rowSpan={row.events.length} className="px-4 py-3 align-top text-right text-[var(--text-primary)]">
                        {row.events.length}
                      </td>
                      <td rowSpan={row.events.length} className="px-4 py-3 align-top text-right text-[var(--text-secondary)]">
                        {compactNumber(row.totalQuantity)}
                      </td>
                      <td rowSpan={row.events.length} className={`px-4 py-3 align-top text-right ${toneClass}`}>
                        {money(row.totalGainCny)}
                      </td>
                    </>
                  )}
                  <td className="px-4 py-3 text-[var(--text-secondary)]">{event.date}</td>
                  <td className="px-4 py-3 text-right text-[var(--text-secondary)]">{compactNumber(event.quantity)}</td>
                  <td className={`px-4 py-3 text-right ${toneClass}`}>{money(event.gainCny)}</td>
                </tr>
              )),
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function ReportSplit({ label, value, accent }: { label: string; value: string; accent?: "cyan" | "green" | "amber" }) {
  const colorClass =
    accent === "cyan" ? "text-[var(--cyan)]" : accent === "green" ? "text-[var(--green)]" : accent === "amber" ? "text-[var(--amber)]" : "text-[var(--text-primary)]";
  return (
    <div className="flex items-center justify-between gap-4 border-b border-white/[0.04] pb-2 font-mono text-xs">
      <span className="text-[var(--text-secondary)]">{label}</span>
      <span className={`text-right ${colorClass}`}>{value}</span>
    </div>
  );
}

function sortByNet<T>(rows: T[], order: PnlSort, netValue: (row: T) => number | null): T[] {
  if (order === "default") return rows;
  return [...rows].sort((a, b) => {
    const left = netValue(a);
    const right = netValue(b);
    if (left === null) return right === null ? 0 : 1;
    if (right === null) return -1;
    return order === "gains" ? right - left : left - right;
  });
}

type PnlEntry = { row: SymbolPnlRow } | { dividend: DividendBySymbol };

// 没有平仓的标的不计入。任一股息缺汇率时返回 null，不给出偏低的合计。
function entriesNet(entries: PnlEntry[]): number | null {
  const netValues = entries.flatMap((entry) => {
    if ("dividend" in entry) {
      return [entry.dividend.net_cny == null ? null : toNumber(entry.dividend.net_cny)];
    }
    return entry.row.trades.length ? [entry.row.netGainCny] : [];
  });
  return netValues.length && netValues.every((value) => value !== null)
    ? netValues.reduce((sum, value) => sum + value, 0)
    : null;
}

function groupByUnderlying(entries: PnlEntry[], order: PnlSort) {
  const groups = new Map<string, PnlEntry[]>();
  for (const entry of entries) {
    const symbol = ("row" in entry ? entry.row.symbol : entry.dividend.symbol).toUpperCase();
    const underlying = US_OPTION_SYMBOL.exec(symbol)?.[1] ?? symbol.replace(/\.US$/, "");
    const group = groups.get(underlying) ?? [];
    group.push(entry);
    groups.set(underlying, group);
  }
  return sortByNet([...groups].map(([key, entries]) => ({ key, entries, net: entriesNet(entries) })), order, (group) => group.net);
}

function SymbolPnlChart({ rows, dividends, lang }: { rows: SymbolPnlRow[]; dividends: DividendBySymbol[]; lang: Lang }) {
  const t = copy[lang];
  const [expandedSymbol, setExpandedSymbol] = useState<string | null>(null);
  const [sort, setSort] = useState<PnlSort>("gains");
  const [grouping, setGrouping] = useState<PnlGrouping>("category");
  if (!rows.length && !dividends.length) return null;
  const sortedRows = sortByNet(rows, sort, (row) => row.trades.length ? row.netGainCny : null);
  const sortedDividends = sortByNet(dividends, sort, (row) => row.net_cny == null ? null : toNumber(row.net_cny));
  const stocks = sortedRows.filter((row) => !US_OPTION_SYMBOL.test(row.symbol)).map((row) => ({ row }));
  const options = sortedRows.filter((row) => US_OPTION_SYMBOL.test(row.symbol)).map((row) => ({ row }));
  const dividendEntries = sortedDividends.map((dividend) => ({ dividend }));
  const groups = grouping === "underlying"
    ? groupByUnderlying([...stocks, ...options, ...dividendEntries], sort === "default" ? "gains" : sort)
      .map((group) => ({ ...group, label: group.key || t.unknownSymbol }))
    : [
      { key: "stocks", label: t.stocks, entries: stocks, net: entriesNet(stocks) },
      { key: "options", label: t.options, entries: options, net: entriesNet(options) },
      { key: "dividends", label: t.dividends, entries: dividendEntries, net: entriesNet(dividendEntries) },
    ];
  const positiveTotal = rows.reduce((sum, row) => sum + row.positiveGainCny, 0);
  const negativeTotal = rows.reduce((sum, row) => sum + row.negativeGainCny, 0);
  const netTotal = positiveTotal + negativeTotal;
  const maxAbs = Math.max(
    1,
    ...rows.map((row) => Math.max(Math.abs(row.positiveGainCny), Math.abs(row.negativeGainCny), Math.abs(row.assignmentPremiumCny ?? 0))),
    ...dividends.map((row) => Math.max(toNumber(row.gross_cny), toNumber(row.withheld_cny))),
  );

  function renderEntry(item: PnlEntry) {
    if ("dividend" in item) {
      return <DividendPnlRow key={`dividend-${item.dividend.symbol}`} row={item.dividend} maxAbs={maxAbs} lang={lang} />;
    }
    const { row } = item;
    const expanded = expandedSymbol === row.symbol;
    const panelId = `symbol-trades-${row.symbol}`;
    const hasTrades = row.trades.length > 0;
    const premium = row.assignmentPremiumCny;
    const optionCode = US_OPTION_SYMBOL.exec(row.symbol)?.[2]?.toUpperCase();
    const optionType = optionCode === "C" ? "Call" : optionCode === "P" ? "Put" : null;
    const directionLabel = [...row.openingSides].sort().join(" / ");
    return (
      <div key={row.symbol} className="grid gap-3 p-4 lg:grid-cols-[185px_minmax(0,1fr)_220px] lg:items-center">
        <div className="min-w-0">
          <div className="break-all font-mono text-sm font-semibold text-[var(--text-primary)]">{row.symbol}</div>
          {optionType && (
            <p className="mt-1 font-mono text-xs text-[var(--text-primary)]">
              {optionType} · {directionLabel || t.unknownDirection}
            </p>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {(!row.assignments.length || !row.isClosed) && <span
              className={`rounded-sm border px-2 py-0.5 font-mono text-[10px] ${
                row.isClosed
                  ? "border-[var(--cyan)]/35 bg-[var(--cyan)]/10 text-[var(--cyan)]"
                  : "border-[var(--amber)]/35 bg-[var(--amber)]/10 text-[var(--amber)]"
              }`}
            >
              {row.shortOption?.status === "settlement_pending" ? t.pendingSettlement : row.isClosed ? t.closedPosition : t.openPosition}
            </span>}
            {row.assignments.length > 0 && (
              <span className="rounded-sm border border-[var(--cyan)]/35 bg-[var(--cyan)]/10 px-2 py-0.5 font-mono text-[10px] text-[var(--cyan)]">
                {t.assigned}
              </span>
            )}
            {!row.isClosed && (
              <span className="font-mono text-[10px] text-[var(--text-secondary)]">
                {optionType
                  ? `${t.remainingContracts}: ${row.remainingQuantity < 0 ? "Sell" : "Buy"} ${compactNumber(Math.abs(row.remainingQuantity) / 100)}${lang === "zh" ? " 张" : ""}`
                  : `${t.remainingShares}: ${compactNumber(row.remainingQuantity)}`}
              </span>
            )}
            {hasTrades && (
              <button
                type="button"
                aria-expanded={expanded}
                aria-controls={panelId}
                onClick={() => setExpandedSymbol(expanded ? null : row.symbol)}
                className="no-print rounded-sm border border-white/[0.08] bg-white/[0.03] px-2 py-0.5 font-mono text-[10px] text-[var(--cyan)] transition-colors hover:border-[var(--cyan)]/40"
              >
                {expanded ? t.hideTrades : t.viewTrades}
              </button>
            )}
          </div>
        </div>
        <div className="min-w-0 space-y-2">
          {hasTrades && (
            <PnlBar
              positive={row.positiveGainCny}
              negative={row.negativeGainCny}
              maxAbs={maxAbs}
              positiveLabel={t.positiveGain}
              negativeLabel={t.negativeGain}
            />
          )}
          {row.assignments.length > 0 ? (
            <div className="space-y-1">
              {premium != null && (
                <PnlBar
                  positive={Math.max(premium, 0)}
                  negative={Math.min(premium, 0)}
                  maxAbs={maxAbs}
                  positiveLabel={t.assignmentPremium}
                  negativeLabel={t.assignmentPremium}
                />
              )}
              <p className="font-mono text-xs text-[var(--text-secondary)] lg:text-center">
                {t.assignmentPremium} · {premium == null ? t.missingPremiumFx : money(premium)} · {t.assignmentTaxReview}
              </p>
            </div>
          ) : !hasTrades && (
            <p className="font-mono text-xs text-[var(--text-secondary)] lg:text-center">{t.noRealizedGain}</p>
          )}
        </div>
        <div className="grid grid-cols-2 gap-2 font-mono text-xs lg:text-right">
          {hasTrades && (
            <>
              <div>
                <p className="text-[var(--text-secondary)]">{t.netGain}</p>
                <p className={row.netGainCny >= 0 ? "text-[var(--green)]" : "text-[var(--red)]"}>{money(row.netGainCny)}</p>
              </div>
              <div>
                <p className="text-[var(--text-secondary)]">{optionType ? t.closedContracts : t.totalShares}</p>
                <p className="text-[var(--text-primary)]">{compactNumber(optionType ? row.soldQuantity / 100 : row.soldQuantity)}</p>
              </div>
            </>
          )}
          {row.shortOption && (
            <div className="col-span-2">
              <p className="text-[var(--text-secondary)]">{t.openPremium}</p>
              <p className="text-[var(--text-primary)]">
                {compactNumber(row.shortOption.net_premium)} {row.shortOption.currency}
              </p>
            </div>
          )}
          {row.assignments.map((assignment, index) => {
            const netPremium = toNumber(assignment.net_premium);
            const color = netPremium > 0 ? "text-[var(--green)]"
              : netPremium < 0 ? "text-[var(--red)]" : "text-[var(--text-primary)]";
            return (
              <div key={`${assignment.assigned_at}-${index}`} className="col-span-2">
                <p className="text-[var(--text-secondary)]">{t.assignmentPremium}</p>
                <p className={color}>
                  {assignment.net_premium_cny == null ? t.missingPremiumFx : money(assignment.net_premium_cny)}
                </p>
                <p className="text-[var(--text-secondary)]">
                  {compactNumber(netPremium)} {assignment.currency}
                </p>
              </div>
            );
          })}
        </div>
        {row.assignments.length > 0 && (
          <ul className="space-y-1 font-mono text-xs text-[var(--text-secondary)] lg:col-span-3">
            {row.assignments.map((assignment, index) => (
              <li key={`${assignment.assigned_at}-${index}`}>
                {dateOnly(assignment.assigned_at)} · Buy {assignment.stock_symbol}
                {" · "}{compactNumber(assignment.stock_quantity)} {lang === "zh" ? "股" : "shares"}
                {" @ "}{compactNumber(assignment.stock_price)} {assignment.currency}
              </li>
            ))}
          </ul>
        )}
        <div
          id={panelId}
          hidden={!expanded}
          className="no-print min-w-0 divide-y divide-white/[0.06] rounded-md border border-white/[0.06] lg:col-span-3"
        >
          {expanded && row.trades.map((sale) => <SaleTrace key={saleKey(sale)} sale={sale} lang={lang} />)}
        </div>
      </div>
    );
  }

  return (
    <section className="glass-card overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.06] p-4">
        <h2 className="font-heading text-sm font-semibold text-[var(--text-primary)]">{t.symbolPnlChart}</h2>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-xs text-[var(--text-secondary)]">
          <label className="no-print inline-flex items-center gap-2">
            {t.groupBy}
            <select
              value={grouping}
              onChange={(event) => setGrouping(event.target.value as PnlGrouping)}
              className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[var(--text-primary)]"
            >
              <option value="category">{t.byCategory}</option>
              <option value="underlying">{t.byUnderlying}</option>
            </select>
          </label>
          <label className="no-print inline-flex items-center gap-2">
            {t.sortBy}
            <select
              value={grouping === "underlying" && sort === "default" ? "gains" : sort}
              onChange={(event) => setSort(event.target.value as PnlSort)}
              className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[var(--text-primary)]"
            >
              {grouping === "category" && <option value="default">{t.defaultSort}</option>}
              <option value="gains">{t.gainsFirst}</option>
              <option value="losses">{t.lossesFirst}</option>
            </select>
          </label>
          <span>
            {t.positiveGain}: <span className="text-[var(--green)]">{money(positiveTotal)}</span>
          </span>
          <span>
            {t.negativeGain}: <span className="text-[var(--red)]">{money(negativeTotal)}</span>
          </span>
          <span>
            {t.netGain}: <span className={netTotal >= 0 ? "text-[var(--green)]" : "text-[var(--red)]"}>{money(netTotal)}</span>
          </span>
        </div>
      </div>
      <div className="space-y-4 p-3 sm:space-y-5 sm:p-4">
        {groups.filter((group) => group.entries.length).map((group) => {
          const headingId = `pnl-group-${group.key || "unknown"}`;
          return (
            <section
              key={group.key}
              aria-labelledby={headingId}
              className="overflow-hidden rounded-lg border border-[color-mix(in_srgb,var(--text-secondary)_38%,transparent)]"
            >
              <PnlGroupHeading
                id={headingId}
                label={group.label}
                totalLabel={grouping === "underlying" ? t.groupNet : t.categoryNet}
                net={group.net}
              />
              <div className="divide-y divide-white/[0.05]">{group.entries.map(renderEntry)}</div>
            </section>
          );
        })}
      </div>
    </section>
  );
}

function PnlGroupHeading({ id, label, totalLabel, net }: { id: string; label: string; totalLabel: string; net: number | null }) {
  return (
    <h3
      id={id}
      className="flex flex-wrap items-center justify-between gap-2 border-b border-[color-mix(in_srgb,var(--text-secondary)_28%,transparent)] bg-[color-mix(in_srgb,var(--text-secondary)_16%,transparent)] px-4 py-3 font-heading text-sm font-semibold text-[var(--text-primary)]"
    >
      <span>{label}</span>
      <span className="font-mono text-xs font-normal text-[var(--text-secondary)]">
        {totalLabel}{" "}
        <span className={`text-sm font-semibold ${net == null ? "" : net < 0 ? "text-[var(--red)]" : "text-[var(--green)]"}`}>
          {net == null ? "—" : money(net)}
        </span>
      </span>
    </h3>
  );
}

function DividendPnlRow({ row, maxAbs, lang }: { row: DividendBySymbol; maxAbs: number; lang: Lang }) {
  const t = copy[lang];
  return (
    <div className="grid gap-3 p-4 lg:grid-cols-[185px_minmax(0,1fr)_220px] lg:items-center">
      <p className="break-all font-mono text-sm font-semibold text-[var(--text-primary)]">
        {row.symbol || t.unknownSymbol} · {t.dividends}
      </p>
      {row.net_cny == null ? (
        <p className="font-mono text-xs text-[var(--text-secondary)] lg:text-center">{t.missingDividendFx}</p>
      ) : (
        <PnlBar
          positive={toNumber(row.gross_cny)}
          negative={-toNumber(row.withheld_cny)}
          maxAbs={maxAbs}
          positiveLabel={t.grossDividend}
          negativeLabel={t.dividendWithheld}
        />
      )}
      <div className="font-mono text-xs lg:text-right">
        <p className="text-[var(--text-secondary)]">{t.netDividend}</p>
        <p className="text-[var(--text-primary)]">{row.net_cny == null ? "—" : money(row.net_cny)}</p>
      </div>
    </div>
  );
}

function PnlBar({ positive, negative, maxAbs, positiveLabel, negativeLabel }: {
  positive: number;
  negative: number;
  maxAbs: number;
  positiveLabel: string;
  negativeLabel: string;
}) {
  return (
    <div className="relative h-8 rounded-md border border-white/[0.06] bg-white/[0.025]">
      <div className="absolute left-1/2 top-1 h-6 w-px bg-white/[0.18]" />
      {negative < 0 && (
        <PnlSegment
          className="absolute right-1/2 top-2 h-4 rounded-l-sm bg-[var(--red)]/70"
          width={(Math.abs(negative) / maxAbs) * 50}
          text={`${negativeLabel} ${money(negative)}`}
        />
      )}
      {positive > 0 && (
        <PnlSegment
          className="absolute left-1/2 top-2 h-4 rounded-r-sm bg-[var(--green)]/70"
          width={(positive / maxAbs) * 50}
          text={`${positiveLabel} ${money(positive)}`}
        />
      )}
    </div>
  );
}

function PnlSegment({ className, width, text }: { className: string; width: number; text: string }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>
        <span role="img" aria-label={text} tabIndex={0} className={className} style={{ width: `${width}%` }} />
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content sideOffset={6} className="no-print z-50 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-xs text-[var(--text-primary)] shadow-lg">
          {text}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

function SaleTrace({ sale, lang }: { sale: TaxCostTraceSale; lang: Lang }) {
  const t = copy[lang];
  const short = sale.realization === "buy_to_close";
  const close = lang === "zh" ? "买回平仓" : "Buy to close";
  const open = lang === "zh" ? "卖出开仓" : "Sell to open";
  return (
    <div className="print-sale-block space-y-3 p-4">
      <div className="grid grid-cols-2 gap-3 font-mono text-xs md:grid-cols-4 lg:grid-cols-8">
        <MiniStat label={short ? close : t.sale} value={`${sale.index} · ${sale.symbol}`} />
        <MiniStat label={short ? (lang === "zh" ? "平仓日期" : "Close date") : t.sellTime} value={dateOnly(sale.sell_time)} />
        <MiniStat label={short ? (lang === "zh" ? "平仓订单" : "Close order") : t.sellOrder} value={sale.sell_order_id} />
        <MiniStat label={short ? (lang === "zh" ? "平仓成交" : "Close trade") : t.sellTrade} value={sale.sell_trade_id} />
        <MiniStat label={short ? (lang === "zh" ? "平仓单价" : "Close price") : t.sellPrice} value={`${compactNumber(sale.sell_price)} ${sale.currency}`} />
        <MiniStat label={short ? (lang === "zh" ? "平仓数量" : "Close quantity") : t.sellQty} value={compactNumber(sale.sell_quantity)} />
        <MiniStat label={t.matchedQty} value={compactNumber(sale.matched_quantity)} />
        <MiniStat label={t.gain} value={money(sale.gain_cny)} />
      </div>
      <div className="grid grid-cols-2 gap-3 font-mono text-xs md:grid-cols-4">
        <MiniStat label={t.unmatchedQty} value={compactNumber(sale.unmatched_quantity)} />
        <MiniStat label={t.proceeds} value={money(sale.proceeds_cny)} />
        <MiniStat label={t.cost} value={money(sale.cost_cny)} />
      </div>
      <div className="overflow-auto">
        <table className="w-full min-w-[1180px] text-left font-mono text-xs">
          <thead className="text-[var(--text-secondary)]">
            <tr className="border-t border-white/[0.06]">
              <th className="w-12 px-3 py-2 font-medium">#</th>
              <th className="px-3 py-2 font-medium">{short ? open : t.buyTime}</th>
              <th className="px-3 py-2 font-medium">{short ? (lang === "zh" ? "开仓订单" : "Open order") : t.buyOrder}</th>
              <th className="px-3 py-2 font-medium">{short ? (lang === "zh" ? "开仓成交" : "Open trade") : t.buyTrade}</th>
              <th className="px-3 py-2 font-medium">{short ? (lang === "zh" ? "开仓单价" : "Open price") : t.buyPrice}</th>
              <th className="px-3 py-2 text-right font-medium">{t.beforeRemaining}</th>
              <th className="px-3 py-2 text-right font-medium">{t.tradeShares}</th>
              <th className="px-3 py-2 text-right font-medium">{t.afterRemaining}</th>
              <th className="px-3 py-2 text-right font-medium">{t.allocatedProceeds}</th>
              <th className="px-3 py-2 text-right font-medium">{t.matchedCost}</th>
              <th className="px-3 py-2 text-right font-medium">{t.gain}</th>
              <th className="px-3 py-2 text-right font-medium">{t.taxAmount}</th>
            </tr>
          </thead>
          <tbody>
            {sale.matches.map((match, index) => (
              <MatchRow key={`${match.buy_trade_id}-${index}`} index={index + 1} sale={sale} match={match} lang={lang} />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function MatchRow({ index, sale, match, lang }: { index: number; sale: TaxCostTraceSale; match: TaxCostTraceMatch; lang: Lang }) {
  const t = copy[lang];
  const matchedQty = toNumber(match.matched_quantity);
  const buyQty = toNumber(match.buy_quantity ?? match.matched_quantity);
  const buyRemaining = match.buy_remaining_quantity ?? Math.max(0, buyQty - matchedQty);
  const buyRemainingQty = toNumber(buyRemaining);
  const buyBeforeRemaining = buyRemainingQty + matchedQty;
  const saleMatchedQty = toNumber(sale.matched_quantity);
  const allocatedProceeds = toNumber(match.matched_proceeds_cny
    ?? (saleMatchedQty ? (toNumber(sale.proceeds_cny) * matchedQty) / saleMatchedQty : 0));
  const matchedCost = toNumber(match.matched_cost_cny);
  const gain = allocatedProceeds - matchedCost;
  const taxAmount = Math.max(0, gain) * 0.2;
  const buyBeforeRatio = `${compactNumber(buyBeforeRemaining)}/${compactNumber(match.buy_quantity ?? match.matched_quantity)}`;

  return (
    <tr className="border-t border-white/[0.04]">
      <td className="w-12 px-3 py-3 text-[var(--text-primary)]">{index}</td>
      <td className="px-3 py-3 text-[var(--text-secondary)]">{dateOnly(match.buy_time)}</td>
      <td className="px-3 py-3 text-[var(--text-primary)]">{match.buy_order_id}</td>
      <td className="px-3 py-3 text-[var(--text-secondary)]">{match.buy_trade_id}</td>
      <td className="px-3 py-3 text-[var(--text-secondary)]">
        {compactNumber(match.buy_price)} {match.buy_currency}
      </td>
      <td className="px-3 py-3 text-right text-[var(--text-primary)]">{buyBeforeRatio}</td>
      <td className="px-3 py-3 text-right text-[var(--text-secondary)]">{compactNumber(match.matched_quantity)}</td>
      <td className="px-3 py-3 text-right text-[var(--text-primary)]">{compactNumber(buyRemaining)}</td>
      <td className="px-3 py-3 text-right text-[var(--text-secondary)]">{money(allocatedProceeds)}</td>
      <td className="px-3 py-3 text-right text-[var(--text-secondary)]">
        <div>{money(matchedCost)}</div>
        <div className="mt-1 text-[var(--text-secondary)]">{t.unitCost}: {money(match.unit_cost_cny)}</div>
        <div className="mt-1 text-[var(--text-secondary)]">
          {sale.realization === "buy_to_close" ? (lang === "zh" ? "开仓费用" : "Opening fee") : t.buyFee}: {money(match.buy_fee_cny)}
        </div>
      </td>
      <td className={`px-3 py-3 text-right ${gain >= 0 ? "text-[var(--green)]" : "text-[var(--red)]"}`}>
        {money(gain)}
      </td>
      <td className="px-3 py-3 text-right text-[var(--text-primary)]">{money(taxAmount)}</td>
    </tr>
  );
}

function MiniStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border border-white/[0.06] bg-white/[0.03] p-3">
      <p className="font-heading text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">{label}</p>
      <p className="mt-2 truncate font-mono text-sm text-[var(--text-primary)]">{value}</p>
    </div>
  );
}
