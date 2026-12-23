#!/usr/bin/env python3
"""SQLite Viewer remote helper.

Reads newline-delimited JSON requests from stdin and writes JSON responses to stdout.
Opens the SQLite database read-only on the remote host so the VS Code extension never
needs to download the whole file for SSH/virtual filesystem URIs.
"""

import json
import math
import re
import sqlite3
import sys
import time
from urllib.parse import quote

TEXT_PREVIEW_CHARS = 1000
BLOB_PREVIEW_BYTES = 16
QUERY_TEXT_PREVIEW_CHARS = 2000
MAX_PAGE_SIZE = 1000
MAX_QUERY_ROWS = 500
DEFAULT_COUNT_CAP = 100_000
MAX_COUNT_CAP = 1_000_000
MAX_SAFE_INT = 9_007_199_254_740_991

db = None
db_path = None
cached_schema = None


class RequestError(Exception):
    pass


def get_db():
    global db
    if db is not None:
        return db
    if not db_path:
        raise RequestError("データベースのパスが指定されていません")
    uri = "file:" + quote(db_path, safe="/:\\") + "?mode=ro"
    con = sqlite3.connect(uri, uri=True, check_same_thread=False, timeout=3.0)
    con.text_factory = lambda b: b.decode("utf-8", "replace")
    con.execute("PRAGMA query_only = ON")
    con.execute("PRAGMA busy_timeout = 3000")
    db = con
    return con


def close_db():
    global db, cached_schema
    if db is not None:
        try:
            db.close()
        except Exception:
            pass
    db = None
    cached_schema = None


def quote_ident(name):
    return '"' + str(name).replace('"', '""') + '"'


def to_bigint_json(value):
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, int):
        return value if -MAX_SAFE_INT <= value <= MAX_SAFE_INT else str(value)
    if isinstance(value, float):
        return value if math.isfinite(value) else str(value)
    if isinstance(value, str):
        return value
    return None


def parse_int_param(value, default):
    if isinstance(value, bool) or value is None:
        return default
    if isinstance(value, (int, float)):
        if not math.isfinite(float(value)):
            return default
        return int(value)
    if isinstance(value, str):
        try:
            num = float(value)
            return int(num) if math.isfinite(num) else default
        except ValueError:
            return default
    return default


def pragma_value(con, name):
    try:
        row = con.execute(f"PRAGMA {name}").fetchone()
        return row[0] if row else None
    except Exception:
        return None


def read_schema():
    con = get_db()
    row = con.execute("SELECT sqlite_version()").fetchone()
    version = row[0] if row else ""

    raw_objects = con.execute(
        """SELECT type, name, sql
             FROM sqlite_master
            WHERE type IN ('table', 'view')
              AND name NOT LIKE 'sqlite_%'
            ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END,
                     name COLLATE NOCASE"""
    ).fetchall()

    objects = []
    for raw_type, raw_name, raw_sql in raw_objects:
        name = str(raw_name) if raw_name is not None else ""
        if not name:
            continue
        kind = "view" if raw_type == "view" else "table"
        sql = None if raw_sql is None else str(raw_sql)

        columns = []
        try:
            col_rows = con.execute(
                'SELECT cid, name, type, "notnull", dflt_value, pk, hidden '
                "FROM pragma_table_xinfo(?) ORDER BY cid",
                (name,),
            ).fetchall()
            for _cid, cname, ctype, notnull, dflt, pk, hidden in col_rows:
                cname_s = str(cname) if cname is not None else ""
                hidden_n = int(hidden or 0)
                if not cname_s or hidden_n == 1:
                    continue
                columns.append(
                    {
                        "name": cname_s,
                        "type": "" if ctype is None else str(ctype),
                        "notNull": int(notnull or 0) != 0,
                        "pk": int(pk or 0),
                        "defaultValue": None if dflt is None else str(dflt),
                        "hidden": hidden_n,
                    }
                )
        except Exception:
            columns = []

        without_rowid = (
            kind == "table"
            and sql is not None
            and re.search(r"\bWITHOUT\s+ROWID\b", sql, re.IGNORECASE) is not None
        )
        rowid_alias = None
        if kind == "table" and not without_rowid:
            pk_columns = [c for c in columns if c["pk"] > 0]
            if (
                len(pk_columns) == 1
                and pk_columns[0]["type"].strip().upper() == "INTEGER"
            ):
                rowid_alias = pk_columns[0]["name"]

        objects.append(
            {
                "kind": kind,
                "name": name,
                "sql": sql,
                "columns": columns,
                "withoutRowid": without_rowid,
                "rowidAlias": rowid_alias,
            }
        )

    page_size = pragma_value(con, "page_size")
    encoding = pragma_value(con, "encoding")
    journal_mode = pragma_value(con, "journal_mode")
    application_id = pragma_value(con, "application_id")
    user_version = pragma_value(con, "user_version")

    return {
        "sqliteVersion": str(version or ""),
        "pageSize": int(page_size or 0),
        "encoding": "" if encoding is None else str(encoding),
        "journalMode": None if journal_mode is None else str(journal_mode),
        "applicationId": int(application_id or 0),
        "userVersion": int(user_version or 0),
        "objects": objects,
    }


def get_schema():
    global cached_schema
    cached_schema = read_schema()
    return cached_schema


def find_object(name, reload_first=False):
    if cached_schema is None or reload_first:
        get_schema()
    found = None
    if cached_schema:
        found = next(
            (obj for obj in cached_schema["objects"] if obj["name"] == name), None
        )
    if not found and not reload_first:
        get_schema()
        found = next(
            (
                obj
                for obj in (cached_schema["objects"] if cached_schema else [])
                if obj["name"] == name
            ),
            None,
        )
    if not found:
        raise RequestError(f"テーブルまたはビューが見つかりません: {name}")
    return found


def convert_page_row(row, column_count):
    cells = []
    for i in range(column_count):
        base = i * 4
        value = row[base]
        cell_type = str(row[base + 1] or "null")
        length = row[base + 2]
        hex_value = row[base + 3]

        if cell_type == "null":
            cells.append({"t": "null", "v": None})
        elif cell_type == "integer":
            cells.append({"t": "int", "v": to_bigint_json(value)})
        elif cell_type == "real":
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                num = float(value)
                cells.append(
                    {"t": "real", "v": num if math.isfinite(num) else str(value)}
                )
            else:
                cells.append({"t": "real", "v": "" if value is None else str(value)})
        elif cell_type == "text":
            text = "" if value is None else str(value)
            full_length = int(length) if length is not None else len(text)
            cells.append(
                {
                    "t": "text",
                    "v": text,
                    "len": full_length,
                    "trunc": full_length > len(text),
                }
            )
        elif cell_type == "blob":
            cells.append(
                {
                    "t": "blob",
                    "v": None,
                    "len": int(length or 0),
                    "hex": hex_value if isinstance(hex_value, str) else "",
                }
            )
        else:
            cells.append({"t": "text", "v": "" if value is None else str(value)})
    return cells


def parse_page_params(params):
    if not isinstance(params, dict):
        raise RequestError("ページ取得のパラメーターが不正です")
    table = params.get("table")
    if not isinstance(table, str) or not table:
        raise RequestError("テーブル名が指定されていません")
    sort = None
    raw_sort = params.get("sort")
    if isinstance(raw_sort, dict):
        column = raw_sort.get("column")
        if isinstance(column, str) and column:
            sort = {
                "column": column,
                "direction": "desc" if raw_sort.get("direction") == "desc" else "asc",
            }
    return {
        "table": table,
        "page": max(1, parse_int_param(params.get("page"), 1)),
        "pageSize": min(
            MAX_PAGE_SIZE,
            max(1, parse_int_param(params.get("pageSize"), 200)),
        ),
        "sort": sort,
    }


def get_page(params):
    parsed = parse_page_params(params)
    con = get_db()
    obj = find_object(parsed["table"], False)
    page_size = parsed["pageSize"]
    page = parsed["page"]
    offset = (page - 1) * page_size
    columns = obj["columns"]

    if not columns:
        return {
            "table": obj["name"],
            "page": page,
            "pageSize": page_size,
            "offset": offset,
            "rows": [],
            "hasMore": False,
            "durationMs": 0,
        }

    select_parts = []
    for index, column in enumerate(columns):
        ident = quote_ident(column["name"])
        type_expr = f"typeof({ident})"
        select_parts.append(
            f"CASE WHEN {type_expr} IN ('integer', 'real') THEN {ident} "
            f"WHEN {type_expr} = 'blob' THEN NULL "
            f"ELSE substr({ident}, 1, {TEXT_PREVIEW_CHARS}) END AS v{index}"
        )
        select_parts.append(f"{type_expr} AS t{index}")
        select_parts.append(f"length({ident}) AS l{index}")
        select_parts.append(
            f"CASE WHEN {type_expr} = 'blob' "
            f"THEN lower(hex(substr({ident}, 1, {BLOB_PREVIEW_BYTES}))) ELSE NULL END AS h{index}"
        )

    order_by = ""
    if parsed["sort"]:
        sort_col = next(
            (c for c in columns if c["name"] == parsed["sort"]["column"]), None
        )
        if sort_col is None:
            raise RequestError(f"列が見つかりません: {parsed['sort']['column']}")
        order_by = f" ORDER BY {quote_ident(sort_col['name'])} " + (
            "DESC" if parsed["sort"]["direction"] == "desc" else "ASC"
        )

    sql = (
        f"SELECT {', '.join(select_parts)} FROM {quote_ident(obj['name'])}"
        f"{order_by} LIMIT ? OFFSET ?"
    )
    started = time.perf_counter()
    cur = con.execute(sql, (page_size + 1, offset))
    raw_rows = cur.fetchall()
    cur.close()

    has_more = len(raw_rows) > page_size
    limited = raw_rows[:page_size]
    rows = [convert_page_row(row, len(columns)) for row in limited]
    duration_ms = (time.perf_counter() - started) * 1000.0
    return {
        "table": obj["name"],
        "page": page,
        "pageSize": page_size,
        "offset": offset,
        "rows": rows,
        "hasMore": has_more,
        "durationMs": duration_ms,
    }


def count_rows(params):
    if not isinstance(params, dict):
        raise RequestError("件数取得のパラメーターが不正です")
    table = params.get("table")
    if not isinstance(table, str) or not table:
        raise RequestError("テーブル名が指定されていません")
    cap = min(
        MAX_COUNT_CAP,
        max(1, parse_int_param(params.get("cap"), DEFAULT_COUNT_CAP)),
    )
    con = get_db()
    obj = find_object(table, False)
    cur = con.execute(
        f"SELECT COUNT(*) AS n FROM (SELECT 1 FROM {quote_ident(obj['name'])} LIMIT ?)",
        (cap + 1,),
    )
    row = cur.fetchone()
    cur.close()
    count = int(row[0]) if row else 0
    if count > cap:
        return {"count": cap, "capped": True}
    return {"count": count, "capped": False}


def convert_generic_value(value):
    if value is None:
        return {"t": "null", "v": None}
    if isinstance(value, bool):
        return {"t": "int", "v": int(value)}
    if isinstance(value, int):
        return {"t": "int", "v": to_bigint_json(value)}
    if isinstance(value, float):
        if not math.isfinite(value):
            return {"t": "real", "v": str(value)}
        if value.is_integer() and abs(value) <= MAX_SAFE_INT:
            return {"t": "int", "v": int(value)}
        return {"t": "real", "v": value}
    if isinstance(value, str):
        preview = value[:QUERY_TEXT_PREVIEW_CHARS]
        return {
            "t": "text",
            "v": preview,
            "len": len(value),
            "trunc": len(value) > QUERY_TEXT_PREVIEW_CHARS,
        }
    if isinstance(value, (bytes, bytearray, memoryview)):
        data = bytes(value)
        return {
            "t": "blob",
            "v": None,
            "len": len(data),
            "hex": data[:BLOB_PREVIEW_BYTES].hex(),
        }
    return {"t": "text", "v": str(value)}


def run_query(params):
    if not isinstance(params, dict):
        raise RequestError("クエリのパラメーターが不正です")
    sql = params.get("sql")
    sql = sql.strip() if isinstance(sql, str) else ""
    if not sql:
        raise RequestError("SQL を入力してください")
    max_rows = min(
        MAX_QUERY_ROWS,
        max(1, parse_int_param(params.get("maxRows"), MAX_QUERY_ROWS)),
    )
    con = get_db()
    started = time.perf_counter()
    try:
        cur = con.execute(sql)
    except sqlite3.Error as e:
        raise RequestError(str(e)) from e

    columns = [d[0] for d in cur.description] if cur.description else []
    rows = []
    truncated = False
    try:
        for row in cur:
            if len(rows) >= max_rows:
                truncated = True
                break
            rows.append([convert_generic_value(value) for value in row])
    except sqlite3.Error as e:
        raise RequestError(str(e)) from e
    finally:
        try:
            cur.close()
        except Exception:
            pass
    duration_ms = (time.perf_counter() - started) * 1000.0
    return {
        "columns": columns,
        "rows": rows,
        "truncated": truncated,
        "durationMs": duration_ms,
    }


def open_database(path):
    global db_path, db, cached_schema
    if not isinstance(path, str) or not path:
        raise RequestError("データベースのパスが指定されていません")
    close_db()
    db_path = path
    # Validate right away so errors are returned to the extension immediately.
    get_db()
    return None


def dispatch(method, params):
    if method == "open":
        return open_database(params.get("path") if isinstance(params, dict) else None)
    if method == "getSchema":
        return get_schema()
    if method == "getPage":
        return get_page(params)
    if method == "countRows":
        return count_rows(params)
    if method == "runQuery":
        return run_query(params)
    if method == "shutdown":
        close_db()
        return None
    raise RequestError(f"未対応の操作です: {method}")


def write_response(response):
    sys.stdout.write(json.dumps(response, ensure_ascii=False, allow_nan=False) + "\n")
    sys.stdout.flush()


def main():
    try:
        sys.stdin.reconfigure(encoding="utf-8")
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        request_id = None
        try:
            request = json.loads(line)
            if isinstance(request, dict):
                request_id = request.get("id")
                method = request.get("method")
                params = request.get("params")
                result = dispatch(method, params)
                write_response({"id": request_id, "ok": True, "result": result})
                if method == "shutdown":
                    break
            else:
                write_response(
                    {
                        "id": request_id,
                        "ok": False,
                        "error": "リクエストの形式が不正です",
                    }
                )
        except RequestError as e:
            write_response({"id": request_id, "ok": False, "error": str(e)})
        except Exception as e:
            print(f"sqlite helper error: {e!r}", file=sys.stderr, flush=True)
            write_response({"id": request_id, "ok": False, "error": str(e)})


if __name__ == "__main__":
    main()
