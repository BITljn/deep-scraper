from __future__ import annotations

from datetime import date
from decimal import Decimal

import pytest
from pydantic import ValidationError
from sqlalchemy.dialects import postgresql

from app.analysis.fx_rates import MANUAL_SOURCE, upsert_rate_statement
from app.routers.tax import YearEndFxBody


def test_fetched_rate_does_not_overwrite_manual_rate() -> None:
    statement = upsert_rate_statement(date(2026, 12, 31), "USD", Decimal("7.01"), "chinamoney")
    compiled = statement.compile(dialect=postgresql.dialect())

    assert "WHERE tax_fx_rates.source !=" in str(compiled)
    assert MANUAL_SOURCE in compiled.params.values()


@pytest.mark.parametrize("rate", ["0", "-7", "100"])
def test_manual_rate_rejects_out_of_range_value(rate: str) -> None:
    with pytest.raises(ValidationError):
        YearEndFxBody(year=2026, currency="USD", cny_rate=rate)
