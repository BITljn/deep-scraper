from datetime import date, datetime, timezone
from decimal import Decimal

from app.analysis.tax_calculator import (
    EXERCISE_BUY_STOCK,
    FxBook,
    _calculate_annual_sell_amount,
    _calculate_annual_trade_amounts,
    _calculate_dividends,
    _calculate_money_market_cashflows,
    _calculate_position_quantities,
    _calculate_sales,
    _dedupe_cashflows,
    _match_put_assignments,
    unrealized_position,
    _scheme_from_sales,
)
from app.models import TaxCashFlow, TaxExecution, TaxFxRate, TaxOrder


def _fx() -> FxBook:
    return FxBook(
        [
            TaxFxRate(rate_date=date(2026, 5, 31), currency="USD", cny_rate=Decimal("7.20")),
            TaxFxRate(rate_date=date(2026, 5, 31), currency="HKD", cny_rate=Decimal("0.92")),
        ]
    )


def _execution(trade_id: str, order_id: str, symbol: str, day: str, price: str, quantity: str) -> TaxExecution:
    return TaxExecution(
        trade_id=trade_id,
        order_id=order_id,
        symbol=symbol,
        trade_done_at=datetime.fromisoformat(day).replace(tzinfo=timezone.utc),
        price=Decimal(price),
        quantity=Decimal(quantity),
    )


def _order(order_id: str, symbol: str, side: str, quantity: str, currency: str = "USD") -> TaxOrder:
    return TaxOrder(
        order_id=order_id,
        symbol=symbol,
        side=side,
        currency=currency,
        executed_quantity=Decimal(quantity),
    )


def test_fx_book_uses_previous_year_end_rate_for_future_year_end() -> None:
    fx = FxBook(
        [
            TaxFxRate(rate_date=date(2025, 12, 31), currency="USD", cny_rate=Decimal("7.03")),
            TaxFxRate(rate_date=date(2026, 5, 31), currency="USD", cny_rate=Decimal("6.90")),
        ],
        as_of=date(2026, 5, 9),
    )

    assert fx.rate("USD", date(2026, 12, 31)) == Decimal("7.03")
    assert "USD@2026-12-31" not in fx.missing
    assert "USD@2026-12-31" in fx.estimated
    assert fx.used_dates["USD@2026-12-31"] == date(2025, 12, 31)


def test_fx_book_does_not_use_current_year_month_end_for_future_year_end() -> None:
    fx = FxBook(
        [TaxFxRate(rate_date=date(2026, 5, 31), currency="USD", cny_rate=Decimal("6.90"))],
        as_of=date(2026, 5, 9),
    )

    assert fx.rate("USD", date(2026, 12, 31)) == Decimal("0")
    assert "USD@2026-12-31" in fx.missing
    assert "USD@2026-12-31" not in fx.estimated


def test_fx_book_keeps_historical_stale_year_end_rate_missing() -> None:
    fx = FxBook(
        [TaxFxRate(rate_date=date(2025, 12, 31), currency="USD", cny_rate=Decimal("7.03"))],
        as_of=date(2027, 1, 1),
    )

    assert fx.rate("USD", date(2026, 12, 31)) == Decimal("0")
    assert "USD@2026-12-31" in fx.missing
    assert "USD@2026-12-31" not in fx.estimated


def test_fifo_lifo_weighted_and_highest_cost_change_taxable_gain() -> None:
    executions = [
        _execution("t1", "b1", "ABC.US", "2024-01-02T10:00:00", "10", "10"),
        _execution("t2", "b2", "ABC.US", "2024-02-02T10:00:00", "20", "10"),
        _execution("t3", "b3", "ABC.US", "2024-03-02T10:00:00", "5", "10"),
        _execution("t4", "s1", "ABC.US", "2025-03-02T10:00:00", "30", "10"),
    ]
    orders = {
        "b1": _order("b1", "ABC.US", "Buy", "10"),
        "b2": _order("b2", "ABC.US", "Buy", "10"),
        "b3": _order("b3", "ABC.US", "Buy", "10"),
        "s1": _order("s1", "ABC.US", "Sell", "10"),
    }

    fifo = _calculate_sales(executions, orders, {}, _fx(), 2025, "fifo", date(2026, 5, 31))
    lifo = _calculate_sales(executions, orders, {}, _fx(), 2025, "lifo", date(2026, 5, 31))
    weighted = _calculate_sales(executions, orders, {}, _fx(), 2025, "weighted_average", date(2026, 5, 31))
    highest = _calculate_sales(executions, orders, {}, _fx(), 2025, "highest_cost", date(2026, 5, 31))

    assert fifo[0].gain_cny == Decimal("1440.00")
    assert lifo[0].gain_cny == Decimal("1800.00")
    assert lifo[0].matches[0]["buy_order_id"] == "b3"
    assert weighted[0].gain_cny == Decimal("1320.00")
    assert highest[0].gain_cny == Decimal("720.00")


def test_fifo_and_highest_cost_keep_correct_lot_state_across_multiple_sells() -> None:
    executions = [
        _execution("t1", "b_low", "ABC.US", "2024-01-02T10:00:00", "10", "10"),
        _execution("t2", "b_high", "ABC.US", "2024-02-02T10:00:00", "40", "10"),
        _execution("t3", "b_mid", "ABC.US", "2024-03-02T10:00:00", "20", "10"),
        _execution("t4", "s1", "ABC.US", "2025-01-02T10:00:00", "30", "15"),
        _execution("t5", "s2", "ABC.US", "2025-02-02T10:00:00", "35", "10"),
    ]
    orders = {
        "b_low": _order("b_low", "ABC.US", "Buy", "10"),
        "b_high": _order("b_high", "ABC.US", "Buy", "10"),
        "b_mid": _order("b_mid", "ABC.US", "Buy", "10"),
        "s1": _order("s1", "ABC.US", "Sell", "15"),
        "s2": _order("s2", "ABC.US", "Sell", "10"),
    }

    fifo = _calculate_sales(executions, orders, {}, _fx(), 2025, "fifo", date(2026, 5, 31))
    highest = _calculate_sales(executions, orders, {}, _fx(), 2025, "highest_cost", date(2026, 5, 31))

    assert [sale.cost_cny for sale in fifo] == [Decimal("2160.00"), Decimal("2160.00")]
    assert [sale.gain_cny for sale in fifo] == [Decimal("1080.00"), Decimal("360.00")]
    assert [match["buy_order_id"] for match in fifo[0].matches] == ["b_low", "b_high"]
    assert [match["matched_quantity"] for match in fifo[0].matches] == ["10", "5"]
    assert [match["buy_order_id"] for match in fifo[1].matches] == ["b_high", "b_mid"]
    assert [match["matched_quantity"] for match in fifo[1].matches] == ["5", "5"]

    assert [sale.cost_cny for sale in highest] == [Decimal("3600.00"), Decimal("1080.00")]
    assert [sale.gain_cny for sale in highest] == [Decimal("-360.00"), Decimal("1440.00")]
    assert [match["buy_order_id"] for match in highest[0].matches] == ["b_high", "b_mid"]
    assert [match["matched_quantity"] for match in highest[0].matches] == ["10", "5"]
    assert [match["buy_order_id"] for match in highest[1].matches] == ["b_mid", "b_low"]
    assert [match["matched_quantity"] for match in highest[1].matches] == ["5", "5"]


def test_cost_trace_includes_buy_lot_share_remaining() -> None:
    executions = [
        _execution("t1", "b1", "ABC.US", "2024-01-02T10:00:00", "10", "16"),
        _execution("t2", "s1", "ABC.US", "2025-03-02T10:00:00", "30", "8"),
    ]
    orders = {
        "b1": _order("b1", "ABC.US", "Buy", "16"),
        "s1": _order("s1", "ABC.US", "Sell", "8"),
    }

    sales = _calculate_sales(executions, orders, {}, _fx(), 2025, "fifo", date(2026, 5, 31))

    match = sales[0].matches[0]
    assert match["buy_order_id"] == "b1"
    assert match["buy_quantity"] == "16"
    assert match["matched_quantity"] == "8"
    assert match["buy_remaining_quantity"] == "8"


def test_annual_sell_amount_counts_current_year_sells_only() -> None:
    executions = [
        _execution("b1", "buy1", "ABC.US", "2025-01-02T10:00:00", "10", "10"),
        _execution("s1", "sell1", "ABC.US", "2025-03-02T10:00:00", "30", "10"),
        _execution("s2", "sell2", "ABC.US", "2024-03-02T10:00:00", "40", "10"),
    ]
    orders = {
        "buy1": _order("buy1", "ABC.US", "Buy", "10"),
        "sell1": _order("sell1", "ABC.US", "Sell", "10"),
        "sell2": _order("sell2", "ABC.US", "Sell", "10"),
    }

    amount = _calculate_annual_sell_amount(executions, orders, _fx(), 2025, date(2026, 5, 31))

    assert amount == Decimal("2160.00")


def test_annual_trade_amounts_group_buys_and_sells_by_year() -> None:
    executions = [
        _execution("t1", "b1", "ABC.US", "2024-03-02T10:00:00", "10", "10"),
        _execution("t2", "s1", "ABC.US", "2025-03-02T10:00:00", "30", "4"),
        _execution("t3", "b2", "AMZN270115C230000.US", "2025-03-03T10:00:00", "2", "1"),
        _execution("t4", "b3", "700.HK", "2025-03-04T10:00:00", "100", "1"),
        _execution("t5", "b4", "ABC.US", "2026-03-04T10:00:00", "10", "1"),
    ]
    orders = {
        "b1": _order("b1", "ABC.US", "Buy", "10"),
        "s1": _order("s1", "ABC.US", "Sell", "4"),
        "b2": _order("b2", "AMZN270115C230000.US", "Buy", "1"),
        "b3": _order("b3", "700.HK", "Buy", "1", "HKD"),
        "b4": _order("b4", "ABC.US", "Buy", "1"),
    }
    fx = FxBook(
        [
            TaxFxRate(rate_date=date(2025, 12, 31), currency="USD", cny_rate=Decimal("7")),
            TaxFxRate(rate_date=date(2025, 12, 31), currency="HKD", cny_rate=Decimal("0.9")),
        ],
        as_of=date(2026, 6, 30),
    )

    rows = _calculate_annual_trade_amounts(executions, orders, fx)

    assert [row["year"] for row in rows] == [2026, 2025, 2024]
    assert [row["fx_status"] for row in rows] == ["estimated", "actual", "missing"]
    assert Decimal(rows[1]["buy_amount_cny"]) == Decimal("1490")
    assert Decimal(rows[1]["sell_amount_cny"]) == Decimal("840")
    assert Decimal(rows[1]["total_amount_cny"]) == Decimal("2330")
    assert rows[1]["trade_count"] == 3


def test_option_contract_quantity_uses_100_multiplier() -> None:
    executions = [
        _execution("t1", "b1", "AMZN270115C230000.US", "2026-03-01T10:00:00", "10", "1"),
        _execution("t2", "s1", "AMZN270115C230000.US", "2026-03-02T10:00:00", "12", "1"),
    ]
    orders = {
        "b1": _order("b1", "AMZN270115C230000.US", "Buy", "1"),
        "s1": _order("s1", "AMZN270115C230000.US", "Sell", "1"),
    }

    sales = _calculate_sales(executions, orders, {}, _fx(), 2026, "fifo", date(2026, 5, 31))
    amount = _calculate_annual_sell_amount(executions, orders, _fx(), 2026, date(2026, 5, 31))

    assert sales[0].quantity == Decimal("100")
    assert sales[0].matched_quantity == Decimal("100")
    assert sales[0].proceeds_cny == Decimal("8640.00")
    assert sales[0].cost_cny == Decimal("7200.00")
    assert sales[0].gain_cny == Decimal("1440.00")
    assert amount == Decimal("8640.00")


def test_position_quantities_use_year_end_net_position_and_option_multiplier() -> None:
    executions = [
        _execution("b1", "buy1", "ABC.US", "2025-01-02T10:00:00", "10", "10"),
        _execution("s1", "sell1", "ABC.US", "2025-03-02T10:00:00", "30", "4"),
        _execution("b2", "buy2", "OPT260117C100000.US", "2025-04-02T10:00:00", "1", "1"),
        _execution("s2", "sell2", "OPT260117C100000.US", "2025-05-02T10:00:00", "2", "1"),
        _execution("b3", "buy3", "ABC.US", "2026-01-02T10:00:00", "11", "3"),
    ]
    orders = {
        "buy1": _order("buy1", "ABC.US", "Buy", "10"),
        "sell1": _order("sell1", "ABC.US", "Sell", "4"),
        "buy2": _order("buy2", "OPT260117C100000.US", "Buy", "1"),
        "sell2": _order("sell2", "OPT260117C100000.US", "Sell", "1"),
        "buy3": _order("buy3", "ABC.US", "Buy", "3"),
    }

    positions = _calculate_position_quantities(executions, orders, 2025)

    assert positions == {"ABC.US": Decimal("6")}


def test_short_put_realizes_only_contracts_bought_back_in_report_year() -> None:
    symbol = "NVDA270115P225000.US"
    trades = [
        _execution("open", "s1", symbol, "2025-12-30T10:00:00", "14.55", "2"),
        _execution("cover", "b1", symbol, "2026-03-02T10:00:00", "6", "1"),
    ]
    orders = {
        "s1": _order("s1", symbol, "Sell", "2"),
        "b1": _order("b1", symbol, "Buy", "1"),
    }
    fees = {"s1": Decimal("4.14"), "b1": Decimal("1.50")}
    positions: list[dict] = []
    opened = _calculate_sales(trades, orders, fees, _fx(), 2025, "fifo", date(2026, 5, 31))
    covered = _calculate_sales(
        trades, orders, fees, _fx(), 2026, "fifo", date(2026, 12, 31), short_options=positions,
    )
    covered_at_test_rate = _calculate_sales(trades, orders, fees, _fx(), 2026, "fifo", date(2026, 5, 31))

    assert opened == []
    assert positions[0]["contracts"] == "1.00"
    assert positions[0]["net_premium"] == "1452.93"
    assert covered[0].realization == "buy_to_close"
    sale = covered_at_test_rate[0]
    assert sale.sell_trade_id == "cover"
    assert sale.matches[0]["buy_trade_id"] == "open"
    assert sale.proceeds_cny == Decimal("10461.096")
    assert sale.cost_cny == Decimal("4330.80")
    assert sale.gain_cny == Decimal("6130.296")


def test_short_cover_can_flip_to_a_long_option_position() -> None:
    symbol = "NVDA270115P225000.US"
    trades = [
        _execution("s1", "s1", symbol, "2026-01-02", "10", "1"),
        _execution("b1", "b1", symbol, "2026-01-03", "5", "2"),
        _execution("s2", "s2", symbol, "2026-01-04", "7", "1"),
    ]
    orders = {key: _order(key, symbol, side, qty) for key, side, qty in [
        ("s1", "Sell", "1"), ("b1", "Buy", "2"), ("s2", "Sell", "1"),
    ]}
    for method in ("fifo", "lifo", "weighted_average", "highest_cost"):
        sales = _calculate_sales(trades, orders, {}, _fx(), 2026, method, date(2026, 5, 31))
        assert [sale.realization for sale in sales] == ["buy_to_close", "sell"]
        assert [sale.gain_cny for sale in sales] == [Decimal("3600"), Decimal("1440")]


def test_expired_short_without_settlement_stays_pending() -> None:
    symbol = "NVDA250117P225000.US"
    trades = [_execution("s1", "s1", symbol, "2025-01-02", "10", "1")]
    orders = {"s1": _order("s1", symbol, "Sell", "1")}
    positions: list[dict] = []
    sales = _calculate_sales(
        trades, orders, {}, _fx(), 2025, "fifo", date(2025, 12, 31), short_options=positions,
    )
    assert sales == []
    assert positions[0]["status"] == "settlement_pending"
    assert positions[0]["net_premium"] == "1000.00"


def test_buy_stock_exercise_settles_a_unique_short_put() -> None:
    put = "NVDA270115P225000.US"
    stock = "NVDA.US"
    trades = [
        _execution("put-sale", "s1", put, "2026-10-14", "14.55", "2"),
        _execution("regular-buy", "b1", stock, "2026-11-11", "225", "100"),
        _execution("assigned-buy", "b2", stock, "2026-11-20", "225", "100"),
    ]
    orders = {
        "s1": _order("s1", put, "Sell", "2"),
        "b1": _order("b1", stock, "Buy", "100"),
        "b2": _order("b2", stock, "Buy", "100"),
    }
    payment = TaxCashFlow(
        transaction_flow_name=EXERCISE_BUY_STOCK, balance=Decimal("-22500"),
        currency="USD", business_time=trades[-1].trade_done_at, description="NVDA",
    )
    assert _match_put_assignments(trades, orders, []) == {}
    assignments = _match_put_assignments(trades, orders, [payment, payment])
    assert assignments == {"assigned-buy": put}
    assert _calculate_position_quantities(trades, orders, 2026, assignments) == {
        put: Decimal("-100"), stock: Decimal("200"),
    }
    for method in ("fifo", "lifo", "weighted_average", "highest_cost"):
        open_options: list[dict] = []
        assignment_rows: list[dict] = []
        sales = _calculate_sales(
            trades, orders, {"s1": Decimal("4.14")}, _fx(), 2026, method, date(2026, 5, 31),
            short_options=open_options, assignments_by_trade=assignments, option_assignments=assignment_rows,
        )
        assert sales == []
        assert open_options[0]["contracts"] == "1.00"
        assert open_options[0]["net_premium"] == "1452.93"
        assert assignment_rows[0]["net_premium"] == "1452.93"
        assert assignment_rows[0]["net_premium_cny"] == "10461.10"
        assert assignment_rows[0]["stock_quantity"] == "100.00"

    call = "NVDA270115C225000.US"
    trades.insert(1, _execution("call-buy", "b3", call, "2026-10-20", "14", "1"))
    orders["b3"] = _order("b3", call, "Buy", "1")
    assert _match_put_assignments(trades, orders, [payment]) == {}


def test_position_quantities_can_use_all_imported_executions_for_current_position() -> None:
    executions = [
        _execution("b1", "buy1", "ABC.US", "2025-01-02T10:00:00", "10", "10"),
        _execution("s1", "sell1", "ABC.US", "2025-03-02T10:00:00", "30", "10"),
        _execution("b2", "buy2", "ABC.US", "2026-01-02T10:00:00", "11", "3"),
    ]
    orders = {
        "buy1": _order("buy1", "ABC.US", "Buy", "10"),
        "sell1": _order("sell1", "ABC.US", "Sell", "10"),
        "buy2": _order("buy2", "ABC.US", "Buy", "3"),
    }

    year_end_positions = _calculate_position_quantities(executions, orders, 2025)
    current_positions = _calculate_position_quantities(executions, orders, None)

    assert year_end_positions == {}
    assert current_positions == {"ABC.US": Decimal("3")}


def test_weighted_average_cost_trace_includes_buy_order() -> None:
    executions = [
        _execution("t1", "b1", "ABC.US", "2024-01-02T10:00:00", "10", "16"),
        _execution("t2", "s1", "ABC.US", "2025-03-02T10:00:00", "30", "8"),
    ]
    orders = {
        "b1": _order("b1", "ABC.US", "Buy", "16"),
        "s1": _order("s1", "ABC.US", "Sell", "8"),
    }

    sales = _calculate_sales(executions, orders, {}, _fx(), 2025, "weighted_average", date(2026, 5, 31))

    match = sales[0].matches[0]
    assert match["buy_order_id"] == "b1"
    assert match["buy_quantity"] == "16"
    assert match["matched_quantity"] == "8"
    assert match["buy_remaining_quantity"] == "8"


def test_loss_policies_affect_taxable_gain() -> None:
    executions = [
        _execution("t1", "b1", "AAA.US", "2024-01-02T10:00:00", "10", "10"),
        _execution("t2", "s1", "AAA.US", "2025-03-02T10:00:00", "30", "10"),
        _execution("t3", "b2", "BBB.US", "2024-01-02T10:00:00", "30", "10"),
        _execution("t4", "s2", "BBB.US", "2025-03-02T10:00:00", "10", "10"),
    ]
    orders = {
        "b1": _order("b1", "AAA.US", "Buy", "10"),
        "s1": _order("s1", "AAA.US", "Sell", "10"),
        "b2": _order("b2", "BBB.US", "Buy", "10"),
        "s2": _order("s2", "BBB.US", "Sell", "10"),
    }
    sales = _calculate_sales(executions, orders, {}, _fx(), 2025, "fifo", date(2026, 5, 31))

    per_sale = _scheme_from_sales("fifo", "per_sale", sales)
    portfolio = _scheme_from_sales("fifo", "portfolio_net", sales)

    assert per_sale["capital_taxable_gain_cny"] == "1440.00"
    assert portfolio["capital_taxable_gain_cny"] == "0.00"
    assert per_sale["is_explainable"] is True
    assert portfolio["is_explainable"] is False


def test_fifo_loss_offset_policies_change_taxable_gain_and_tax() -> None:
    executions = [
        _execution("t1", "abc_buy_low", "ABC.US", "2024-01-02T10:00:00", "10", "10"),
        _execution("t2", "abc_buy_high", "ABC.US", "2024-02-02T10:00:00", "30", "10"),
        _execution("t3", "abc_sell_gain", "ABC.US", "2025-01-02T10:00:00", "40", "10"),
        _execution("t4", "abc_sell_loss", "ABC.US", "2025-02-02T10:00:00", "20", "10"),
        _execution("t5", "bbb_buy", "BBB.US", "2024-01-02T10:00:00", "50", "10"),
        _execution("t6", "bbb_sell_loss", "BBB.US", "2025-03-02T10:00:00", "20", "10"),
    ]
    orders = {
        "abc_buy_low": _order("abc_buy_low", "ABC.US", "Buy", "10"),
        "abc_buy_high": _order("abc_buy_high", "ABC.US", "Buy", "10"),
        "abc_sell_gain": _order("abc_sell_gain", "ABC.US", "Sell", "10"),
        "abc_sell_loss": _order("abc_sell_loss", "ABC.US", "Sell", "10"),
        "bbb_buy": _order("bbb_buy", "BBB.US", "Buy", "10"),
        "bbb_sell_loss": _order("bbb_sell_loss", "BBB.US", "Sell", "10"),
    }

    sales = _calculate_sales(executions, orders, {}, _fx(), 2025, "fifo", date(2026, 5, 31))
    per_sale = _scheme_from_sales("fifo", "per_sale", sales)
    symbol_net = _scheme_from_sales("fifo", "symbol_net", sales)
    portfolio_net = _scheme_from_sales("fifo", "portfolio_net", sales)

    assert [sale.gain_cny for sale in sales] == [Decimal("2160.00"), Decimal("-720.00"), Decimal("-2160.00")]
    assert per_sale["capital_realized_gain_cny"] == "-720.00"
    assert per_sale["capital_taxable_gain_cny"] == "2160.00"
    assert per_sale["capital_tax_cny"] == "432.00"
    assert symbol_net["capital_taxable_gain_cny"] == "1440.00"
    assert symbol_net["capital_tax_cny"] == "288.00"
    assert portfolio_net["capital_taxable_gain_cny"] == "0.00"
    assert portfolio_net["capital_tax_cny"] == "0.00"


def test_highest_cost_loss_offset_policies_change_taxable_gain_and_tax() -> None:
    executions = [
        _execution("t1", "abc_buy_low", "ABC.US", "2024-01-02T10:00:00", "10", "10"),
        _execution("t2", "abc_buy_high", "ABC.US", "2024-02-02T10:00:00", "30", "10"),
        _execution("t3", "abc_sell_one", "ABC.US", "2025-01-02T10:00:00", "40", "10"),
        _execution("t4", "abc_sell_two", "ABC.US", "2025-02-02T10:00:00", "20", "10"),
        _execution("t5", "bbb_buy", "BBB.US", "2024-01-02T10:00:00", "50", "10"),
        _execution("t6", "bbb_sell_loss", "BBB.US", "2025-03-02T10:00:00", "20", "10"),
    ]
    orders = {
        "abc_buy_low": _order("abc_buy_low", "ABC.US", "Buy", "10"),
        "abc_buy_high": _order("abc_buy_high", "ABC.US", "Buy", "10"),
        "abc_sell_one": _order("abc_sell_one", "ABC.US", "Sell", "10"),
        "abc_sell_two": _order("abc_sell_two", "ABC.US", "Sell", "10"),
        "bbb_buy": _order("bbb_buy", "BBB.US", "Buy", "10"),
        "bbb_sell_loss": _order("bbb_sell_loss", "BBB.US", "Sell", "10"),
    }

    sales = _calculate_sales(executions, orders, {}, _fx(), 2025, "highest_cost", date(2026, 5, 31))
    per_sale = _scheme_from_sales("highest_cost", "per_sale", sales)
    symbol_net = _scheme_from_sales("highest_cost", "symbol_net", sales)
    portfolio_net = _scheme_from_sales("highest_cost", "portfolio_net", sales)

    assert [sale.gain_cny for sale in sales] == [Decimal("720.00"), Decimal("720.00"), Decimal("-2160.00")]
    assert [sale.matches[0]["buy_order_id"] for sale in sales] == ["abc_buy_high", "abc_buy_low", "bbb_buy"]
    assert per_sale["capital_realized_gain_cny"] == "-720.00"
    assert per_sale["capital_taxable_gain_cny"] == "1440.00"
    assert per_sale["capital_tax_cny"] == "288.00"
    assert symbol_net["capital_taxable_gain_cny"] == "1440.00"
    assert symbol_net["capital_tax_cny"] == "288.00"
    assert portfolio_net["capital_taxable_gain_cny"] == "0.00"
    assert portfolio_net["capital_tax_cny"] == "0.00"


def test_buy_cost_and_sell_fee_are_deducted_from_fifo_and_highest_cost_gain() -> None:
    executions = [
        _execution("t1", "b1", "ABC.US", "2024-01-02T10:00:00", "10", "10"),
        _execution("t2", "s1", "ABC.US", "2025-01-02T10:00:00", "20", "10"),
    ]
    orders = {
        "b1": _order("b1", "ABC.US", "Buy", "10"),
        "s1": _order("s1", "ABC.US", "Sell", "10"),
    }
    fees_by_order = {"b1": Decimal("5"), "s1": Decimal("3")}

    fifo = _calculate_sales(executions, orders, fees_by_order, _fx(), 2025, "fifo", date(2026, 5, 31))
    highest = _calculate_sales(executions, orders, fees_by_order, _fx(), 2025, "highest_cost", date(2026, 5, 31))

    for sales in [fifo, highest]:
        assert sales[0].proceeds_cny == Decimal("1418.40")
        assert sales[0].cost_cny == Decimal("756.00")
        assert sales[0].fee_cny == Decimal("21.60")
        assert sales[0].gain_cny == Decimal("662.40")
        assert sales[0].matches[0]["buy_fee_cny"] == "36.00"


def test_dividend_income_and_withholding_tax_are_separated() -> None:
    flows = [
        TaxCashFlow(
            transaction_flow_name="Dividend",
            balance=Decimal("100"),
            currency="USD",
            business_time=datetime(2025, 6, 1, tzinfo=timezone.utc),
            symbol="ABC.US",
        ),
        TaxCashFlow(
            transaction_flow_name="Dividend Withholding Tax",
            balance=Decimal("-30"),
            currency="USD",
            business_time=datetime(2025, 6, 1, tzinfo=timezone.utc),
            symbol="ABC.US",
        ),
    ]

    result = _calculate_dividends(flows, _fx(), date(2026, 5, 31))

    assert result["dividend_income_cny"] == Decimal("720.00")
    assert result["dividend_tax_cny"] == Decimal("144.0000")
    assert result["foreign_tax_paid_cny"] == Decimal("216.00")


def test_dividend_cashflows_dedupe_and_ignore_withholding_exempt_text() -> None:
    flows = [
        TaxCashFlow(
            transaction_flow_name="Cash Dividend",
            balance=Decimal("1.00"),
            direction="Out",
            currency="USD",
            business_time=datetime(2025, 6, 1, tzinfo=timezone.utc),
            description="NVDA.US Cash Dividend: 0.01 USD per Share , Held:100",
        ),
        TaxCashFlow(
            transaction_flow_name="Cash Dividend",
            balance=Decimal("1.00"),
            direction="Out",
            currency="USD",
            business_time=datetime(2025, 6, 1, tzinfo=timezone.utc),
            description="NVDA.US Cash Dividend: 0.01 USD per Share , Held:100",
        ),
        TaxCashFlow(
            transaction_flow_name="Cash Dividend",
            balance=Decimal("32.12"),
            direction="Out",
            currency="USD",
            business_time=datetime(2025, 6, 2, tzinfo=timezone.utc),
            description="TSM Payment in Lieu of Dividend (Ordinary Div - NRA Withholding Exempt)",
        ),
        TaxCashFlow(
            transaction_flow_name="CO Other FEE",
            balance=Decimal("-0.10"),
            direction="Out",
            currency="USD",
            business_time=datetime(2025, 6, 3, tzinfo=timezone.utc),
            description="NVDA.US Cash Dividend Withholding Tax/Dividend Fee",
        ),
    ]

    result = _calculate_dividends(_dedupe_cashflows(flows), _fx(), date(2026, 5, 31))

    assert result["dividend_income_cny"] == Decimal("238.4640")
    assert result["dividend_tax_cny"] == Decimal("47.69280")
    assert result["foreign_tax_paid_cny"] == Decimal("0.72")


def test_money_market_cashflows_are_summarized_separately() -> None:
    flows = [
        TaxCashFlow(
            transaction_flow_name="Placement",
            balance=Decimal("-100"),
            currency="USD",
            business_time=datetime(2025, 6, 1, tzinfo=timezone.utc),
            description="GaoTeng WeValue USD Money Mkt A USD Acc",
        ),
        TaxCashFlow(
            transaction_flow_name="Redemption",
            balance=Decimal("105"),
            currency="USD",
            business_time=datetime(2025, 6, 2, tzinfo=timezone.utc),
            description="GaoTeng WeValue USD Money Mkt A USD Acc",
        ),
        TaxCashFlow(
            transaction_flow_name="Buy Contract - Unit Trust",
            balance=Decimal("-10"),
            currency="USD",
            business_time=datetime(2025, 6, 3, tzinfo=timezone.utc),
            description="Subscription of HK0000857299 of Taikang Kaitai US Dollar Money Mkt A USD",
        ),
    ]

    result = _calculate_money_market_cashflows(_dedupe_cashflows(flows), _fx(), date(2026, 5, 31))

    assert result["subscription_cny"] == Decimal("792.00")
    assert result["redemption_cny"] == Decimal("756.00")
    assert result["net_cashflow_cny"] == Decimal("-36.00")
    assert result["transaction_count"] == 3


def _open_lots(cost_method: str) -> list:
    executions = [
        _execution("t1", "b1", "ABC.US", "2025-01-02T10:00:00", "10", "10"),
        _execution("t2", "b2", "ABC.US", "2025-02-02T10:00:00", "30", "10"),
        _execution("t3", "b3", "ABC.US", "2025-03-02T10:00:00", "20", "10"),
        _execution("t4", "s1", "ABC.US", "2025-04-02T10:00:00", "25", "5"),
    ]
    orders = {
        "b1": _order("b1", "ABC.US", "Buy", "10"),
        "b2": _order("b2", "ABC.US", "Buy", "10"),
        "b3": _order("b3", "ABC.US", "Buy", "10"),
        "s1": _order("s1", "ABC.US", "Sell", "5"),
    }
    open_lots: dict = {}
    _calculate_sales(executions, orders, {}, _fx(), 2025, cost_method, date(2026, 5, 31), open_lots=open_lots)
    return open_lots["ABC.US"]


def test_open_lots_follow_each_methods_sale_order() -> None:
    def summary(method: str) -> list:
        return [(lot.unit_cost / Decimal("7.20"), lot.quantity) for lot in _open_lots(method)]

    assert summary("fifo") == [(10, 5), (30, 10), (20, 10)]
    assert summary("lifo") == [(20, 5), (30, 10), (10, 10)]
    assert summary("highest_cost") == [(30, 5), (20, 10), (10, 10)]
    assert summary("weighted_average") == [(20, 5), (20, 10), (20, 10)]


def test_unrealized_position_finds_quantity_with_the_largest_loss() -> None:
    # 整体浮盈，但高成本批次仍有亏损可以先实现。
    row = unrealized_position(_open_lots("highest_cost"), Decimal("22"), Decimal("7.20"))

    assert Decimal(row["unrealized_cny"]) == Decimal("720")
    assert Decimal(row["harvest_loss_cny"]) == Decimal("288")
    assert Decimal(row["harvest_quantity"]) == Decimal("5")


def test_unrealized_position_includes_gains_that_must_be_sold_first() -> None:
    row = unrealized_position(_open_lots("fifo"), Decimal("12"), Decimal("7.20"))

    assert Decimal(row["harvest_loss_cny"]) == Decimal("1800")
    assert Decimal(row["harvest_quantity"]) == Decimal("25")
