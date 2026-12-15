#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Money-Pro 本地记账面板服务

- 读取/写回项目根目录的 ledger.csv（唯一数据源）
- 提供总览统计、流水筛选/编辑、账单目录扫描与导入 API
- 仅监听 127.0.0.1，数据不出本机

启动：python server.py  （或双击 启动记账面板.bat）
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import http.client
import io
import json
import os
import re
import shutil
import sys
import threading
import time
import urllib.parse
import webbrowser
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BASE = Path(__file__).resolve().parent.parent
WEB = Path(__file__).resolve().parent
STATIC = WEB / "static"
DATA_DIR = WEB / "data"
BACKUP_DIR = WEB / "backups"
LEDGER = BASE / "ledger.csv"
REGISTRY = DATA_DIR / "imported_files.json"

FIELDS = ["日期", "类别", "子类别", "金额", "收支类型", "支付方式", "记录人", "备注", "来源"]
DEFAULT_PERSONS = ["李湘云", "粟嘉明"]
INCOME_CATEGORY = "收入"
FALLBACK_CATEGORIES = {
    "车": ["过路费", "能源费用", "停车费", "车贷月供", "保险", "车载用品购物", "洗车美容", "保养维修"],
    "宠物": ["主粮零食", "玩具", "医疗与洗护"],
    "日常生活": ["餐饮", "购物", "医疗", "月供", "其他"],
    INCOME_CATEGORY: ["工资", "奖金", "兼职", "理财收益", "红包", "其他"],
}
TRANSFER_RE = re.compile(r"小荷包|转账|提现|信用卡还款|花呗还款")
LOCK = threading.RLock()


# ----------------------------------------------------------------------------
# 基础配置
# ----------------------------------------------------------------------------

def _load_yaml(path: Path):
    try:
        import yaml  # type: ignore
    except Exception:
        return None
    try:
        with open(path, "r", encoding="utf-8") as f:
            return yaml.safe_load(f)
    except Exception:
        return None


def load_meta_config():
    persons = list(DEFAULT_PERSONS)
    cfg = _load_yaml(BASE / "config.yaml")
    if isinstance(cfg, dict) and cfg.get("persons"):
        persons = [str(p) for p in cfg["persons"]]
    categories = {}
    cat_cfg = _load_yaml(BASE / "categories.yaml")
    if isinstance(cat_cfg, dict) and isinstance(cat_cfg.get("categories"), dict):
        for cat, subs in cat_cfg["categories"].items():
            categories[str(cat)] = [str(s) for s in (subs or [])]
    if not categories:
        categories = {k: list(v) for k, v in FALLBACK_CATEGORIES.items()}
    categories.setdefault(INCOME_CATEGORY, list(FALLBACK_CATEGORIES[INCOME_CATEGORY]))
    keywords = {}
    if isinstance(cat_cfg, dict) and isinstance(cat_cfg.get("keywords"), dict):
        keywords = {str(k): [str(x) for x in (v or [])] for k, v in cat_cfg["keywords"].items()}
    return persons, categories, keywords


PERSONS, CATEGORIES, KEYWORDS = load_meta_config()


def category_order():
    cats = [c for c in CATEGORIES if c != INCOME_CATEGORY]
    return cats + [INCOME_CATEGORY]


CATEGORY_ORDER = category_order()


# ----------------------------------------------------------------------------
# 账本读写
# ----------------------------------------------------------------------------

def ensure_dirs():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    STATIC.mkdir(parents=True, exist_ok=True)


def read_ledger():
    """读取 ledger.csv，返回带内部索引 _row 的记录列表。"""
    ensure_dirs()
    if not LEDGER.exists():
        return []
    rows = []
    with open(LEDGER, "r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        for idx, raw in enumerate(reader):
            if not any((raw.get(k) or "").strip() for k in FIELDS):
                continue
            rec = {k: (raw.get(k) or "").strip() for k in FIELDS}
            rec["_row"] = len(rows)
            rec["_amount"] = parse_amount(rec["金额"])
            rec["_date"] = parse_date(rec["日期"])
            rec["_transfer"] = bool(TRANSFER_RE.search(rec.get("备注", "")))
            rows.append(rec)
    return rows


def backup_ledger():
    ensure_dirs()
    if not LEDGER.exists():
        return None
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    target = BACKUP_DIR / f"ledger-{stamp}.csv"
    shutil.copy2(LEDGER, target)
    backups = sorted(BACKUP_DIR.glob("ledger-*.csv"))
    for old in backups[:-50]:
        try:
            old.unlink()
        except OSError:
            pass
    return target


def write_ledger(rows):
    """原子写回，保持 UTF-8 BOM 与 CRLF。rows 为不含 _ 字段的字典列表。"""
    ensure_dirs()
    tmp = LEDGER.with_suffix(".csv.tmp")
    with open(tmp, "w", encoding="utf-8-sig", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=FIELDS, extrasaction="ignore", lineterminator="\r\n")
        writer.writeheader()
        for rec in rows:
            out = {k: rec.get(k, "") for k in FIELDS}
            out["金额"] = normalize_amount(out["金额"])
            writer.writerow(out)
    os.replace(tmp, LEDGER)


def parse_amount(value):
    if value is None:
        return 0.0
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).replace("¥", "").replace("￥", "").replace(",", "").replace("\t", "").strip()
    try:
        return float(text or 0)
    except ValueError:
        return 0.0


def normalize_amount(value):
    try:
        num = round(float(str(value).replace("¥", "").replace(",", "").strip()), 2)
    except (TypeError, ValueError):
        return "0.00"
    return f"{num:.2f}"


def parse_date(value):
    text = str(value or "").strip()[:10]
    for fmt in ("%Y-%m-%d", "%Y/%m/%d", "%Y.%m.%d"):
        try:
            return datetime.strptime(text, fmt).date()
        except ValueError:
            continue
    return None


def parse_year_param(value, default=None):
    """把查询参数里的年份收敛为合法整数，非法值直接报 400。"""
    if value in (None, ""):
        return default
    try:
        year = int(value)
    except (TypeError, ValueError):
        raise ValueError("年份格式不正确")
    if year < 1900 or year > 2100:
        raise ValueError("年份超出支持范围")
    return year


def parse_month_param(value, default=0):
    """0 表示全年，1-12 表示单月。"""
    if value in (None, ""):
        return default
    try:
        month = int(value)
    except (TypeError, ValueError):
        raise ValueError("月份格式不正确")
    if month < 0 or month > 12:
        raise ValueError("月份应在 0-12 之间")
    return month


def record_year(rec):
    return rec["_date"].year if rec["_date"] else 0


def record_month(rec):
    return rec["_date"].month if rec["_date"] else 0


# ----------------------------------------------------------------------------
# 汇总
# ----------------------------------------------------------------------------

def filter_records(records, year=None, month=None, person=None, category=None,
                   direction=None, query=None, exclude_transfer=False, day=None, amount=None):
    out = []
    q = (query or "").strip().lower()
    year_no = parse_year_param(year)
    month_no = parse_month_param(month, 0)
    for rec in records:
        if year_no is not None and record_year(rec) != year_no:
            continue
        if month_no and record_month(rec) != month_no:
            continue
        if day and rec["日期"] != day:
            continue
        if amount not in (None, "") and abs(rec["_amount"] - parse_amount(amount)) > 0.005:
            continue
        if person and rec["记录人"] != person:
            continue
        if category and rec["类别"] != category:
            continue
        if direction and rec["收支类型"] != direction:
            continue
        if exclude_transfer and rec["_transfer"]:
            continue
        if q:
            hay = " ".join([rec["备注"], rec["类别"], rec["子类别"], rec["记录人"], rec["支付方式"]]).lower()
            if q not in hay:
                continue
        out.append(rec)
    return out


def sum_by(records, direction):
    return round(sum(r["_amount"] for r in records if r["收支类型"] == direction), 2)


def day_count(year, month):
    today = date.today()
    if month:
        last = (date(year, month, 1) + timedelta(days=32)).replace(day=1) - timedelta(days=1)
        if year == today.year and month == today.month:
            return today.day
        return last.day
    if year == today.year:
        return (today - date(year, 1, 1)).days + 1
    if year > today.year:
        return 1
    return 366 if (year % 4 == 0 and (year % 100 != 0 or year % 400 == 0)) else 365


def merchant_name(note):
    text = (note or "").strip()
    text = re.sub(r"^收款方备注[:：]?", "", text)
    text = re.sub(r"^转账备注[:：]?", "", text)
    text = re.split(r"[-—|·/，,（(]", text)[0].strip()
    return (text or "未备注")[:18]


def dashboard_payload(records, year, month, person, exclude_transfer):
    year_no = parse_year_param(year)
    month_no = parse_month_param(month, 0)
    year_rows = filter_records(records, year=year_no, person=person, exclude_transfer=exclude_transfer)
    period = filter_records(year_rows, month=month_no or None)
    expense = sum_by(period, "支出")
    income = sum_by(period, "收入")
    count = len(period)
    days = day_count(year_no, month_no)
    avg_day = round(expense / max(days, 1), 2)

    # 环比
    prev_expense = 0.0
    if month_no:
        pm, py = (month_no - 1, year_no) if month_no > 1 else (12, year_no - 1)
        prev_expense = sum_by(filter_records(records, year=py, month=pm, person=person,
                                             exclude_transfer=exclude_transfer), "支出")
    else:
        prev_expense = sum_by(filter_records(records, year=year_no - 1, person=person,
                                             exclude_transfer=exclude_transfer), "支出")
    delta = round((expense - prev_expense) / prev_expense * 100, 1) if prev_expense > 0 else None

    # 12 个月趋势
    trend = {"months": [f"{m}月" for m in range(1, 13)], "expense": [], "income": []}
    for m in range(1, 13):
        rows = [r for r in year_rows if record_month(r) == m]
        trend["expense"].append(sum_by(rows, "支出"))
        trend["income"].append(sum_by(rows, "收入"))

    # 分类（仅支出）
    cat_rows = [r for r in period if r["收支类型"] == "支出"]
    grouped = defaultdict(lambda: {"amount": 0.0, "count": 0, "subs": defaultdict(float)})
    for r in cat_rows:
        item = grouped[r["类别"] or "未分类"]
        item["amount"] += r["_amount"]
        item["count"] += 1
        item["subs"][r["子类别"] or "未分类"] += r["_amount"]
    categories = []
    for name, item in grouped.items():
        categories.append({
            "name": name,
            "amount": round(item["amount"], 2),
            "count": item["count"],
            "ratio": round(item["amount"] / expense * 100, 1) if expense else 0,
            "subs": [{"name": k, "amount": round(v, 2)} for k, v in
                     sorted(item["subs"].items(), key=lambda x: -x[1])[:4]],
        })
    categories.sort(key=lambda x: -x["amount"])

    # 人
    persons = []
    for p in PERSONS:
        rows = [r for r in period if r["记录人"] == p]
        persons.append({
            "name": p,
            "expense": sum_by(rows, "支出"),
            "income": sum_by(rows, "收入"),
            "count": len(rows),
        })

    # 支付方式
    pay = defaultdict(float)
    for r in cat_rows:
        pay[r["支付方式"] or "其他"] += r["_amount"]
    payments = [{"name": k, "amount": round(v, 2)} for k, v in sorted(pay.items(), key=lambda x: -x[1])]

    # 商户
    merchants = defaultdict(lambda: {"amount": 0.0, "count": 0})
    for r in cat_rows:
        name = merchant_name(r["备注"])
        merchants[name]["amount"] += r["_amount"]
        merchants[name]["count"] += 1
    top_merchants = [{"name": k, "amount": round(v["amount"], 2), "count": v["count"]}
                     for k, v in sorted(merchants.items(), key=lambda x: -x[1]["amount"])[:8]]

    # 最近流水
    recent = sorted(period, key=lambda x: (x["_date"] or date.min, x["_row"]), reverse=True)[:8]
    recent_out = [public_record(r) for r in recent]

    # 每日支出：未选月份时取该年最后一个有数据的月份
    daily_month = month_no if month_no else max([record_month(r) for r in year_rows] or [0])
    daily = {"month": daily_month, "days": [], "amount": []}
    if daily_month:
        days_in_month = day_count(year_no, daily_month)
        by_day = defaultdict(float)
        for r in year_rows:
            if record_month(r) == daily_month and r["收支类型"] == "支出":
                by_day[r["_date"].day] += r["_amount"]
        daily["days"] = list(range(1, days_in_month + 1))
        daily["amount"] = [round(by_day.get(d, 0), 2) for d in daily["days"]]

    # 数据体检（与当前筛选范围一致）
    other_amount = sum(r["_amount"] for r in cat_rows if r["子类别"] == "其他")
    scope_rows = filter_records(records, year=year, month=month or None, person=person)
    transfer_amount = sum(r["_amount"] for r in scope_rows
                          if r["收支类型"] == "支出" and r["_transfer"])
    keys = Counter((r["日期"], normalize_amount(r["金额"]), r["收支类型"], r["记录人"], r["备注"][:24])
                   for r in scope_rows)
    dup_groups = sum(1 for v in keys.values() if v > 1)
    dup_extra = sum(v - 1 for v in keys.values() if v > 1)
    quality = {
        "other_amount": round(other_amount, 2),
        "other_ratio": round(other_amount / expense * 100, 1) if expense else 0,
        "transfer_amount": round(transfer_amount, 2),
        "dup_groups": dup_groups,
        "dup_extra": dup_extra,
        "row_count": len(records),
    }

    return {
        "period": {"year": year_no, "month": month_no,
                   "person": person or "", "exclude_transfer": bool(exclude_transfer)},
        "kpi": {
            "expense": expense, "income": income, "net": round(income - expense, 2),
            "count": count, "avg_day": avg_day, "prev_expense": prev_expense, "delta": delta,
        },
        "trend": trend,
        "categories": categories,
        "persons": persons,
        "payments": payments,
        "top_merchants": top_merchants,
        "recent": recent_out,
        "daily": daily,
        "quality": quality,
    }


def public_record(rec):
    return {
        "_row": rec["_row"],
        "日期": rec["日期"], "类别": rec["类别"], "子类别": rec["子类别"],
        "金额": rec["_amount"], "收支类型": rec["收支类型"], "支付方式": rec["支付方式"],
        "记录人": rec["记录人"], "备注": rec["备注"], "来源": rec["来源"],
        "transfer": rec["_transfer"],
    }


def expected_record_mismatch(rec, expected):
    """前端编辑/删除时带上原记录指纹，防止行号在其它页面操作后错位。"""
    if not isinstance(expected, dict) or not expected:
        return False
    if "date" in expected and str(expected.get("date") or "") != rec["日期"]:
        return True
    if "amount" in expected and abs(parse_amount(expected.get("amount")) - rec["_amount"]) > 0.005:
        return True
    if "direction" in expected and str(expected.get("direction") or "") != rec["收支类型"]:
        return True
    if "person" in expected and str(expected.get("person") or "") != rec["记录人"]:
        return True
    if "note" in expected and str(expected.get("note") or "") != rec["备注"]:
        return True
    return False


def transactions_payload(records, params):
    year = params.get("year", [""])[0]
    month = params.get("month", [""])[0]
    person = params.get("person", [""])[0]
    category = params.get("category", [""])[0]
    direction = params.get("direction", [""])[0]
    query = params.get("q", [""])[0]
    day = params.get("date", [""])[0]
    amount = params.get("amount", [""])[0]
    include_transfer = params.get("include_transfer", ["0"])[0] == "1"
    exclude = params.get("exclude_transfer", ["0"])[0] == "1" and not include_transfer
    sort = params.get("sort", ["date_desc"])[0]
    try:
        page = max(int(params.get("page", ["1"])[0]), 1)
    except ValueError:
        page = 1
    try:
        size = min(max(int(params.get("page_size", ["20"])[0]), 5), 200)
    except ValueError:
        size = 20

    rows = filter_records(records, year=year or None, month=month or None, person=person or None,
                          category=category or None, direction=direction or None,
                          query=query, exclude_transfer=exclude, day=day or None,
                          amount=amount or None)
    if sort == "date_asc":
        rows.sort(key=lambda x: (x["_date"] or date.min, x["_row"]))
    elif sort == "amount_desc":
        rows.sort(key=lambda x: -x["_amount"])
    elif sort == "amount_asc":
        rows.sort(key=lambda x: x["_amount"])
    else:
        rows.sort(key=lambda x: (x["_date"] or date.min, x["_row"]), reverse=True)

    total = len(rows)
    pages = max((total + size - 1) // size, 1)
    page = min(page, pages)
    start = (page - 1) * size
    items = [public_record(r) for r in rows[start:start + size]]
    return {
        "items": items, "total": total, "page": page, "page_size": size,
        "pages": pages,
        "sum_expense": sum_by(rows, "支出"), "sum_income": sum_by(rows, "收入"),
    }


def duplicates_payload(records, params):
    year = params.get("year", [""])[0]
    month = params.get("month", [""])[0]
    person = params.get("person", [""])[0]
    rows = filter_records(records, year=year or None, month=month or None, person=person or None)
    groups = defaultdict(list)
    for rec in rows:
        key = (rec["日期"], normalize_amount(rec["金额"]), rec["收支类型"],
               rec["记录人"], rec["备注"][:24])
        groups[key].append(rec)

    out = []
    for (day, amount, direction, who, note), items in groups.items():
        if len(items) < 2:
            continue
        items.sort(key=lambda r: r["_row"])
        out.append({
            "date": day,
            "amount": round(parse_amount(amount), 2),
            "direction": direction,
            "person": who,
            "note": items[0]["备注"],
            "count": len(items),
            "rows": [public_record(r) for r in items],
        })
    out.sort(key=lambda g: (g["date"], -g["amount"], g["note"]), reverse=True)
    return {
        "groups": out[:200],
        "total_groups": len(out),
        "extra": sum(g["count"] - 1 for g in out),
        "rule": "日期 + 金额 + 收支 + 记录人 + 备注前 24 字相同",
    }


def dedupe_records(records):
    """按与数据体检一致的指纹去重，保留首次出现的一条。"""
    seen = set()
    out = []
    dropped = 0
    for rec in records:
        key = (rec["日期"], normalize_amount(rec["金额"]), rec["收支类型"],
               rec["记录人"], rec["备注"][:24])
        if key in seen:
            dropped += 1
            continue
        seen.add(key)
        out.append(rec)
    return out, dropped


def playback_payload(records, params):
    year = params.get("year", [""])[0]
    month = params.get("month", ["0"])[0]
    person = params.get("person", [""])[0]
    exclude = params.get("exclude_transfer", ["1"])[0] == "1"
    dedupe = params.get("dedupe", ["1"])[0] != "0"
    year_no = parse_year_param(year, date.today().year)
    month_no = parse_month_param(month, 0)

    scope = filter_records(records, year=year_no, month=month_no or None,
                           person=person or None, exclude_transfer=exclude)
    dropped = 0
    if dedupe:
        scope, dropped = dedupe_records(scope)

    if not scope:
        return {
            "ok": True, "frames": [], "mode": "day" if month_no else "month",
            "period": f"{year_no}年{month_no}月" if month_no else f"{year_no}年",
            "dedupe": dedupe, "dropped": dropped,
            "exclude_transfer": exclude, "message": "当前筛选范围没有数据",
        }

    if month_no:
        days = (date(year_no + (1 if month_no == 12 else 0),
                     (month_no % 12) + 1, 1) - timedelta(days=1)).day
        definitions = [(day, f"{month_no}月{day}日", f"{year_no}-{month_no:02d}-{day:02d}")
                       for day in range(1, days + 1)]
        mode = "day"
        period = f"{year_no}年{month_no}月"
        buckets = {day: [] for day in range(1, days + 1)}
        for rec in scope:
            if rec["_date"]:
                buckets.setdefault(rec["_date"].day, []).append(rec)
    else:
        latest_month = max((rec["_date"].month for rec in scope if rec["_date"]), default=0)
        if latest_month <= 0:
            return {"ok": True, "frames": [], "mode": "month", "period": f"{year_no}年",
                    "dedupe": dedupe, "dropped": dropped, "exclude_transfer": exclude,
                    "message": "当前筛选范围没有有效日期"}
        definitions = [(m, f"{m}月", f"{year_no}-{m:02d}") for m in range(1, latest_month + 1)]
        mode = "month"
        period = f"{year_no}年1–{latest_month}月" if latest_month < 12 else f"{year_no}年"
        buckets = {m: [] for m in range(1, latest_month + 1)}
        for rec in scope:
            if rec["_date"]:
                buckets.setdefault(rec["_date"].month, []).append(rec)

    category_names = sorted({rec["类别"] for rec in scope if rec["收支类型"] == "支出"})
    category_total = defaultdict(float)
    category_count = defaultdict(int)
    cumulative_expense = 0.0
    cumulative_income = 0.0
    cumulative_count = 0
    frames = []

    for key, label, date_key in definitions:
        day_rows = buckets.get(key, [])
        daily_expense = sum(rec["_amount"] for rec in day_rows if rec["收支类型"] == "支出")
        daily_income = sum(rec["_amount"] for rec in day_rows if rec["收支类型"] == "收入")
        for rec in day_rows:
            if rec["收支类型"] == "支出":
                category_total[rec["类别"]] += rec["_amount"]
                category_count[rec["类别"]] += 1
        cumulative_expense += daily_expense
        cumulative_income += daily_income
        cumulative_count += len(day_rows)
        categories = sorted(
            ({"name": name, "amount": round(category_total.get(name, 0), 2),
              "count": category_count.get(name, 0)}
             for name in category_names),
            key=lambda item: item["amount"], reverse=True,
        )
        frames.append({
            "label": label,
            "date": date_key,
            "daily_expense": round(daily_expense, 2),
            "daily_income": round(daily_income, 2),
            "daily_count": len(day_rows),
            "expense": round(cumulative_expense, 2),
            "income": round(cumulative_income, 2),
            "count": cumulative_count,
            "categories": categories,
        })

    return {
        "ok": True,
        "mode": mode,
        "period": period,
        "dedupe": dedupe,
        "dropped": dropped,
        "exclude_transfer": exclude,
        "rows": len(scope),
        "total_expense": round(cumulative_expense, 2),
        "total_income": round(cumulative_income, 2),
        "frames": frames,
    }


# ----------------------------------------------------------------------------
# 账单解析
# ----------------------------------------------------------------------------

class BillError(Exception):
    pass


def _cell(row, idx):
    if idx is None or idx >= len(row):
        return ""
    value = row[idx]
    return "" if value is None else value


def _find_header(rows, required):
    for i, row in enumerate(rows[:60]):
        values = [str(c).strip() if c is not None else "" for c in row]
        if all(req in values for req in required):
            return i, values
    return None, None


def _normalize_payment(method):
    text = str(method or "")
    if "微信" in text or "零钱" in text:
        return "微信"
    if "支付宝" in text or "余额宝" in text or "花呗" in text:
        return "支付宝"
    if "信用卡" in text:
        return "信用卡"
    if "银行卡" in text or "储蓄卡" in text:
        return "银行卡"
    return "其他"


def _note(product, counterparty):
    text = str(product or "").strip() or str(counterparty or "").strip()
    return text[:50]


def parse_wechat(path: Path):
    try:
        import openpyxl  # type: ignore
    except Exception as exc:
        raise BillError("缺少 openpyxl，无法读取微信 .xlsx 账单") from exc
    try:
        wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    except Exception as exc:
        raise BillError(f"无法打开 Excel：{exc}") from exc
    try:
        ws = wb.active
        rows = [list(r) for r in ws.iter_rows(values_only=True)]
    finally:
        wb.close()
    header_idx, header = _find_header(rows, ["交易时间", "收/支", "金额(元)"])
    if header_idx is None:
        raise BillError("未找到微信账单表头（交易时间/收/支/金额）")
    idx = {name: i for i, name in enumerate(header) if name}

    def col(name, *fallbacks):
        if name in idx:
            return idx[name]
        for fb in fallbacks:
            if fb in idx:
                return idx[fb]
        return None

    c_time = col("交易时间")
    c_type = col("交易类型")
    c_party = col("交易对方")
    c_product = col("商品")
    c_dir = col("收/支")
    c_amount = col("金额(元)", "金额")
    c_pay = col("支付方式")
    c_status = col("当前状态", "交易状态")
    c_order = col("交易单号")

    records = []
    for row in rows[header_idx + 1:]:
        if not row or not str(_cell(row, c_time)).strip():
            continue
        status = str(_cell(row, c_status)).strip()
        direction = str(_cell(row, c_dir)).strip()
        if direction not in ("支出", "收入"):
            continue
        if any(word in status for word in ("退款", "退还", "失败", "撤销", "关闭")):
            continue
        if status in ("充值完成", "提现已到账"):
            continue
        raw_time = _cell(row, c_time)
        if isinstance(raw_time, datetime):
            date_str = raw_time.strftime("%Y-%m-%d")
        else:
            d = parse_date(raw_time)
            if not d:
                continue
            date_str = d.isoformat()
        amount = parse_amount(_cell(row, c_amount))
        if amount <= 0:
            continue
        product = _cell(row, c_product)
        party = _cell(row, c_party)
        trans_type = _cell(row, c_type)
        category, subcategory = infer_category(party, product, trans_type)
        records.append({
            "日期": date_str,
            "类别": INCOME_CATEGORY if direction == "收入" else category,
            "子类别": INCOME_CATEGORY if direction == "收入" else subcategory,
            "金额": amount,
            "收支类型": direction,
            "支付方式": _normalize_payment(_cell(row, c_pay)),
            "备注": _note(product, party),
            "来源": "微信导入",
            "_order": str(_cell(row, c_order) or "").strip(),
        })
    return records


def decode_text(path: Path):
    raw = path.read_bytes()
    for enc in ("utf-8-sig", "gb18030", "gbk", "utf-16"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    raise BillError("无法识别文件编码")


def parse_alipay(path: Path):
    text = decode_text(path)
    lines = text.splitlines()
    header_idx, header = None, None
    for i, line in enumerate(lines[:80]):
        if "交易时间" in line and "收/支" in line:
            header_idx = i
            header = [h.strip() for h in next(csv.reader([line]))]
            break
    if header_idx is None:
        raise BillError("未找到支付宝账单表头（交易时间/收/支）")
    idx = {name: i for i, name in enumerate(header) if name}

    def col(name, *fallbacks):
        if name in idx:
            return idx[name]
        for fb in fallbacks:
            if fb in idx:
                return idx[fb]
        return None

    c_time = col("交易时间")
    c_party = col("交易对方")
    c_product = col("商品说明")
    c_dir = col("收/支")
    c_amount = col("金额")
    c_pay = col("收/付款方式", "付款方式")
    c_status = col("交易状态")
    c_order = col("交易订单号")
    c_category = col("交易分类")

    reader = csv.reader(io.StringIO("\n".join(lines[header_idx + 1:])))
    records = []
    for row in reader:
        if not row or not str(_cell(row, c_time)).strip():
            continue
        status = str(_cell(row, c_status)).strip()
        direction = str(_cell(row, c_dir)).strip()
        if direction not in ("支出", "收入"):
            continue
        if "交易成功" not in status or any(w in status for w in ("退款", "关闭")):
            continue
        d = parse_date(_cell(row, c_time))
        if not d:
            continue
        amount = parse_amount(_cell(row, c_amount))
        if amount <= 0:
            continue
        product = _cell(row, c_product)
        party = _cell(row, c_party)
        category, subcategory = infer_category(party, product, _cell(row, c_category))
        records.append({
            "日期": d.isoformat(),
            "类别": INCOME_CATEGORY if direction == "收入" else category,
            "子类别": INCOME_CATEGORY if direction == "收入" else subcategory,
            "金额": amount,
            "收支类型": direction,
            "支付方式": _normalize_payment(_cell(row, c_pay)),
            "备注": _note(product, party),
            "来源": "支付宝导入",
            "_order": str(_cell(row, c_order) or "").strip(),
        })
    return records


def infer_category(counterparty, product, trans_type):
    text = f"{counterparty} {product} {trans_type}".lower()
    if TRANSFER_RE.search(text):
        return "日常生活", "其他"
    for cat in CATEGORY_ORDER:
        if cat == INCOME_CATEGORY:
            continue
        for sub in CATEGORIES.get(cat, []):
            for kw in KEYWORDS.get(sub, []):
                if kw and kw.lower() in text:
                    return cat, sub
    return "日常生活", "其他"


def bill_type(path: Path):
    name = path.name
    if name.lower().endswith(".xlsx") and "微信" in name:
        return "wechat"
    if name.lower().endswith(".csv") and "支付宝" in name:
        return "alipay"
    return None


def parse_bill(path: Path):
    kind = bill_type(path)
    if kind == "wechat":
        return parse_wechat(path)
    if kind == "alipay":
        return parse_alipay(path)
    raise BillError("只支持微信支付账单(.xlsx)和支付宝交易明细(.csv)")


def fingerprint(rec):
    note = re.sub(r"\s+", "", str(rec.get("备注", "")))[:24]
    return (rec.get("记录人", ""), rec.get("日期", ""), normalize_amount(rec.get("金额")),
            rec.get("收支类型", ""), note)


def match_records(records, ledger_rows, person):
    """把待导入记录与账本一一配对，返回 [(record, is_existing)]。"""
    counter = Counter(fingerprint({**r, "记录人": r["记录人"]}) for r in ledger_rows)
    results = []
    for rec in records:
        item = {**rec, "记录人": person}
        key = fingerprint(item)
        if counter[key] > 0:
            counter[key] -= 1
            results.append((rec, True))
        else:
            results.append((rec, False))
    return results


# ----------------------------------------------------------------------------
# 扫描与导入
# ----------------------------------------------------------------------------

def load_registry():
    if not REGISTRY.exists():
        return {}
    try:
        data = json.loads(REGISTRY.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_registry(data):
    ensure_dirs()
    tmp = REGISTRY.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, REGISTRY)


def file_sha1(path: Path):
    digest = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def guess_person(path: Path):
    parts = [p for p in path.parts]
    for person in PERSONS:
        if any(person in p for p in parts):
            return person
    return PERSONS[0] if PERSONS else ""


def bill_dirs():
    dirs = []
    for name in ("raw_data", "bills", "账单", "bill"):
        d = BASE / name
        if d.exists():
            dirs.append(d)
    return dirs


def scan_files():
    registry = load_registry()
    files = []
    for root in bill_dirs():
        for path in sorted(root.rglob("*")):
            if not path.is_file():
                continue
            if bill_type(path) is None:
                continue
            try:
                sha = file_sha1(path)
                stat = path.stat()
            except OSError:
                continue
            info = registry.get(sha, {})
            files.append({
                "path": str(path.relative_to(BASE)).replace("\\", "/"),
                "name": path.name,
                "type": bill_type(path),
                "person": info.get("person") or guess_person(path),
                "size": stat.st_size,
                "mtime": datetime.fromtimestamp(stat.st_mtime).strftime("%Y-%m-%d %H:%M"),
                "sha1": sha,
                "imported": bool(info),
                "imported_at": info.get("imported_at", ""),
                "imported_added": info.get("added", 0),
            })
    files.sort(key=lambda x: x["mtime"], reverse=True)
    return files


def find_file(rel_path):
    target = (BASE / rel_path).resolve()
    try:
        target.relative_to(BASE.resolve())
    except ValueError:
        raise BillError("路径不在项目目录内")
    if not target.exists() or not target.is_file():
        raise BillError("文件不存在")
    if bill_type(target) is None:
        raise BillError("不是支持的账单格式")
    return target


def preview_payload(rel_path, person, records_cache=None):
    if person not in PERSONS:
        raise BillError("记录人不在配置中")
    path = find_file(rel_path)
    records = parse_bill(path)
    ledger = read_ledger()
    matched = match_records(records, ledger, person)
    new_records = [r for r, exists in matched if not exists]
    sample = []
    for rec, exists in matched[:24]:
        sample.append({
            "date": rec["日期"], "note": rec["备注"][:36], "amount": round(rec["金额"], 2),
            "direction": rec["收支类型"], "category": f"{rec['类别']}/{rec['子类别']}",
            "exists": exists,
        })
    dates = sorted({r["日期"] for r in records})
    return {
        "path": rel_path, "person": person,
        "total": len(records), "existing": len(records) - len(new_records), "new": len(new_records),
        "expense": round(sum(r["金额"] for r in records if r["收支类型"] == "支出"), 2),
        "income": round(sum(r["金额"] for r in records if r["收支类型"] == "收入"), 2),
        "range": f"{dates[0]} ~ {dates[-1]}" if dates else "",
        "sample": sample,
        "registry": load_registry().get(file_sha1(path), {}),
    }


# ----------------------------------------------------------------------------
# HTTP 服务
# ----------------------------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    server_version = "MoneyPro/1.0"

    def log_message(self, fmt, *args):
        sys.stdout.write("[%s] %s\n" % (datetime.now().strftime("%H:%M:%S"), fmt % args))

    # ---------- 基础 ----------
    def _json(self, payload, status=200):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        self.wfile.write(data)

    def _error(self, message, status=400):
        self._json({"ok": False, "error": message}, status)

    def _body(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if not length:
            return {}
        raw = self.rfile.read(length)
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            raise ValueError("请求体不是有效 JSON")

    def _query(self):
        parsed = urllib.parse.urlparse(self.path)
        return parsed.path, urllib.parse.parse_qs(parsed.query)

    def _local_only(self):
        return self.client_address[0] in ("127.0.0.1", "::1")

    def _origin_allowed(self):
        """只接受本机页面发起的写请求，挡住跨站表单/脚本提交。"""
        origin = self.headers.get("Origin")
        if not origin:
            return True
        try:
            host = urllib.parse.urlparse(origin).hostname
        except ValueError:
            return False
        return host in ("127.0.0.1", "localhost", "::1")

    def _require_json_request(self):
        if not self._origin_allowed():
            self._error("拒绝跨站请求", 403)
            return False
        ctype = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
        if ctype != "application/json":
            self._error("请求体必须是 application/json", 415)
            return False
        return True

    # ---------- GET ----------
    def do_GET(self):
        if not self._local_only():
            return self._error("仅允许本机访问", 403)
        path, query = self._query()
        try:
            if path == "/api/meta":
                return self._json(self.meta_payload())
            if path == "/api/dashboard":
                return self._json(self.dashboard_query(query))
            if path == "/api/transactions":
                return self._json(transactions_payload(read_ledger(), query))
            if path == "/api/duplicates":
                return self._json(duplicates_payload(read_ledger(), query))
            if path == "/api/playback":
                return self._json(playback_payload(read_ledger(), query))
            if path == "/api/scan":
                return self._json({"files": scan_files(), "persons": PERSONS, "dirs": [d.name for d in bill_dirs()]})
            if path == "/api/health":
                return self._json({"ok": True, "app": "money-pro", "time": datetime.now().isoformat(timespec="seconds")})
            if path == "/api/export":
                return self.serve_ledger()
            return self.serve_static(path)
        except BillError as exc:
            return self._error(str(exc), 400)
        except ValueError as exc:
            return self._error(str(exc), 400)
        except Exception as exc:
            return self._error(f"服务异常：{exc}", 500)

    def meta_payload(self):
        records = read_ledger()
        years = sorted({record_year(r) for r in records if record_year(r)}, reverse=True)
        months = sorted({record_month(r) for r in records if record_month(r)})
        latest = max(records, key=lambda r: (r["_date"] or date.min, r["_row"]), default=None)
        return {
            "ok": True,
            "persons": PERSONS,
            "categories": [{"name": c, "subs": CATEGORIES.get(c, [])} for c in CATEGORY_ORDER],
            "years": years,
            "months": months,
            "count": len(records),
            "latest": latest["日期"] if latest else "",
            "ledger_mtime": datetime.fromtimestamp(LEDGER.stat().st_mtime).strftime("%Y-%m-%d %H:%M")
            if LEDGER.exists() else "",
            "transfer_count": sum(1 for r in records if r["_transfer"]),
            "bill_dirs": [d.name for d in bill_dirs()],
        }

    def dashboard_query(self, query):
        records = read_ledger()
        years = sorted({record_year(r) for r in records if record_year(r)}, reverse=True)
        default_year = years[0] if years else date.today().year
        year = parse_year_param(query.get("year", [str(default_year)])[0], default_year)
        month_no = parse_month_param(query.get("month", ["0"])[0], 0)
        person = query.get("person", [""])[0]
        exclude = query.get("exclude_transfer", ["0"])[0] == "1"
        return dashboard_payload(records, year, month_no, person, exclude)

    def serve_ledger(self):
        if not LEDGER.exists():
            return self._error("账本不存在", 404)
        data = LEDGER.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", "text/csv; charset=utf-8")
        self.send_header("Content-Disposition", 'attachment; filename="ledger.csv"')
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        self.wfile.write(data)

    def serve_static(self, path):
        if path in ("/", "/index.html"):
            target = WEB / "index.html"
        elif path.startswith("/static/"):
            rel = path[len("/static/"):]
            target = (STATIC / rel).resolve()
            try:
                target.relative_to(STATIC.resolve())
            except ValueError:
                return self._error("非法路径", 404)
        else:
            return self._error("页面不存在", 404)
        if not target.exists() or not target.is_file():
            return self._error("文件不存在", 404)
        mime = {
            ".html": "text/html; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".js": "application/javascript; charset=utf-8",
            ".json": "application/json; charset=utf-8",
            ".svg": "image/svg+xml",
            ".png": "image/png",
            ".ico": "image/x-icon",
        }.get(target.suffix.lower(), "application/octet-stream")
        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        self.wfile.write(data)

    # ---------- POST ----------
    def do_POST(self):
        if not self._local_only():
            return self._error("仅允许本机访问", 403)
        if not self._require_json_request():
            return
        path, _ = self._query()
        try:
            body = self._body()
            if path == "/api/preview":
                rel = str(body.get("path", "")).strip()
                person = str(body.get("person", "")).strip() or PERSONS[0]
                if not rel:
                    return self._error("缺少文件路径")
                return self._json(preview_payload(rel, person))
            if path == "/api/import":
                return self._json(self.import_bill(body))
            if path == "/api/transactions":
                return self._json(self.add_transaction(body))
            if path == "/api/transactions/update":
                return self._json(self.update_transaction(body))
            if path == "/api/transactions/delete":
                return self._json(self.delete_transaction(body))
            return self._error("接口不存在", 404)
        except BillError as exc:
            return self._error(str(exc), 400)
        except ValueError as exc:
            return self._error(str(exc), 400)
        except Exception as exc:
            return self._error(f"服务异常：{exc}", 500)

    def import_bill(self, body):
        rel = str(body.get("path", "")).strip()
        person = str(body.get("person", "")).strip()
        mode = str(body.get("mode", "new")).strip()
        if not rel or not person:
            raise ValueError("缺少文件路径或记录人")
        if person not in PERSONS:
            raise ValueError("记录人不在配置中")
        path = find_file(rel)
        records = parse_bill(path)
        # 同一文件内按订单号去重
        seen, unique = set(), []
        for rec in records:
            order = rec.get("_order") or ""
            if order and order in seen:
                continue
            if order:
                seen.add(order)
            unique.append(rec)

        with LOCK:
            ledger = read_ledger()
            matched = match_records(unique, ledger, person)
            to_add = [rec for rec, exists in matched if mode == "all" or not exists]
            if to_add:
                backup_ledger()
                rows = [{k: r[k] for k in FIELDS} for r in ledger]
                for rec in to_add:
                    rows.append({
                        "日期": rec["日期"], "类别": rec["类别"], "子类别": rec["子类别"],
                        "金额": normalize_amount(rec["金额"]), "收支类型": rec["收支类型"],
                        "支付方式": rec["支付方式"], "记录人": person, "备注": rec["备注"],
                        "来源": rec["来源"],
                    })
                write_ledger(rows)
            registry = load_registry()
            sha = file_sha1(path)
            prev = registry.get(sha, {})
            registry[sha] = {
                "path": rel, "person": person,
                "imported_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                "added": int(prev.get("added", 0)) + len(to_add),
                "total": len(records),
            }
            save_registry(registry)
        return {
            "ok": True, "added": len(to_add), "existing": len(unique) - len(to_add),
            "total": len(records), "person": person,
            "message": f"已导入 {len(to_add)} 条" if to_add else "没有新增记录",
        }

    def add_transaction(self, body):
        rec = self.validate_record(body)
        with LOCK:
            backup_ledger()
            rows = [{k: r[k] for k in FIELDS} for r in read_ledger()]
            rows.append(rec)
            write_ledger(rows)
        return {"ok": True, "message": "已添加一条记录"}

    def update_transaction(self, body):
        try:
            row = int(body.get("row"))
        except (TypeError, ValueError):
            raise ValueError("缺少记录索引")
        rec = self.validate_record(body)
        with LOCK:
            ledger = read_ledger()
            if row < 0 or row >= len(ledger):
                raise ValueError("记录不存在，请刷新页面")
            if expected_record_mismatch(ledger[row], body.get("expected")):
                raise ValueError("记录已变化，请刷新页面后重试")
            backup_ledger()
            rows = [{k: r[k] for k in FIELDS} for r in ledger]
            rows[row] = rec
            write_ledger(rows)
        return {"ok": True, "message": "已保存修改"}

    def delete_transaction(self, body):
        try:
            row = int(body.get("row"))
        except (TypeError, ValueError):
            raise ValueError("缺少记录索引")
        with LOCK:
            ledger = read_ledger()
            if row < 0 or row >= len(ledger):
                raise ValueError("记录不存在，请刷新页面")
            if expected_record_mismatch(ledger[row], body.get("expected")):
                raise ValueError("记录已变化，请刷新页面后重试")
            backup_ledger()
            rows = [{k: r[k] for k in FIELDS} for r in ledger]
            removed = rows.pop(row)
            write_ledger(rows)
        return {"ok": True, "message": f"已删除 {removed['日期']} 的记录"}

    def validate_record(self, body):
        direction = str(body.get("direction", "支出")).strip()
        if direction not in ("支出", "收入"):
            raise ValueError("收支类型只能是支出或收入")
        d = parse_date(body.get("date"))
        if not d:
            raise ValueError("日期格式应为 YYYY-MM-DD")
        amount = parse_amount(body.get("amount"))
        if amount <= 0:
            raise ValueError("金额必须大于 0")
        category = str(body.get("category", "")).strip() or "日常生活"
        subcategory = str(body.get("subcategory", "")).strip() or "其他"
        if direction == "收入":
            category, subcategory = INCOME_CATEGORY, INCOME_CATEGORY
        elif category == INCOME_CATEGORY:
            raise ValueError("支出不能使用收入分类")
        person = str(body.get("person", "")).strip()
        if person not in PERSONS:
            raise ValueError("记录人不在配置中")
        payment = str(body.get("payment", "")).strip() or "其他"
        note = str(body.get("note", "")).strip()[:100]
        return {
            "日期": d.isoformat(), "类别": category, "子类别": subcategory,
            "金额": normalize_amount(amount), "收支类型": direction, "支付方式": payment,
            "记录人": person, "备注": note, "来源": str(body.get("source", "手动") or "手动"),
        }


class PanelServer(ThreadingHTTPServer):
    # Windows 的 SO_REUSEADDR 语义会允许两个进程同时监听同一端口，
    # 这会让账本出现两个写入者，因此 Windows 上必须关掉端口复用。
    allow_reuse_address = os.name != "nt"


def existing_instance(port):
    """检测目标端口上是否已经跑着 Money-Pro，避免双击两次启动两个写账本的服务。"""
    conn = None
    try:
        # 直接用 http.client，避免系统代理把 127.0.0.1 的健康检查带走
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=0.8)
        conn.request("GET", "/api/health")
        resp = conn.getresponse()
        data = json.loads(resp.read().decode("utf-8"))
        return isinstance(data, dict) and data.get("app") == "money-pro"
    except Exception:
        return False
    finally:
        if conn is not None:
            conn.close()


def run(port=8765, open_browser=True):
    ensure_dirs()
    httpd = None
    actual = port
    for candidate in range(port, port + 20):
        try:
            httpd = PanelServer(("127.0.0.1", candidate), Handler)
            actual = candidate
            break
        except OSError:
            if existing_instance(candidate):
                url = f"http://127.0.0.1:{candidate}/"
                print("=" * 54)
                print("  Money-Pro 记账面板已经在运行")
                print(f"  地址：{url}")
                print("  已直接打开现有面板，没有启动第二个服务")
                print("=" * 54)
                if open_browser:
                    webbrowser.open(url)
                return
            continue
    if httpd is None:
        print(f"无法在 {port}-{port + 19} 端口启动服务")
        sys.exit(1)
    httpd.daemon_threads = True
    url = f"http://127.0.0.1:{actual}/"
    print("=" * 54)
    print("  Money-Pro 记账面板")
    print(f"  地址：{url}")
    print("  关闭窗口或按 Ctrl+C 停止服务")
    print("=" * 54)
    if open_browser:
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n服务已停止")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Money-Pro 本地记账面板")
    parser.add_argument("--port", type=int, default=8765, help="监听端口，默认 8765")
    parser.add_argument("--no-browser", action="store_true", help="启动后不自动打开浏览器")
    args = parser.parse_args()
    run(args.port, not args.no_browser)