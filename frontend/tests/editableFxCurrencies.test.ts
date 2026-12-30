import assert from "node:assert/strict";
import test from "node:test";
import { editableFxCurrencies } from "../src/lib/editableFxCurrencies.ts";

const report = (rates: Record<string, string>, estimated: string[] = [], manual: string[] = []) =>
  ({ tax_fx_rates: rates, estimated_fx_rates: estimated, manual_fx_rates: manual }) as never;

test("official year-end rate is not editable", () => {
  assert.deepEqual(editableFxCurrencies(report({ USD: "7.03" })), []);
});

test("estimated and manual rates are editable", () => {
  assert.deepEqual(editableFxCurrencies(report({ HKD: "0.9", USD: "7" }, ["HKD"], ["USD"])), ["HKD", "USD"]);
});

test("USD is offered when no rate exists", () => {
  assert.deepEqual(editableFxCurrencies(report({})), ["USD"]);
});
