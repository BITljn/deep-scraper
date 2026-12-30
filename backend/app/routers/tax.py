from __future__ import annotations

import asyncio
import csv
import io
import logging
import re
from datetime import date, datetime, timezone
from decimal import Decimal
from typing import Literal

import httpx
from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.analysis.tax_calculator import (
    FxBook, _dedupe_cashflows, build_tax_report, dividend_flow_kind, dividend_symbol, effective_execution_quantity,
    load_open_lots, unrealized_position,
)
from app.analysis.fx_rates import MANUAL_SOURCE, fetch_and_store_fx_rates, upsert_rate_statement
from app.collectors.tax_collector import TaxCollector
from app.config import get_settings
from app.database import async_session, get_db
from app.longbridge_config import get_longbridge_config
from app.models import CollectJob, TaxCashFlow, TaxExecution, TaxFxRate, TaxOrder, TaxReportSnapshot

router = APIRouter(prefix="/api/tax", tags=["tax"])
logger = logging.getLogger(__name__)


class TaxCollectBody(BaseModel):
    start_year: int | None = None
    end_year: int | None = None
    symbols: list[str] | None = None


class TaxCollectResponse(BaseModel):
    id: int | None = None
    status: str
    job_type: str = "tax"


class FxImportResponse(BaseModel):
    imported: int
    currencies: list[str]


class FxFetchBody(BaseModel):
    start_date: date
    end_date: date
    currencies: list[str] = ["USD", "HKD"]


class FxFetchResponse(BaseModel):
    imported: int
    currencies: list[str]
    by_currency: dict[str, int]
    source: str
    source_url: str


async def _run_tax_collect(body: TaxCollectBody) -> None:
    settings = get_settings()
    now = datetime.now(timezone.utc)
    job = CollectJob(
        job_type="tax",
        status="pending",
        trigger_type="manual",
        started_at=now,
        records_count=0,
    )
    async with async_session() as db:
        db.add(job)
        await db.commit()
        await db.refresh(job)
        try:
            collector = TaxCollector()
            count = await collector.collect_range(
                db=db,
                start_year=body.start_year or settings.LONGBRIDGE_TAX_START_YEAR,
                end_year=body.end_year or now.year,
                symbols=body.symbols or None,
            )
            job.status = "completed"
            job.records_count = count
            job.completed_at = datetime.now(timezone.utc)
            job.error_message = None
        except Exception as exc:
            logger.exception("Tax collect job failed")
            await db.rollback()
            job.status = "failed"
            job.completed_at = datetime.now(timezone.utc)
            job.error_message = str(exc)[:2000]
        await db.commit()


@router.post("/collect", response_model=TaxCollectResponse)
async def collect_tax(body: TaxCollectBody) -> TaxCollectResponse:
    asyncio.create_task(_run_tax_collect(body))
    return TaxCollectResponse(status="pending")


@router.get("/report")
async def get_tax_report(
    year: int = Query(..., ge=2010, le=2100),
    filing_month: int = Query(6, ge=3, le=6),
    db: AsyncSession = Depends(get_db),
) -> dict:
    report = await build_tax_report(db, year=year, filing_month=filing_month)
    stmt = pg_insert(TaxReportSnapshot).values(
        tax_year=year,
        filing_month=filing_month,
        status=report["status"],
        best_scheme_key=report.get("best_scheme_key"),
        report=report,
    )
    stmt = stmt.on_conflict_do_update(
        index_elements=["tax_year", "filing_month"],
        set_={
            "status": stmt.excluded.status,
            "best_scheme_key": stmt.excluded.best_scheme_key,
            "report": stmt.excluded.report,
        },
    )
    await db.execute(stmt)
    await db.commit()
    return report


def _fetch_last_prices(symbols: list[str]) -> dict[str, tuple[Decimal, datetime]]:
    from longbridge.openapi import QuoteContext

    quotes = QuoteContext(get_longbridge_config()).quote(symbols)
    return {
        item.symbol: (Decimal(str(item.last_done)), item.timestamp)
        for item in quotes if item.last_done
    }


@router.get("/unrealized")
async def get_unrealized_positions(db: AsyncSession = Depends(get_db)) -> dict:
    year = datetime.now(timezone.utc).year
    lots_by_method, fx = await load_open_lots(db, year)
    symbols = sorted({symbol for lots in lots_by_method.values() for symbol in lots})
    prices: dict[str, tuple[Decimal, datetime]] = {}
    if symbols:
        try:
            prices = await asyncio.wait_for(asyncio.to_thread(_fetch_last_prices, symbols), timeout=20)
        except Exception as exc:
            logger.exception("Failed to fetch Longbridge quotes for open positions")
            raise HTTPException(status_code=502, detail=f"Longbridge quote request failed: {exc}") from exc
    methods = {}
    missing = set()
    for method, lots_by_symbol in lots_by_method.items():
        rows = []
        for symbol, lots in lots_by_symbol.items():
            rate = fx.rate(lots[0].buy_currency, date(year, 12, 31))
            if symbol not in prices or not rate:
                missing.add(symbol)
                continue
            price, quoted_at = prices[symbol]
            rows.append({
                "symbol": symbol,
                "price": str(price),
                "currency": lots[0].buy_currency,
                "quoted_at": quoted_at.isoformat(),
                **unrealized_position(lots, price, rate),
            })
        methods[method] = rows
    return {"year": year, "methods": methods, "missing_symbols": sorted(missing)}


@router.post("/fx-rates/import", response_model=FxImportResponse)
async def import_fx_rates(
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
) -> FxImportResponse:
    content = await file.read()
    try:
        text = content.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = content.decode("gb18030")
    rows = _parse_fx_rows(text)
    imported = 0
    currencies: set[str] = set()
    for rate_date, currency, cny_rate in rows:
        stmt = pg_insert(TaxFxRate).values(
            rate_date=rate_date,
            currency=currency,
            cny_rate=cny_rate,
            source=file.filename or "upload",
        )
        stmt = stmt.on_conflict_do_update(
            index_elements=["rate_date", "currency"],
            set_={"cny_rate": stmt.excluded.cny_rate, "source": stmt.excluded.source},
        )
        await db.execute(stmt)
        imported += 1
        currencies.add(currency)
    await db.commit()
    return FxImportResponse(imported=imported, currencies=sorted(currencies))


@router.post("/fx-rates/fetch", response_model=FxFetchResponse)
async def fetch_fx_rates(
    body: FxFetchBody,
    db: AsyncSession = Depends(get_db),
) -> FxFetchResponse:
    if body.end_date < body.start_date:
        raise HTTPException(status_code=400, detail="end_date must be on or after start_date")
    try:
        result = await fetch_and_store_fx_rates(
            db,
            start_date=body.start_date,
            end_date=body.end_date,
            currencies=body.currencies,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"FX source request failed: {exc}") from exc
    return FxFetchResponse(**result)


class YearEndFxBody(BaseModel):
    year: int = Field(ge=2010, le=2100)
    currency: Literal["USD", "HKD"]
    cny_rate: Decimal = Field(gt=0, lt=100, decimal_places=8)


@router.put("/fx-rates/year-end")
async def set_year_end_fx_rate(body: YearEndFxBody, db: AsyncSession = Depends(get_db)) -> dict:
    rate_date = date(body.year, 12, 31)
    source = (await db.execute(select(TaxFxRate.source).where(
        TaxFxRate.rate_date == rate_date, TaxFxRate.currency == body.currency,
    ))).scalar_one_or_none()
    if source is not None and source != MANUAL_SOURCE:
        raise HTTPException(status_code=409, detail="Official year-end rate already exists")
    # 手动值要能改自己，所以这里不用带保护条件的 upsert。
    if source is None:
        await db.execute(upsert_rate_statement(rate_date, body.currency, body.cny_rate, MANUAL_SOURCE))
    else:
        await db.execute(update(TaxFxRate).where(
            TaxFxRate.rate_date == rate_date, TaxFxRate.currency == body.currency,
        ).values(cny_rate=body.cny_rate))
    await db.commit()
    return {"rate_date": rate_date, "currency": body.currency, "cny_rate": str(body.cny_rate)}


@router.delete("/fx-rates/year-end")
async def clear_year_end_fx_rate(
    year: int = Query(..., ge=2010, le=2100),
    currency: Literal["USD", "HKD"] = Query(...),
    db: AsyncSession = Depends(get_db),
) -> dict:
    result = await db.execute(delete(TaxFxRate).where(
        TaxFxRate.rate_date == date(year, 12, 31),
        TaxFxRate.currency == currency,
        TaxFxRate.source == MANUAL_SOURCE,
    ))
    await db.commit()
    return {"deleted": result.rowcount}


@router.get("/raw")
async def list_raw_tax_rows(
    kind: str = Query("executions", pattern="^(executions|orders|cashflows|dividends|fx)$"),
    db: AsyncSession = Depends(get_db),
    limit: int = Query(100, ge=1, le=500),
    offset: int = Query(0, ge=0),
    year: int | None = Query(None, ge=2000, le=2100),
    search: str | None = Query(None, max_length=128),
    month: int | None = Query(None, ge=1, le=12),
    side: str | None = Query(None, pattern="^(Buy|Sell)$"),
    trade_time_order: str = Query("desc", pattern="^(asc|desc)$"),
) -> dict:
    start = datetime(year, 1, 1, tzinfo=timezone.utc) if year else None
    end = datetime(year + 1, 1, 1, tzinfo=timezone.utc) if year else None
    search_text = search.strip() if search else ""
    if kind == "executions":
        stmt = select(TaxExecution)
        if start and end:
            stmt = stmt.where(TaxExecution.trade_done_at >= start, TaxExecution.trade_done_at < end)
        if side:
            stmt = stmt.outerjoin(TaxOrder, TaxOrder.order_id == TaxExecution.order_id).where(
                or_(TaxOrder.side == side, TaxExecution.raw["side"].as_string() == side)
            )
        if search_text:
            pattern = f"%{search_text}%"
            stmt = stmt.where(or_(TaxExecution.order_id.ilike(pattern), TaxExecution.trade_id.ilike(pattern)))
        total = await _raw_count(db, stmt)
        trade_time_sort = TaxExecution.trade_done_at.asc() if trade_time_order == "asc" else TaxExecution.trade_done_at.desc()
        rows = (await db.execute(stmt.order_by(trade_time_sort).offset(offset).limit(limit))).scalars().all()
        order_ids = {row.order_id for row in rows}
        orders_by_id = {}
        if order_ids:
            order_rows = (await db.execute(select(TaxOrder).where(TaxOrder.order_id.in_(order_ids)))).scalars().all()
            orders_by_id = {row.order_id: row for row in order_rows}
        return _raw_response(kind, year, limit, offset, total, [_execution_out(row, orders_by_id.get(row.order_id)) for row in rows])
    if kind == "orders":
        stmt = select(TaxOrder).where(
            TaxOrder.executed_quantity > 0,
            TaxOrder.status.notin_(["Canceled", "Expired", "Rejected", "Unknown"]),
        )
        if start and end:
            stmt = stmt.where(TaxOrder.submitted_at >= start, TaxOrder.submitted_at < end)
        if month and year:
            month_start = datetime(year, month, 1, tzinfo=timezone.utc)
            month_end = datetime(year + 1, 1, 1, tzinfo=timezone.utc) if month == 12 else datetime(year, month + 1, 1, tzinfo=timezone.utc)
            stmt = stmt.where(TaxOrder.submitted_at >= month_start, TaxOrder.submitted_at < month_end)
        if side:
            stmt = stmt.where(TaxOrder.side == side)
        if search_text:
            stmt = stmt.where(TaxOrder.order_id.ilike(f"%{search_text}%"))
        total = await _raw_count(db, stmt)
        rows = (await db.execute(stmt.order_by(TaxOrder.submitted_at.desc().nullslast()).offset(offset).limit(limit))).scalars().all()
        order_ids = {row.order_id for row in rows}
        trade_counts = {}
        if order_ids:
            count_rows = (
                await db.execute(
                    select(TaxExecution.order_id, func.count(TaxExecution.trade_id))
                    .where(TaxExecution.order_id.in_(order_ids))
                    .group_by(TaxExecution.order_id)
                )
            ).all()
            trade_counts = {order_id: int(count) for order_id, count in count_rows}
        return _raw_response(kind, year, limit, offset, total, [_order_out(row, trade_counts.get(row.order_id, 0)) for row in rows])
    if kind == "cashflows":
        stmt = select(TaxCashFlow)
        if start and end:
            stmt = stmt.where(TaxCashFlow.business_time >= start, TaxCashFlow.business_time < end)
        if search_text:
            pattern = f"%{search_text}%"
            stmt = stmt.where(or_(TaxCashFlow.description.ilike(pattern), TaxCashFlow.transaction_flow_name.ilike(pattern)))
        total = await _raw_count(db, stmt)
        rows = (await db.execute(stmt.order_by(TaxCashFlow.business_time.desc()).offset(offset).limit(limit))).scalars().all()
        return _raw_response(kind, year, limit, offset, total, [_cashflow_out(row) for row in rows])
    if kind == "dividends":
        stmt = select(TaxCashFlow)
        if start and end:
            stmt = stmt.where(TaxCashFlow.business_time >= start, TaxCashFlow.business_time < end)
        if search_text:
            pattern = f"%{search_text}%"
            stmt = stmt.where(or_(TaxCashFlow.description.ilike(pattern), TaxCashFlow.transaction_flow_name.ilike(pattern)))
        cashflows = _dedupe_cashflows((await db.execute(stmt.order_by(TaxCashFlow.business_time.desc()))).scalars().all())
        fx_rows = (await db.execute(select(TaxFxRate))).scalars().all()
        rows = _dividend_raw_rows(cashflows, FxBook(list(fx_rows)), date(year, 12, 31) if year else date.today())
        total = len(rows)
        return _raw_response(kind, year, limit, offset, total, rows[offset : offset + limit])
    stmt = select(TaxFxRate)
    if year:
        stmt = stmt.where(TaxFxRate.rate_date >= date(year, 1, 1), TaxFxRate.rate_date < date(year + 1, 1, 1))
    total = await _raw_count(db, stmt)
    rows = (await db.execute(stmt.order_by(TaxFxRate.rate_date.desc(), TaxFxRate.currency).offset(offset).limit(limit))).scalars().all()
    return _raw_response(kind, year, limit, offset, total, [_fx_out(row) for row in rows])


async def _raw_count(db: AsyncSession, stmt) -> int:
    return int((await db.execute(select(func.count()).select_from(stmt.subquery()))).scalar_one())


def _raw_response(kind: str, year: int | None, limit: int, offset: int, total: int, items: list[dict]) -> dict:
    return {
        "kind": kind,
        "year": year,
        "limit": limit,
        "offset": offset,
        "total": total,
        "items": items,
    }


def _parse_fx_rows(text: str) -> list[tuple[date, str, Decimal]]:
    parsed: list[tuple[date, str, Decimal]] = []
    reader = csv.reader(io.StringIO(text))
    header: list[str] | None = None
    for raw_row in reader:
        row = [cell.strip() for cell in raw_row if cell.strip()]
        if not row:
            continue
        if header is None and any(token in ",".join(row).lower() for token in ["date", "日期", "美元", "港元", "currency"]):
            header = row
            continue
        parsed.extend(_parse_fx_csv_row(row, header))
    if not parsed:
        parsed.extend(_parse_fx_text(text))
    return parsed


def _parse_fx_csv_row(row: list[str], header: list[str] | None) -> list[tuple[date, str, Decimal]]:
    row_date = _find_date(row)
    if row_date is None:
        return []
    if header and len(header) == len(row):
        out = []
        for name, value in zip(header, row, strict=False):
            currency = _currency_from_label(name)
            if currency:
                rate = _rate_from_text(value)
                if rate is not None:
                    out.append((row_date, currency, rate))
        if out:
            return out
    if len(row) >= 3:
        currency = _currency_from_label(row[1])
        rate = _rate_from_text(row[2])
        if currency and rate is not None:
            return [(row_date, currency, rate)]
    return []


def _parse_fx_text(text: str) -> list[tuple[date, str, Decimal]]:
    out = []
    for line in text.splitlines():
        row_date = _find_date([line])
        if row_date is None:
            continue
        for currency, pattern in {
            "USD": r"(?:1美元|美元).*?([0-9]+(?:\.[0-9]+)?)",
            "HKD": r"(?:1港元|港元).*?([0-9]+(?:\.[0-9]+)?)",
        }.items():
            match = re.search(pattern, line)
            if match:
                out.append((row_date, currency, Decimal(match.group(1))))
    return out


def _find_date(row: list[str]) -> date | None:
    joined = " ".join(row)
    match = re.search(r"(20\d{2}|19\d{2})[-/年.]?(\d{1,2})[-/月.]?(\d{1,2})", joined)
    if not match:
        return None
    return date(int(match.group(1)), int(match.group(2)), int(match.group(3)))


def _currency_from_label(label: str) -> str | None:
    upper = label.upper()
    if "USD" in upper or "美元" in label:
        return "USD"
    if "HKD" in upper or "港元" in label:
        return "HKD"
    if "CNY" in upper or "人民币" in label:
        return "CNY"
    return None


def _rate_from_text(value: str) -> Decimal | None:
    match = re.search(r"-?[0-9]+(?:\.[0-9]+)?", value)
    if not match:
        return None
    rate = Decimal(match.group(0))
    if rate > 100:
        rate = rate / Decimal("100")
    return rate


def _execution_out(row: TaxExecution, order: TaxOrder | None = None) -> dict:
    currency = order.currency if order else (row.raw or {}).get("currency")
    return {
        "order_id": row.order_id,
        "trade_id": row.trade_id,
        "symbol": row.symbol,
        "side": order.side if order else (row.raw or {}).get("side"),
        "trade_done_at": row.trade_done_at,
        "price": row.price,
        "quantity": row.quantity,
        "total_amount": row.price * effective_execution_quantity(row),
        "currency": currency,
    }


def _order_out(row: TaxOrder, trade_count: int = 0) -> dict:
    return {
        "order_id": row.order_id,
        "symbol": row.symbol,
        "side": row.side,
        "status": row.status,
        "currency": row.currency,
        "executed_price": row.executed_price,
        "executed_quantity": row.executed_quantity,
        "trade_count": trade_count,
        "submitted_at": row.submitted_at,
        "updated_at": row.updated_at,
    }


def _cashflow_out(row: TaxCashFlow) -> dict:
    return {
        "transaction_flow_name": row.transaction_flow_name,
        "direction": row.direction,
        "business_type": row.business_type,
        "balance": row.balance,
        "currency": row.currency,
        "business_time": row.business_time,
        "symbol": row.symbol,
        "description": row.description,
    }


def _dividend_raw_rows(cashflows: list[TaxCashFlow], fx: FxBook, tax_rate_date: date) -> list[dict]:
    rows = []
    for row in _dedupe_cashflows(cashflows):
        kind = dividend_flow_kind(row)
        if kind is None:
            continue
        amount = Decimal(str(row.balance))
        amount_cny = abs(amount) * fx.rate(row.currency, tax_rate_date)
        rows.append(
            {
                "business_time": row.business_time,
                "symbol": dividend_symbol(row),
                "kind": kind,
                "amount": str(amount),
                "currency": row.currency,
                "cny_amount": str(amount_cny.quantize(Decimal("0.01"))),
                "transaction_flow_name": row.transaction_flow_name,
                "description": row.description,
            }
        )
    rows.sort(key=lambda item: item["business_time"], reverse=True)
    return rows


def _fx_out(row: TaxFxRate) -> dict:
    return {
        "rate_date": row.rate_date,
        "currency": row.currency,
        "cny_rate": row.cny_rate,
        "source": row.source,
    }
