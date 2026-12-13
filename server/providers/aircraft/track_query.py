"""本地航迹库只读查询（从 FlightMap 合并）。

用法: python3 track_query.py <db路径> <模式> [参数...]
  count                -> {"rows":N,"from":ts,"to":ts}
  track <hex> <since> <limit> -> {"icao24":hex,"path":[[epochSec,lat,lon,altM,trk,0]...],"count":N,"source":"local-sqlite"}

全部参数经 argv 传递，hex 由 Node 侧白名单校验，无 SQL 拼接，杜绝注入。
"""

import json
import sqlite3
import sys
import time
from pathlib import Path


def connect(db):
    # P3-4：pathlib.as_uri 正确处理空格/?/# 等字符，不再字符串拼 URI。
    return sqlite3.connect(Path(db).resolve().as_uri() + "?mode=ro", uri=True)


def main():
    db = sys.argv[1]
    mode = sys.argv[2]
    con = connect(db)
    try:
        if mode == "count":
            rows = con.execute("SELECT count(*) FROM track").fetchone()[0]
            lo = con.execute("SELECT min(ts) FROM track").fetchone()[0]
            hi = con.execute("SELECT max(ts) FROM track").fetchone()[0]
            print(json.dumps({"rows": rows, "from": lo, "to": hi}))
        elif mode == "track":
            hexv = sys.argv[3]
            since = int(sys.argv[4])
            limit = int(sys.argv[5])
            # Fetch the NEWEST `limit` rows, then return them in ascending time
            # order. The old `ORDER BY ts ASC LIMIT ?` returned the oldest rows
            # of the query window, so an airframe with more than 5,000 archived
            # fixes handed the client a weeks-old flight instead of the current
            # one — and the origin of the current flight was never backfilled.
            result = con.execute(
                """
                SELECT ts,lat,lon,alt,trk FROM (
                    SELECT ts,lat,lon,alt,trk
                    FROM track
                    WHERE hex=? AND ts>=?
                    ORDER BY ts DESC
                    LIMIT ?
                ) ORDER BY ts ASC
                """,
                (hexv, since, limit),
            ).fetchall()
            now = int(time.time())
            # P1-3：契约与在线 tracks.js 对齐——row[0]=绝对 epoch 秒（非相对偏移），
            # row[3]=米（legacy 入库为英尺，此处除回 3.28084）。消费端用
            # normalizeAircraftTrack(path, { baseTimeMs: 0 }) 直接解析。
            path = [
                [
                    r[0],
                    r[1],
                    r[2],
                    (r[3] / 3.28084) if isinstance(r[3], (int, float)) else None,
                    r[4],
                    0,
                ]
                for r in result
                if isinstance(r[1], (int, float))
                and isinstance(r[2], (int, float))
            ]
            print(
                json.dumps(
                    {
                        "icao24": hexv,
                        "path": path,
                        "count": len(path),
                        "source": "local-sqlite",
                    }
                )
            )
        else:
            print(json.dumps({"error": "unknown-mode"}))
    finally:
        con.close()


if __name__ == "__main__":
    main()
