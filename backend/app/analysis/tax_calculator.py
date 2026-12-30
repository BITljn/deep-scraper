from __future__ import annotations

from collections import defaultdict, deque
from dataclasses import dataclass
from datetime import date, datetime, timezone
from decimal import Decimal, ROUND_HALF_UP
import re

from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.analysis.fx_rates import MANUAL_SOURCE
from app.models import TaxCashFlow, TaxExecution, TaxFxRate, TaxOrder, TaxOrderFee

TAX_RATE = Decimal("0.20")
ZERO = Decimal("0")
MONEY = Decimal("0.01")
US_OPTION = re.compile(r"(?P<underlying>[A-Z.]+)(?P<expiry>\d{6})(?P<kind>[CP])(?P<strike>\d+)\.US$")
EXERCISE_BUY_STOCK = "Exercise Stock Option (Buy Stock)"


COST_METHODS = ("fifo", "lifo", "weighted_average", "highest_cost")


@dataclass
class SaleGain:
    symbol: str
    sell_time: datetime
    sell_order_id: str
    sell_trade_id: str
    sell_price: Decimal
    currency: str
    gain_cny: Decimal
    proceeds_cny: Decimal
    cost_cny: Decimal
    fee_cny: Decimal
    quantity: Decimal
    matched_quantity: Decimal
    unmatched_quantity: Decimal
    matches: list[dict]
    realization: str = "sell"


@dataclass
class Lot:
    quantity: Decimal
    original_quantity: Decimal
    total_cost_cny: Decimal
    buy_time: datetime
    buy_order_id: str
    buy_trade_id: str
    buy_price: Decimal
    buy_currency: str
    buy_fee_cny: Decimal
    net_premium: Decimal = ZERO

    @property
    def unit_cost(self) -> Decimal:
        if self.quantity == 0:
            return ZERO
        return self.total_cost_cny / self.quantity


def _q(v: Decimal) -> Decimal:
    return v.quantize(MONEY, rounding=ROUND_HALF_UP)


def _dec(v: Decimal | str | int | float | None) -> Decimal:
    if v is None:
        return ZERO
    return Decimal(str(v))


def _enum_value(v: object) -> str:
    raw = getattr(v, "value", v)
    raw = getattr(raw, "name", raw)
    return str(raw or "")


def _country_from_symbol(symbol: str | None) -> str:
    if not symbol:
        return "UNKNOWN"
    upper = symbol.upper()
    if upper.endswith(".US"):
        return "US"
    if upper.endswith(".HK"):
        return "HK"
    return "UNKNOWN"


def _as_utc_date(dt: datetime) -> date:
    if dt.tzinfo is None:
        return dt.date()
    return dt.astimezone(timezone.utc).date()


def instrument_multiplier(symbol: str | None) -> Decimal:
    if not symbol:
        return Decimal("1")
    upper = symbol.upper()
    if US_OPTION.fullmatch(upper):
        return Decimal("100")
    return Decimal("1")


def effective_execution_quantity(execution: TaxExecution) -> Decimal:
    return execution.quantity * instrument_multiplier(execution.symbol)


class FxBook:
    def __init__(self, rows: list[TaxFxRate], max_stale_days: int = 7, as_of: date | None = None) -> None:
        by_currency: dict[str, list[tuple[date, Decimal]]] = defaultdict(list)
        for row in rows:
            by_currency[row.currency.upper()].append((row.rate_date, row.cny_rate))
        for values in by_currency.values():
            values.sort(key=lambda item: item[0])
        self._rates = by_currency
        self.missing: set[str] = set()
        self.estimated: set[str] = set()
        self.used_dates: dict[str, date] = {}
        self._max_stale_days = max_stale_days
        self._as_of = as_of or date.today()

    def rate(self, currency: str | None, on_date: date) -> Decimal:
        cur = (currency or "CNY").upper()
        if cur in {"", "CNY", "CNH"}:
            return Decimal("1")
        key = f"{cur}@{on_date.isoformat()}"
        values = self._rates.get(cur)
        if not values:
            self.missing.add(key)
            return ZERO
        if on_date > self._as_of and on_date.month == 12 and on_date.day == 31:
            exact = next((rate for rate_date, rate in values if rate_date == on_date), None)
            if exact is not None:
                self.used_dates[key] = on_date
                return exact
            previous_year_end = date(on_date.year - 1, 12, 31)
            previous = next((rate for rate_date, rate in values if rate_date == previous_year_end), None)
            if previous is None:
                self.missing.add(key)
                return ZERO
            self.estimated.add(key)
            self.used_dates[key] = previous_year_end
            return previous
        best = None
        best_date = None
        for rate_date, rate in values:
            if rate_date > on_date:
                break
            best = rate
            best_date = rate_date
        if best is None:
            self.missing.add(key)
            return ZERO
        if best_date is None or (on_date - best_date).days > self._max_stale_days:
            if on_date <= self._as_of:
                self.missing.add(key)
                return ZERO
            self.estimated.add(key)
        self.used_dates[key] = best_date
        return best


async def _load_trades(db: AsyncSession) -> tuple[list[TaxExecution], dict[str, TaxOrder], dict[str, Decimal]]:
    all_start = datetime(2010, 1, 1, tzinfo=timezone.utc)
    executions = (
        await db.execute(select(TaxExecution).where(TaxExecution.trade_done_at >= all_start).order_by(
            TaxExecution.trade_done_at, TaxExecution.id,
        ))
    ).scalars().all()
    order_ids = {item.order_id for item in executions}
    orders = {}
    fees_by_order: dict[str, Decimal] = defaultdict(Decimal)
    if order_ids:
        order_rows = (await db.execute(select(TaxOrder).where(TaxOrder.order_id.in_(order_ids)))).scalars().all()
        orders = {row.order_id: row for row in order_rows}
        fee_rows = (await db.execute(select(TaxOrderFee).where(TaxOrderFee.order_id.in_(order_ids)))).scalars().all()
        for fee in fee_rows:
            fees_by_order[fee.order_id] += abs(_dec(fee.amount))
    return executions, orders, fees_by_order


async def load_open_lots(db: AsyncSession, year: int) -> tuple[dict[str, dict[str, list[Lot]]], FxBook]:
    """返回各成本方法下的未卖出批次，按该方法的卖出顺序排列。"""
    executions, orders, fees_by_order = await _load_trades(db)
    fx = FxBook(list((await db.execute(select(TaxFxRate))).scalars().all()))
    by_method: dict[str, dict[str, list[Lot]]] = {}
    for cost_method in COST_METHODS:
        open_lots: dict[str, list[Lot]] = {}
        _calculate_sales(
            executions, orders, fees_by_order, fx, year, cost_method, date(year, 12, 31), open_lots=open_lots,
        )
        by_method[cost_method] = open_lots
    return by_method, fx


def unrealized_position(lots: list[Lot], price: Decimal, rate: Decimal) -> dict:
    """按卖出顺序逐批累计，找出实现亏损最多时的卖出股数。不含卖出费用。"""
    quantity = cost = gain = sold = ZERO
    harvest_gain = harvest_quantity = ZERO
    for lot in lots:
        quantity += lot.quantity
        cost += lot.total_cost_cny
        gain += price * rate * lot.quantity - lot.total_cost_cny
        sold += lot.quantity
        if gain < harvest_gain:
            harvest_gain, harvest_quantity = gain, sold
    return {
        "quantity": str(_q(quantity)),
        "cost_cny": str(_q(cost)),
        "value_cny": str(_q(price * rate * quantity)),
        "unrealized_cny": str(_q(gain)),
        "harvest_loss_cny": str(_q(-harvest_gain)),
        "harvest_quantity": str(_q(harvest_quantity)),
    }


async def build_tax_report(
    db: AsyncSession,
    year: int,
    filing_month: int,
) -> dict:
    start = datetime(year, 1, 1, tzinfo=timezone.utc)
    end = datetime(year + 1, 1, 1, tzinfo=timezone.utc)
    executions, orders, fees_by_order = await _load_trades(db)

    imported_cashflows = _dedupe_cashflows(
        (
            await db.execute(select(TaxCashFlow).where(or_(
                (TaxCashFlow.business_time >= start) & (TaxCashFlow.business_time < end),
                TaxCashFlow.transaction_flow_name == EXERCISE_BUY_STOCK,
            )))
        ).scalars().all()
    )
    cashflows = [flow for flow in imported_cashflows if start <= flow.business_time < end]
    assignments_by_trade = _match_put_assignments(executions, orders, imported_cashflows)
    fx_rows = (await db.execute(select(TaxFxRate))).scalars().all()
    fx = FxBook(list(fx_rows))

    tax_rate_date = date(year, 12, 31)
    schemes = []
    short_options: list[dict] = []
    option_assignments: list[dict] = []
    for cost_method in COST_METHODS:
        sales = _calculate_sales(
            executions, orders, fees_by_order, fx, year, cost_method, tax_rate_date,
            short_options=short_options if cost_method == "fifo" else None,
            assignments_by_trade=assignments_by_trade,
            option_assignments=option_assignments if cost_method == "fifo" else None,
        )
        for loss_policy in ["per_sale", "symbol_net", "portfolio_net"]:
            schemes.append(_scheme_from_sales(cost_method, loss_policy, sales))

    dividends = _calculate_dividends(cashflows, fx, tax_rate_date)
    money_market = _calculate_money_market_cashflows(cashflows, fx, tax_rate_date)
    for scheme in schemes:
        gross_tax = _dec(scheme["capital_tax_cny"]) + dividends["dividend_tax_cny"]
        credit_used = min(dividends["foreign_tax_paid_cny"], gross_tax)
        scheme["dividend_income_cny"] = str(_q(dividends["dividend_income_cny"]))
        scheme["dividend_tax_cny"] = str(_q(dividends["dividend_tax_cny"]))
        scheme["foreign_tax_paid_cny"] = str(_q(dividends["foreign_tax_paid_cny"]))
        scheme["foreign_tax_credit_used_cny"] = str(_q(credit_used))
        scheme["tax_due_cny"] = str(_q(max(ZERO, gross_tax - credit_used)))

    explainable = [item for item in schemes if item["is_explainable"]]
    best = min(explainable or schemes, key=lambda item: _dec(item["tax_due_cny"]), default=None)
    economic = _calculate_economic_cashflows(cashflows, fx, tax_rate_date)
    annual_sell_amount_cny = _calculate_annual_sell_amount(executions, orders, fx, year, tax_rate_date)
    # 单独的 FxBook：其它年份缺汇率不应影响本年度报告状态。
    annual_trade_amounts = _calculate_annual_trade_amounts(executions, orders, FxBook(list(fx_rows)))
    position_quantities = _calculate_position_quantities(executions, orders, year, assignments_by_trade)
    current_position_quantities = _calculate_position_quantities(executions, orders, None, assignments_by_trade)
    tax_currencies = {
        currency.upper()
        for currency in [
            *(order.currency for order in orders.values()),
            *(flow.currency for flow in cashflows),
        ]
        if currency and currency.upper() not in {"CNY", "CNH"}
    }
    tax_fx_rates = {}
    tax_fx_rate_dates = {}
    estimated_tax_fx_rates = []
    manual_tax_fx_rates = sorted(
        row.currency.upper() for row in fx_rows
        if row.rate_date == tax_rate_date and row.source == MANUAL_SOURCE
    )
    for currency in sorted(tax_currencies):
        rate = fx.rate(currency, tax_rate_date)
        if rate != ZERO:
            tax_fx_rates[currency] = str(_q(rate))
            key = f"{currency}@{tax_rate_date.isoformat()}"
            used_date = fx.used_dates.get(key)
            if used_date:
                tax_fx_rate_dates[currency] = used_date.isoformat()
            if key in fx.estimated:
                estimated_tax_fx_rates.append(currency)

    unmatched_lots = _collect_unmatched_lots(schemes)
    pending_option_settlement = any(row["status"] == "settlement_pending" for row in short_options)
    needs_review = fx.missing or fx.estimated or manual_tax_fx_rates or unmatched_lots or pending_option_settlement or option_assignments
    status = "incomplete" if needs_review else "complete"
    return {
        "year": year,
        "filing_month": filing_month,
        "status": status,
        "tax_rate": str(TAX_RATE),
        "tax_fx_rate_date": tax_rate_date.isoformat(),
        "tax_fx_rates": tax_fx_rates,
        "tax_fx_rate_dates": tax_fx_rate_dates,
        "estimated_fx_rates": sorted(estimated_tax_fx_rates),
        "manual_fx_rates": manual_tax_fx_rates,
        "annual_sell_amount_cny": str(_q(annual_sell_amount_cny)),
        "annual_trade_amounts": annual_trade_amounts,
        "position_quantities": {symbol: str(_q(quantity)) for symbol, quantity in position_quantities.items()},
        "current_position_quantities": {symbol: str(_q(quantity)) for symbol, quantity in current_position_quantities.items()},
        "missing_fx_rates": sorted(fx.missing)[:200],
        "unmatched_cost_lots": unmatched_lots,
        "short_options": short_options,
        "option_assignments": option_assignments,
        "best_scheme_key": best["scheme_key"] if best else None,
        "best_scheme": best,
        "schemes": schemes,
        "dividends": {k: str(_q(v)) if isinstance(v, Decimal) else v for k, v in dividends.items()},
        "money_market": {k: str(_q(v)) if isinstance(v, Decimal) else v for k, v in money_market.items()},
        "economic_fx": {k: str(_q(v)) if isinstance(v, Decimal) else v for k, v in economic.items()},
        "raw_counts": {
            "executions": len([e for e in executions if start <= e.trade_done_at < end]),
            "cash_flows": len(cashflows),
            "orders": len(orders),
        },
        "notes": [
            "CRS is an information exchange regime, not a separate tax. This report estimates China individual income tax for overseas securities income.",
            "Tax schemes marked explainable are used when selecting the recommended lowest-tax result. Aggressive schemes need professional confirmation.",
            "Economic FX impact is shown separately and is not deducted from taxable income by default.",
            *(
                ["Assigned put premiums are shown separately. Review their tax treatment before filing."]
                if option_assignments else []
            ),
        ],
    }


def _execution_fee(
    execution: TaxExecution,
    order: TaxOrder | None,
    fees_by_order: dict[str, Decimal],
) -> Decimal:
    total_fee = fees_by_order.get(execution.order_id, ZERO)
    if total_fee == 0:
        return ZERO
    executed_qty = _dec(order.executed_quantity) if order else ZERO
    ratio = execution.quantity / executed_qty if executed_qty > 0 else Decimal("1")
    return total_fee * ratio


def _trade_side(execution: TaxExecution, order: TaxOrder | None) -> str:
    return _enum_value(order.side if order else (execution.raw or {}).get("side")).lower()


def _match_put_assignments(
    executions: list[TaxExecution],
    orders: dict[str, TaxOrder],
    cashflows: list[TaxCashFlow],
) -> dict[str, str]:
    # 长桥行权流水有股票名称、时间和金额。订单类型本身不能区分普通买入。
    exercise_payments = {
        (flow.business_time, (flow.symbol or flow.description or "").strip().upper().removesuffix(".US"),
         flow.currency, -flow.balance)
        for flow in cashflows if flow.transaction_flow_name == EXERCISE_BUY_STOCK and flow.balance < ZERO
    }
    if not exercise_payments:
        return {}

    stock_matches: dict[tuple, list[TaxExecution]] = defaultdict(list)
    option_positions: dict[str, Decimal] = defaultdict(Decimal)
    option_contracts = {}
    assignments: dict[str, str] = {}

    def payment_key(execution: TaxExecution, order: TaxOrder | None) -> tuple:
        return (execution.trade_done_at, execution.symbol.removesuffix(".US"),
                (order.currency if order else None) or "USD", execution.price * execution.quantity)

    for execution in executions:
        order = orders.get(execution.order_id)
        if execution.symbol.endswith(".US") and not US_OPTION.fullmatch(execution.symbol) and _trade_side(execution, order) == "buy":
            key = payment_key(execution, order)
            if key in exercise_payments:
                stock_matches[key].append(execution)

    for execution in executions:
        order = orders.get(execution.order_id)
        side = _trade_side(execution, order)
        symbol = execution.symbol
        if contract := US_OPTION.fullmatch(symbol):
            option_contracts[symbol] = contract
            if side == "buy":
                option_positions[symbol] += execution.quantity
            elif side == "sell":
                option_positions[symbol] -= execution.quantity
            continue
        key = payment_key(execution, order)
        if side != "buy" or stock_matches.get(key) != [execution] or execution.quantity <= ZERO or execution.quantity % 100:
            continue
        contracts = execution.quantity / 100
        candidates = [
            contract_symbol for contract_symbol, contract in option_contracts.items()
            if contract["underlying"] == key[1]
            and Decimal(contract["strike"]) / 1000 == execution.price
            and contract["expiry"] >= execution.trade_done_at.strftime("%y%m%d")
            and (option_positions[contract_symbol] < ZERO if contract["kind"] == "P"
                 else option_positions[contract_symbol] > ZERO)
        ]
        if len(candidates) == 1 and option_positions[candidates[0]] <= -contracts:
            assignments[execution.trade_id] = candidates[0]
            option_positions[candidates[0]] += contracts
    return assignments


def _calculate_sales(
    executions: list[TaxExecution],
    orders: dict[str, TaxOrder],
    fees_by_order: dict[str, Decimal],
    fx: FxBook,
    year: int,
    cost_method: str,
    tax_rate_date: date,
    *,
    short_options: list[dict] | None = None,
    assignments_by_trade: dict[str, str] | None = None,
    option_assignments: list[dict] | None = None,
    open_lots: dict[str, list[Lot]] | None = None,
) -> list[SaleGain]:
    start = datetime(year, 1, 1, tzinfo=timezone.utc)
    end = datetime(year + 1, 1, 1, tzinfo=timezone.utc)
    lots: dict[str, deque[Lot]] = defaultdict(deque)
    weighted_qty: dict[str, Decimal] = defaultdict(Decimal)
    weighted_cost: dict[str, Decimal] = defaultdict(Decimal)
    short_lots: dict[str, deque[Lot]] = defaultdict(deque)
    short_qty: dict[str, Decimal] = defaultdict(Decimal)
    short_cost: dict[str, Decimal] = defaultdict(Decimal)
    sales: list[SaleGain] = []

    def consume_short(symbol: str, quantity: Decimal) -> tuple[Decimal, Decimal, list[dict]]:
        if cost_method == "weighted_average":
            return _consume_weighted(symbol, quantity, short_qty, short_cost, short_lots[symbol])
        return _consume_lots(
            short_lots[symbol], quantity, highest_cost=cost_method == "highest_cost", lifo=cost_method == "lifo",
        )

    for execution in executions:
        if execution.trade_done_at >= end:
            continue
        symbol = execution.symbol
        order = orders.get(execution.order_id)
        side = _trade_side(execution, order)
        currency = (order.currency if order else None) or "USD"
        rate = fx.rate(currency, tax_rate_date)
        fee = _execution_fee(execution, order, fees_by_order)
        fee_cny = fee * rate
        multiplier = instrument_multiplier(symbol)
        effective_quantity = execution.quantity * multiplier
        if effective_quantity <= ZERO:
            continue
        gross_cny = execution.price * effective_quantity * rate

        if "buy" in side:
            quantity = effective_quantity
            assigned_symbol = (assignments_by_trade or {}).get(execution.trade_id)
            if assigned_symbol:
                _, assigned_quantity, opening_matches = consume_short(assigned_symbol, quantity)
                if option_assignments is not None and assigned_quantity > ZERO and execution.trade_done_at >= start:
                    net_premium = sum((_dec(match.get("matched_net_premium")) for match in opening_matches), ZERO)
                    option_assignments.append({
                        "symbol": assigned_symbol,
                        "stock_symbol": symbol,
                        "stock_quantity": str(_q(assigned_quantity)),
                        "stock_price": str(_q(execution.price)),
                        "currency": currency,
                        "net_premium": str(_q(net_premium)),
                        "net_premium_cny": str(_q(net_premium * rate)) if rate > ZERO else None,
                        "assigned_at": execution.trade_done_at.isoformat(),
                    })
            if short_lots.get(symbol):
                premium_cost, covered, matches = consume_short(symbol, quantity)
                quantity -= covered
                if covered > ZERO and execution.trade_done_at >= start:
                    proceeds = -premium_cost
                    cover_unit_cost = (gross_cny + fee_cny) / effective_quantity
                    cost = cover_unit_cost * covered
                    for match in matches:
                        opening_premium = -Decimal(match["matched_cost_cny"])
                        cover_quantity = Decimal(match["matched_quantity"])
                        match["matched_proceeds_cny"] = str(_q(opening_premium))
                        match["matched_cost_cny"] = str(_q(cover_unit_cost * cover_quantity))
                        match["unit_cost_cny"] = str(_q(cover_unit_cost))
                    sales.append(SaleGain(
                        symbol=symbol, sell_time=execution.trade_done_at,
                        sell_order_id=execution.order_id, sell_trade_id=execution.trade_id,
                        sell_price=execution.price, currency=currency, gain_cny=proceeds - cost,
                        proceeds_cny=proceeds, cost_cny=cost, fee_cny=fee_cny * covered / effective_quantity,
                        quantity=covered, matched_quantity=covered, unmatched_quantity=ZERO,
                        matches=matches, realization="buy_to_close",
                    ))
            if quantity == ZERO:
                continue
            ratio = quantity / effective_quantity
            total_cost = (gross_cny + fee_cny) * ratio
            lot = Lot(
                quantity=quantity,
                original_quantity=quantity,
                total_cost_cny=total_cost,
                buy_time=execution.trade_done_at,
                buy_order_id=execution.order_id,
                buy_trade_id=execution.trade_id,
                buy_price=execution.price,
                buy_currency=currency,
                buy_fee_cny=fee_cny * ratio,
            )
            if cost_method == "weighted_average":
                weighted_qty[execution.symbol] += quantity
                weighted_cost[execution.symbol] += total_cost
                lots[execution.symbol].append(lot)
            else:
                lots[execution.symbol].append(lot)
            continue

        if "sell" not in side:
            continue

        proceeds_cny = gross_cny - fee_cny
        matches: list[dict] = []
        if cost_method == "weighted_average":
            cost_cny, matched_quantity, matches = _consume_weighted(
                execution.symbol,
                effective_quantity,
                weighted_qty,
                weighted_cost,
                lots[execution.symbol],
            )
        else:
            cost_cny, matched_quantity, matches = _consume_lots(
                lots[execution.symbol],
                effective_quantity,
                highest_cost=cost_method == "highest_cost",
                lifo=cost_method == "lifo",
            )
        remaining = effective_quantity - matched_quantity
        if multiplier == 100 and remaining > ZERO:
            ratio = remaining / effective_quantity
            premium = (execution.price * effective_quantity - fee) * ratio
            # 以负成本存权利金，使最高成本法优先匹配权利金较低的开仓。
            opening_cost = -premium * rate
            short_lots[symbol].append(Lot(
                quantity=remaining, original_quantity=remaining, total_cost_cny=opening_cost,
                buy_time=execution.trade_done_at, buy_order_id=execution.order_id,
                buy_trade_id=execution.trade_id, buy_price=execution.price, buy_currency=currency,
                buy_fee_cny=fee_cny * ratio, net_premium=premium,
            ))
            if cost_method == "weighted_average":
                short_qty[symbol] += remaining
                short_cost[symbol] += opening_cost
            remaining = ZERO
        if execution.trade_done_at >= start and (matched_quantity > ZERO or remaining > ZERO):
            matched_ratio = matched_quantity / effective_quantity if effective_quantity > 0 else ZERO
            matched_proceeds = proceeds_cny * matched_ratio
            matched_fee = fee_cny * matched_ratio
            sales.append(
                SaleGain(
                    symbol=execution.symbol,
                    sell_time=execution.trade_done_at,
                    sell_order_id=execution.order_id,
                    sell_trade_id=execution.trade_id,
                    sell_price=execution.price,
                    currency=currency,
                    gain_cny=matched_proceeds - cost_cny,
                    proceeds_cny=matched_proceeds,
                    cost_cny=cost_cny,
                    fee_cny=matched_fee,
                    quantity=matched_quantity + remaining,
                    matched_quantity=matched_quantity,
                    unmatched_quantity=remaining,
                    matches=matches,
                )
            )
    if open_lots is not None:
        for symbol, entries in sorted(lots.items()):
            remaining_lots = [lot for lot in entries if lot.quantity > ZERO]
            if not remaining_lots:
                continue
            if cost_method == "weighted_average":
                average = weighted_cost[symbol] / weighted_qty[symbol]
                for lot in remaining_lots:
                    lot.total_cost_cny = average * lot.quantity
            elif cost_method == "lifo":
                remaining_lots.reverse()
            elif cost_method == "highest_cost":
                remaining_lots.sort(key=lambda lot: lot.unit_cost, reverse=True)
            open_lots[symbol] = remaining_lots
    if short_options is not None:
        as_of = min(datetime.now(timezone.utc).date(), tax_rate_date)
        for symbol, entries in sorted(short_lots.items()):
            if not entries:
                continue
            expiry = datetime.strptime(US_OPTION.fullmatch(symbol)["expiry"], "%y%m%d").date()
            short_options.append({
                "symbol": symbol,
                "contracts": str(_q(sum(lot.quantity for lot in entries) / 100)),
                "currency": entries[0].buy_currency,
                "net_premium": str(_q(sum(lot.net_premium * lot.quantity / lot.original_quantity for lot in entries))),
                "expiry": expiry.isoformat(),
                "status": "settlement_pending" if expiry < as_of else "open",
            })
    return sales


def _calculate_annual_sell_amount(
    executions: list[TaxExecution],
    orders: dict[str, TaxOrder],
    fx: FxBook,
    year: int,
    tax_rate_date: date,
) -> Decimal:
    start = datetime(year, 1, 1, tzinfo=timezone.utc)
    end = datetime(year + 1, 1, 1, tzinfo=timezone.utc)
    total = ZERO
    for execution in executions:
        if not (start <= execution.trade_done_at < end):
            continue
        order = orders.get(execution.order_id)
        side = _enum_value(order.side if order else execution.raw.get("side") if execution.raw else "").lower()
        if "sell" not in side:
            continue
        currency = (order.currency if order else None) or "USD"
        total += execution.price * effective_execution_quantity(execution) * fx.rate(currency, tax_rate_date)
    return total


def _calculate_annual_trade_amounts(
    executions: list[TaxExecution],
    orders: dict[str, TaxOrder],
    fx: FxBook,
) -> list[dict]:
    """按年汇总买卖成交额。各年用当年 12 月 31 日汇率折算。"""
    by_year: dict[int, dict] = {}
    for execution in executions:
        order = orders.get(execution.order_id)
        side = _trade_side(execution, order)
        if side not in {"buy", "sell"}:
            continue
        year = _as_utc_date(execution.trade_done_at).year
        row = by_year.setdefault(year, {"buy": ZERO, "sell": ZERO, "trade_count": 0, "fx_status": "actual"})
        currency = ((order.currency if order else None) or "USD").upper()
        rate_date = date(year, 12, 31)
        rate = fx.rate(currency, rate_date)
        key = f"{currency}@{rate_date.isoformat()}"
        if key in fx.missing:
            row["fx_status"] = "missing"
        elif key in fx.estimated and row["fx_status"] == "actual":
            row["fx_status"] = "estimated"
        row[side] += execution.price * effective_execution_quantity(execution) * rate
        row["trade_count"] += 1
    return [
        {
            "year": year,
            "buy_amount_cny": str(_q(row["buy"])),
            "sell_amount_cny": str(_q(row["sell"])),
            "total_amount_cny": str(_q(row["buy"] + row["sell"])),
            "trade_count": row["trade_count"],
            "fx_status": row["fx_status"],
        }
        for year, row in sorted(by_year.items(), reverse=True)
    ]


def _calculate_position_quantities(
    executions: list[TaxExecution],
    orders: dict[str, TaxOrder],
    year: int | None,
    assignments_by_trade: dict[str, str] | None = None,
) -> dict[str, Decimal]:
    end = datetime(year + 1, 1, 1, tzinfo=timezone.utc) if year is not None else None
    positions: dict[str, Decimal] = defaultdict(Decimal)
    for execution in executions:
        if end is not None and execution.trade_done_at >= end:
            continue
        order = orders.get(execution.order_id)
        side = _trade_side(execution, order)
        quantity = effective_execution_quantity(execution)
        if "buy" in side:
            positions[execution.symbol] += quantity
            if assigned_symbol := (assignments_by_trade or {}).get(execution.trade_id):
                positions[assigned_symbol] += quantity
        elif "sell" in side:
            positions[execution.symbol] -= quantity
    return {symbol: quantity for symbol, quantity in positions.items() if abs(quantity) > Decimal("0.000001")}


def _consume_weighted(
    symbol: str,
    quantity: Decimal,
    weighted_qty: dict[str, Decimal],
    weighted_cost: dict[str, Decimal],
    lots: deque[Lot],
) -> tuple[Decimal, Decimal, list[dict]]:
    qty = weighted_qty[symbol]
    if qty <= 0:
        return ZERO, ZERO, []
    sell_qty = min(quantity, qty)
    unit = weighted_cost[symbol] / qty
    cost = weighted_cost[symbol] * sell_qty / qty
    matches = _consume_trace_lots(lots, sell_qty, unit)
    weighted_qty[symbol] -= sell_qty
    weighted_cost[symbol] -= cost
    return cost, sell_qty, matches


def _consume_lots(lots: deque[Lot], quantity: Decimal, highest_cost: bool, lifo: bool) -> tuple[Decimal, Decimal, list[dict]]:
    remaining = quantity
    cost = ZERO
    matched = ZERO
    matches: list[dict] = []
    if highest_cost:
        ordered = sorted(list(lots), key=lambda lot: lot.unit_cost, reverse=True)
        lots.clear()
        lots.extend(ordered)
    while remaining > 0 and lots:
        lot = lots[-1] if lifo else lots[0]
        take = min(remaining, lot.quantity)
        unit = lot.unit_cost
        match_cost = take * unit
        cost += match_cost
        matched += take
        matches.append(_match_from_lot(lot, take, unit))
        lot.quantity -= take
        lot.total_cost_cny -= match_cost
        remaining -= take
        if lot.quantity <= 0:
            if lifo:
                lots.pop()
            else:
                lots.popleft()
    return cost, matched, matches


def _consume_trace_lots(lots: deque[Lot], quantity: Decimal, unit_cost_cny: Decimal) -> list[dict]:
    remaining = quantity
    matches: list[dict] = []
    while remaining > 0 and lots:
        lot = lots[0]
        take = min(remaining, lot.quantity)
        matches.append(_match_from_lot(lot, take, unit_cost_cny))
        lot.quantity -= take
        remaining -= take
        if lot.quantity <= 0:
            lots.popleft()
    return matches


def _match_from_lot(lot: Lot, take: Decimal, unit_cost_cny: Decimal) -> dict:
    match_cost = take * unit_cost_cny
    buy_remaining_quantity = lot.quantity - take
    buy_fee_cny = lot.buy_fee_cny * take / lot.original_quantity if lot.original_quantity > 0 else ZERO
    return {
        **({"matched_net_premium": str(lot.net_premium * take / lot.original_quantity)} if lot.net_premium else {}),
        "buy_time": lot.buy_time.isoformat(),
        "buy_order_id": lot.buy_order_id,
        "buy_trade_id": lot.buy_trade_id,
        "buy_price": str(lot.buy_price),
        "buy_currency": lot.buy_currency,
        "buy_quantity": str(lot.original_quantity),
        "buy_remaining_quantity": str(buy_remaining_quantity),
        "matched_quantity": str(take),
        "unit_cost_cny": str(_q(unit_cost_cny)),
        "matched_cost_cny": str(_q(match_cost)),
        "buy_fee_cny": str(_q(buy_fee_cny)),
    }


def _scheme_from_sales(cost_method: str, loss_policy: str, sales: list[SaleGain]) -> dict:
    gains = [sale.gain_cny for sale in sales]
    by_symbol: dict[str, Decimal] = defaultdict(Decimal)
    for sale in sales:
        by_symbol[sale.symbol] += sale.gain_cny

    if loss_policy == "per_sale":
        taxable_gain = sum((max(gain, ZERO) for gain in gains), ZERO)
    elif loss_policy == "symbol_net":
        taxable_gain = sum((max(gain, ZERO) for gain in by_symbol.values()), ZERO)
    else:
        taxable_gain = max(sum(gains, ZERO), ZERO)

    is_explainable = cost_method in {"fifo", "weighted_average"} and loss_policy == "per_sale"
    risk_level = "standard" if is_explainable else "needs_review"
    if cost_method == "highest_cost" or loss_policy != "per_sale":
        risk_level = "aggressive"

    return {
        "scheme_key": f"{cost_method}:{loss_policy}",
        "cost_method": cost_method,
        "loss_policy": loss_policy,
        "risk_level": risk_level,
        "is_explainable": is_explainable,
        "capital_proceeds_cny": str(_q(sum((sale.proceeds_cny for sale in sales), ZERO))),
        "capital_cost_cny": str(_q(sum((sale.cost_cny for sale in sales), ZERO))),
        "capital_fees_cny": str(_q(sum((sale.fee_cny for sale in sales), ZERO))),
        "capital_realized_gain_cny": str(_q(sum(gains, ZERO))),
        "capital_taxable_gain_cny": str(_q(taxable_gain)),
        "capital_tax_cny": str(_q(taxable_gain * TAX_RATE)),
        "sale_count": len(sales),
        "matched_sale_quantity": str(sum((sale.matched_quantity for sale in sales), ZERO)),
        "unmatched_sale_quantity": str(sum((sale.unmatched_quantity for sale in sales), ZERO)),
        "unmatched_sale_symbols": sorted({sale.symbol for sale in sales if sale.unmatched_quantity > 0}),
        "cost_trace": _cost_trace_from_sales(sales),
    }


def _cost_trace_from_sales(sales: list[SaleGain]) -> list[dict]:
    out = []
    for index, sale in enumerate(sales, start=1):
        out.append(
            {
                "index": index,
                "symbol": sale.symbol,
                "sell_time": sale.sell_time.isoformat(),
                "sell_order_id": sale.sell_order_id,
                "sell_trade_id": sale.sell_trade_id,
                "sell_price": str(sale.sell_price),
                "currency": sale.currency,
                "sell_quantity": str(sale.quantity),
                "matched_quantity": str(sale.matched_quantity),
                "unmatched_quantity": str(sale.unmatched_quantity),
                "proceeds_cny": str(_q(sale.proceeds_cny)),
                "cost_cny": str(_q(sale.cost_cny)),
                "gain_cny": str(_q(sale.gain_cny)),
                "realization": sale.realization,
                "matches": sale.matches,
            }
        )
    return out


def _collect_unmatched_lots(schemes: list[dict]) -> list[dict]:
    for scheme in schemes:
        if scheme.get("cost_method") == "fifo" and scheme.get("loss_policy") == "per_sale":
            return [
                {"symbol": symbol, "quantity": scheme.get("unmatched_sale_quantity", "0")}
                for symbol in scheme.get("unmatched_sale_symbols", [])
            ]
    return []


def _dedupe_cashflows(cashflows: list[TaxCashFlow]) -> list[TaxCashFlow]:
    seen = set()
    out = []
    for flow in cashflows:
        key = (
            flow.business_time,
            flow.transaction_flow_name,
            flow.balance,
            flow.currency,
            flow.symbol or "",
            flow.description or "",
        )
        if key in seen:
            continue
        seen.add(key)
        out.append(flow)
    return out


def _cashflow_signed_amount(flow: TaxCashFlow) -> Decimal:
    amount = _dec(flow.balance)
    direction = str(flow.direction or "").lower()
    if direction in {"1", "out", "cashflowdirection.out"} and amount > 0:
        return -amount
    if direction in {"2", "in", "cashflowdirection.in"} and amount < 0:
        return -amount
    return amount


def dividend_flow_kind(flow: TaxCashFlow) -> str | None:
    label = f"{flow.transaction_flow_name} {flow.description or ''}".lower()
    if not any(token in label for token in ("dividend", "股息", "分红", "派息")):
        return None
    exempt = "withholding exempt" in label or "预扣豁免" in label
    if not exempt and any(token in label for token in ("withholding tax", "dividend tax", "withheld", "股息税", "预扣税")):
        return "tax"
    return "income"


def dividend_symbol(flow: TaxCashFlow) -> str:
    description = flow.description or ""
    match = re.search(
        r"\b([A-Z0-9.]+)(?:\([^)]*\))?\s+(?:Cash Dividend|Payment in Lieu of Dividend)",
        description,
    )
    return (match[1] if match else flow.symbol) or ""


def _calculate_dividends(cashflows: list[TaxCashFlow], fx: FxBook, tax_rate_date: date) -> dict[str, Decimal | dict | list]:
    dividend_income = ZERO
    foreign_tax_paid = ZERO
    by_country: dict[str, Decimal] = defaultdict(Decimal)
    income_by_currency: dict[str, Decimal] = defaultdict(Decimal)
    tax_by_currency: dict[str, Decimal] = defaultdict(Decimal)
    gross_by_symbol: dict[str, Decimal] = defaultdict(Decimal)
    withheld_by_symbol: dict[str, Decimal] = defaultdict(Decimal)
    symbols_with_missing_fx: set[str] = set()
    for flow in cashflows:
        kind = dividend_flow_kind(flow)
        if kind is None:
            continue
        amount = abs(_dec(flow.balance))
        rate = fx.rate(flow.currency, tax_rate_date)
        amount_cny = amount * rate
        symbol = dividend_symbol(flow)
        if amount and not rate:
            symbols_with_missing_fx.add(symbol)
        if kind == "tax":
            foreign_tax_paid += amount_cny
            tax_by_currency[flow.currency] += amount
            withheld_by_symbol[symbol] += amount_cny
        else:
            dividend_income += amount_cny
            income_by_currency[flow.currency] += amount
            gross_by_symbol[symbol] += amount_cny
            by_country[_country_from_symbol(flow.symbol or symbol)] += amount_cny

    return {
        "dividend_income_cny": dividend_income,
        "dividend_tax_cny": dividend_income * TAX_RATE,
        "foreign_tax_paid_cny": foreign_tax_paid,
        "dividend_income_by_country": {k: str(_q(v)) for k, v in sorted(by_country.items())},
        "by_symbol": [
            {
                "symbol": symbol,
                "gross_cny": str(_q(gross_by_symbol[symbol])) if symbol not in symbols_with_missing_fx else None,
                "withheld_cny": str(_q(withheld_by_symbol[symbol])) if symbol not in symbols_with_missing_fx else None,
                "net_cny": str(_q(gross_by_symbol[symbol] - withheld_by_symbol[symbol]))
                if symbol not in symbols_with_missing_fx else None,
            }
            for symbol in sorted(gross_by_symbol.keys() | withheld_by_symbol.keys())
        ],
        "cash_by_currency": {
            currency: {
                "gross": str(_q(income_by_currency[currency])),
                "withheld": str(_q(tax_by_currency[currency])),
                "net": str(_q(income_by_currency[currency] - tax_by_currency[currency])),
            }
            for currency in sorted(income_by_currency.keys() | tax_by_currency.keys())
        },
    }


def _calculate_money_market_cashflows(cashflows: list[TaxCashFlow], fx: FxBook, tax_rate_date: date) -> dict[str, Decimal | int]:
    subscription = ZERO
    redemption = ZERO
    count = 0
    for flow in cashflows:
        label = f"{flow.transaction_flow_name} {flow.description or ''}".lower()
        if not any(token in label for token in ["money mkt", "money market", "unit trust", "货币基金"]):
            continue
        amount_cny = abs(_dec(flow.balance)) * fx.rate(flow.currency, tax_rate_date)
        name = flow.transaction_flow_name.lower()
        if any(token in name for token in ["placement", "buy contract", "subscription", "申购", "买入"]):
            subscription += amount_cny
        elif any(token in name for token in ["redemption", "sell contract", "赎回", "卖出"]):
            redemption += amount_cny
        else:
            continue
        count += 1
    return {
        "subscription_cny": subscription,
        "redemption_cny": redemption,
        "net_cashflow_cny": redemption - subscription,
        "transaction_count": count,
    }


def _calculate_economic_cashflows(cashflows: list[TaxCashFlow], fx: FxBook, tax_rate_date: date) -> dict[str, Decimal | int]:
    event_value = ZERO
    filing_value = ZERO
    count = 0
    for flow in cashflows:
        amount = _cashflow_signed_amount(flow)
        event_rate = fx.rate(flow.currency, _as_utc_date(flow.business_time))
        filing_rate = fx.rate(flow.currency, tax_rate_date)
        event_value += amount * event_rate
        filing_value += amount * filing_rate
        count += 1
    return {
        "event_date_cash_value_cny": event_value,
        "filing_basis_cash_value_cny": filing_value,
        "observable_fx_effect_cny": event_value - filing_value,
        "observable_cash_flow_count": count,
    }
