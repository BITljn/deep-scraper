import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { clearYearEndFxRate, setYearEndFxRate } from "@/api/tax";
import type { TaxReport } from "@/api/types";
import { editableFxCurrencies } from "@/lib/editableFxCurrencies";

const copy = {
  zh: { placeholder: "手动中间价", save: "保存", reset: "取消手动", failed: "保存失败" },
  en: { placeholder: "Manual rate", save: "Save", reset: "Clear manual", failed: "Save failed" },
};

export function YearEndRateEditor({ report, lang }: { report: TaxReport; lang: "zh" | "en" }) {
  return (
    <>
      {editableFxCurrencies(report).map((currency) => (
        <RateRow
          key={currency}
          year={report.year}
          currency={currency}
          manual={Boolean(report.manual_fx_rates?.includes(currency))}
          lang={lang}
        />
      ))}
    </>
  );
}

function RateRow({ year, currency, manual, lang }: { year: number; currency: string; manual: boolean; lang: "zh" | "en" }) {
  const queryClient = useQueryClient();
  const [value, setValue] = useState("");
  const text = copy[lang];
  const mutation = useMutation({
    mutationFn: (rate: string | null) =>
      rate === null ? clearYearEndFxRate({ year, currency }) : setYearEndFxRate({ year, currency, cny_rate: rate }),
    onSuccess: () => {
      setValue("");
      // 汇率影响所有年份的金额，所以整批刷新。
      for (const key of ["tax-report", "tax-unrealized", "tax-raw"]) {
        void queryClient.invalidateQueries({ queryKey: [key] });
      }
    },
  });
  const valid = Number(value) > 0 && Number(value) < 100;

  return (
    <form
      className="flex flex-wrap items-center justify-end gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid) mutation.mutate(value.trim());
      }}
    >
      <span className="mr-auto text-[var(--text-secondary)]">{year}-12-31 {currency}</span>
      <input
        type="number"
        step="0.0001"
        min="0"
        inputMode="decimal"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder={text.placeholder}
        aria-label={`${text.placeholder} ${currency}`}
        className="w-28 rounded-md border border-white/10 bg-transparent px-2 py-1 text-right text-[var(--text-primary)]"
      />
      <button
        type="submit"
        disabled={!valid || mutation.isPending}
        className="rounded-md border border-white/10 px-2 py-1 text-[var(--text-primary)] disabled:opacity-40"
      >
        {text.save}
      </button>
      {manual ? (
        <button
          type="button"
          disabled={mutation.isPending}
          onClick={() => mutation.mutate(null)}
          className="rounded-md border border-[var(--amber)]/40 px-2 py-1 text-[var(--amber)] disabled:opacity-40"
        >
          {text.reset}
        </button>
      ) : null}
      {mutation.isError ? <span className="w-full text-right text-[var(--red)]">{text.failed}</span> : null}
    </form>
  );
}
