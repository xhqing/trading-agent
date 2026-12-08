#!/usr/bin/env python3
"""停盯边界时间闸（2026-08-24 立 T118；2026-12-08 用户改口径：只在收盘后放行）。

## 为什么有这道闸

2026-08-24 早盘实录：AI 在 11:48（距 12:00 还有 12 分钟）以「空仓 + 无信号」为由自行
停盯收尾，违反「盯到用户喊停或收盘」的规则。空仓 / 无信号 / 市场无聊都不是停盯理由。

2026-12-07 美股场次又出一起：AI 把 ET 14:09、15:51 误判成收盘，提前跑了 stop_summary
并推了飞书——当时 stop_summary 没有闸、照跑。用户 2026-12-08 立规：**停盯脚本一律先判
「是否已收盘」，收盘才放行**。

## 判定口径（2026-12-08 用户立，港美股分开）

- **时区分开**：港股用北京时间（Asia/Hong_Kong）；美股用美东时间（America/New_York，
  zoneinfo 自动处理夏令时 / 冬令时）。
- **「收盘」= 盘中时段的收盘**，不是盘前 / 盘后时段的结束：
  - 港股盘中：09:30-12:00、13:00-16:00（北京时间）——12:00 早市收盘与 16:00 全日收盘
    都算「已收盘」（午休 12:00-13:00 停盯合法，SKILL 也要求午休前平仓终止）；
  - 美股盘中：09:30-16:00（美东）——**盘前 04:00-09:30 不参与判断**（用户原话：
    「美股不考虑盘中时段以外的时段」），即盘前不算「收盘」、也不拿它拦人。
- **放行 = 当前不在该市场盘中时段内**（已收盘 / 午休 / 盘前盘后 / 周末）；
  **拒绝 = 当前正处在盘中时段内**（还没收盘）。
- **没有「临近收盘提前几分钟」的窗口**：2026-12-08 起改为严格「收盘后才放行」
  （旧口径的「距收盘 ≤5 分钟窗口」已废止）。
- **--force 例外**：用户当轮明确喊停时放行——用户指令优先于一切机械闸。

## 用法

    python3 stop_gate.py check                 # 自动判市场（港股优先、其次美股）
    python3 stop_gate.py check --market us     # 只看美股（美股会话停盯务必带上）
    python3 stop_gate.py check --market hk     # 只看港股
    python3 stop_gate.py check --force         # 用户当轮明确喊停

退出码：0 = 放行；2 = 拦截（调用方应中止收尾并提示用户）。
返回 JSON：{allowed, reason, detail, minutes_to_close, market, forced_market, force, now_local}

脚本内调用（推荐）：

    from stop_gate import check
    allowed, reason, mins, market = check(market="us")
"""

import json
import sys
from datetime import datetime

try:
    from zoneinfo import ZoneInfo
except Exception:  # pragma: no cover
    ZoneInfo = None


def _parse_hm(s):
    h, m = s.split(":")
    return int(h) * 60 + int(m)


# 盘中时段（分钟制）：(开, 收)。
# 港股：早市 09:30-12:00 + 午市 13:00-16:00（北京时间）
_HK_INTRADAY = [(_parse_hm("09:30"), _parse_hm("12:00")),
                (_parse_hm("13:00"), _parse_hm("16:00"))]
# 美股：盘中 09:30-16:00（美东）。盘前 04:00-09:30 不参与判定（2026-12-08 用户立）。
_US_INTRADAY = [(_parse_hm("09:30"), _parse_hm("16:00"))]

_HK_TZ = "Asia/Hong_Kong"
_US_TZ = "America/New_York"


def _hk_now(now=None):
    """当前北京时间（本机通常就是 CST，但仍按 zoneinfo 显式换算，避免换机器跑偏）。"""
    now = now or datetime.now()
    if ZoneInfo is None:
        return now
    return now.astimezone(ZoneInfo(_HK_TZ))


def _us_now(now=None):
    """当前美东时间（夏令时 / 冬令时由 zoneinfo 处理）。"""
    now = now or datetime.now()
    if ZoneInfo is None:
        return now
    return now.astimezone(ZoneInfo(_US_TZ))


def _hm(dt):
    return dt.hour * 60 + dt.minute


def _in_sessions(minutes, sessions):
    return any(a <= minutes < b for a, b in sessions)


def _fmt(dt, tz_name):
    return f"{dt.strftime('%Y-%m-%d %H:%M')} {tz_name}"


def _close_desc(sessions):
    """盘中收盘时刻文案，如 "12:00 / 16:00"。"""
    return " / ".join(f"{b // 60:02d}:{b % 60:02d}" for _, b in sessions)


def _sessions_desc(sessions):
    return " / ".join(
        f"{a // 60:02d}:{a % 60:02d}-{b // 60:02d}:{b % 60:02d}" for a, b in sessions
    )


def _reject(market, local_dt, minutes, sessions, force):
    """盘中 → 拒绝。返回 (False, detail, minutes_to_close, market)。"""
    tz_name = "北京时间" if market == "HK" else "美东时间"
    nxt = next(b - minutes for _, b in sessions if b > minutes)
    if force:
        return True, "forced_by_user", nxt, market
    detail = (
        f"{market} 仍在盘中（现在 {_fmt(local_dt, tz_name)}，盘中时段 "
        f"{_sessions_desc(sessions)}，收盘 {_close_desc(sessions)}，距收盘还有 {nxt} 分钟）"
        f"——停盯收尾只在收盘后执行；确属用户当轮明确喊停，请加 --force"
    )
    return False, detail, nxt, market


def _check_hk(force=False, now=None):
    hk = _hk_now(now)
    if hk.weekday() >= 5:  # 周末：港股休市，视为已收盘
        return True, "market_closed", None, "HK"
    t = _hm(hk)
    if _in_sessions(t, _HK_INTRADAY):
        return _reject("HK", hk, t, _HK_INTRADAY, force)
    return True, "market_closed", None, "HK"


def _check_us(force=False, now=None):
    us = _us_now(now)
    if us.weekday() >= 5:  # 周末：美股休市，视为已收盘
        return True, "market_closed", None, "US"
    t = _hm(us)
    if _in_sessions(t, _US_INTRADAY):
        return _reject("US", us, t, _US_INTRADAY, force)
    # 盘前（04:00-09:30）/ 盘后 / 夜间：都不算盘中，按用户口径放行
    return True, "market_closed", None, "US"


def check(force=False, market=None, now=None):
    """判定当前能否停盯收尾。

    market: None = 同时看两个市场（任一市场在盘中就拒绝；与旧行为兼容）
            "us" = 只看美股；"hk" = 只看港股。
    now: 可注入的当前时间（测试用），默认 datetime.now()。

    返回 (allowed, reason_or_detail, minutes_to_close, market)。
    """
    if market == "us":
        return _check_us(force, now)
    if market == "hk":
        return _check_hk(force, now)

    # 未指定市场：任一市场在盘中即拒绝（旧行为，保持向后兼容）
    hk_allowed, hk_detail, hk_mins, hk_mkt = _check_hk(force, now)
    if not hk_allowed:
        return False, hk_detail, hk_mins, hk_mkt
    us_allowed, us_detail, us_mins, us_mkt = _check_us(force, now)
    if not us_allowed:
        return False, us_detail, us_mins, us_mkt
    return True, "market_closed", None, None


def main():
    args = sys.argv[1:]
    if not args or args[0] != "check":
        print(__doc__)
        return 0
    force = "--force" in args
    mkt = None
    if "--market" in args:
        i = args.index("--market")
        if i + 1 < len(args):
            mkt = args[i + 1].strip().lower()
            mkt = mkt if mkt in ("us", "hk") else None
    allowed, reason, mins, market = check(force, market=mkt)
    hk = _hk_now()
    us = _us_now()
    print(json.dumps({
        "allowed": allowed,
        "reason": reason,
        "detail": "" if allowed else reason,
        "minutes_to_close": mins,
        "market": market,
        "forced_market": mkt,
        "force": force,
        "now_local": f"{_fmt(hk, 'HKT')} / {_fmt(us, 'ET')}",
    }, ensure_ascii=False))
    return 0 if allowed else 2


if __name__ == "__main__":
    sys.exit(main())
