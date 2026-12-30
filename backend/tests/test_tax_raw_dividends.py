from datetime import date, datetime, timezone
from decimal import Decimal

from app.analysis.tax_calculator import FxBook, _calculate_dividends, _dedupe_cashflows
from app.models import TaxCashFlow, TaxFxRate
from app.routers.tax import _dividend_raw_rows


def _fx() -> FxBook:
    return FxBook([TaxFxRate(rate_date=date(2025, 12, 31), currency="USD", cny_rate=Decimal("7.03"))])


def test_dividend_raw_rows_dedupes_and_classifies_income_and_tax() -> None:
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

    rows = _dividend_raw_rows(flows, _fx(), date(2025, 12, 31))

    assert [row["kind"] for row in rows] == ["tax", "income", "income"]
    assert [row["symbol"] for row in rows] == ["NVDA.US", "TSM", "NVDA.US"]
    assert [row["amount"] for row in rows] == ["-0.10", "32.12", "1.00"]
    assert [row["cny_amount"] for row in rows] == ["0.70", "225.80", "7.03"]


def test_dividends_preserve_native_gross_withheld_and_net() -> None:
    paid_at = datetime(2025, 12, 22, tzinfo=timezone.utc)
    flows = [
        TaxCashFlow(
            transaction_flow_name="Cash Dividend", balance=Decimal("546.78"), currency="USD",
            business_time=paid_at, description="EWY.US Cash Dividend: Held:34",
        ),
        TaxCashFlow(
            transaction_flow_name="CO Other FEE", balance=Decimal("-20.34"), currency="USD",
            business_time=paid_at, description="EWY.US Cash Dividend Withholding Tax/Dividend Fee",
        ),
    ]
    result = _calculate_dividends(_dedupe_cashflows(flows + flows), _fx(), date(2025, 12, 31))
    assert result["cash_by_currency"] == {"USD": {"gross": "546.78", "withheld": "20.34", "net": "526.44"}}
    assert list(result["dividend_income_by_country"]) == ["US"]
    assert result["by_symbol"] == [{
        "symbol": "EWY.US", "gross_cny": "3843.86", "withheld_cny": "142.99", "net_cny": "3700.87",
    }]
    missing_fx = _calculate_dividends(flows, FxBook([]), date(2025, 12, 31))
    assert missing_fx["by_symbol"] == [{
        "symbol": "EWY.US", "gross_cny": None, "withheld_cny": None, "net_cny": None,
    }]
