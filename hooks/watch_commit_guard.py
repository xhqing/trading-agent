#!/usr/bin/env python3
"""共用盯盘 worktree 的提交范围守卫（2026-12-01 用户立，工具强制）。

## 规矩（用户原话要点）

「不因「文件可能属于并行会话」而停手……会不会有潜在冲突，导致内容出错？」→ 结论：
提交不停手，但**路径要窄**。盯盘 worktree 按「市场 + 交易日」划分、同市场多会话共用一份，
所以多会话同时在场时禁用 `git add -A` / `git add .` / `git add -u`——那会把对方正在写的
共享产物（signals / reviews / 别人的 actions）一并抓进暂存区，提交信息与归属全乱。

## 拦什么 / 放什么

拦（exit 2，命令不执行）：
  - 在盯盘 worktree（目录名 `*-watch-*`）里执行 `git add -A` / `--all` / `.` / `-u`，
    且 `state/monitor_sessions.txt` 里登记了 **≥2 个会话**（= 同一场有人在并行盯）。

放：
  - 只有一个会话在场（不存在并行写入方，-A 无归属风险）；
  - 按路径 add（`git add actions/xxx.md`）——这正是推荐做法；
  - 非盯盘 worktree（普通开发 worktree 不在本守卫作用域）；
  - `git commit`（本守卫只管 add 的范围，不拦提交动作本身）。

## 为什么只拦这一条

内容层面的风险已由写入端消掉：`auto_review.py` 走 flock + 原子写，停盯总结追加带 flock，
actions 按会话分文件、signals 只 append——所以「文件被写坏」概率低。真正会出错的是
`git add -A` 把**归属混装**：一次提交里混进对方半场产物，追溯时分不清哪笔属于哪个会话。
`index.lock` 撞车 git 自己会报错、重试即可，不需要守卫。

## 局限（诚实）

按命令文本 + 注册文件判断：用 `git -C <path> add -A` 的形态能识别（正则取 `-C` 后路径或
当前工作目录）；写脚本 `cd` 进去再 add 的绕法识别不到，但这不是 AI 的正常用法。

用法（由 pi 扩展 .pi/extensions/trade-guards.ts 在 bash / background_run 前 spawn，
经标准输入喂 payload；退出码 2 = 拦截、stderr 回给 AI）：
  python3 hooks/watch_commit_guard.py pretool
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys

WATCH_DIR_RE = re.compile(r"watch-\d{8}")
ADD_ALL_RE = re.compile(r"\bgit\b[^;&|\n]*\badd\b[^;&|\n]*(?:-A\b|--all\b|(?<![\w./-])\.(?![\w/])|-u\b|--update\b)")


def _repo_root(cmd: str) -> str | None:
    """取命令作用的仓库根：优先 -C <path>，否则当前工作目录。"""
    mc = re.search(r"\bgit\b\s+-C\s+(\"[^\"]+\"|'[^']+'|\S+)", cmd)
    base = None
    if mc:
        base = mc.group(1).strip("\"'")
        if not os.path.isabs(base):
            base = os.path.abspath(base)
    try:
        r = subprocess.run(
            (["git", "-C", base, "rev-parse", "--show-toplevel"] if base else
             ["git", "rev-parse", "--show-toplevel"]),
            capture_output=True, text=True, timeout=5,
        )
        if r.returncode == 0:
            return r.stdout.strip()
    except Exception:
        return None
    return None


def _watcher_count(root: str) -> int:
    """state/monitor_sessions.txt 里的会话登记数（每行一个会话 id）。"""
    path = os.path.join(root, "state", "monitor_sessions.txt")
    try:
        with open(path, encoding="utf-8") as f:
            return len([ln for ln in f.read().splitlines() if ln.strip()])
    except OSError:
        return 0


def main() -> int:
    try:
        payload = json.load(sys.stdin)
    except Exception:
        return 0
    cmd = str(((payload.get("tool_input") or {}).get("command")) or "")
    if not cmd or not ADD_ALL_RE.search(cmd):
        return 0

    root = _repo_root(cmd)
    if not root or not WATCH_DIR_RE.search(os.path.basename(root)):
        return 0

    n = _watcher_count(root)
    if n < 2:
        return 0

    print(
        "[watch_commit_guard] 拦截：该盯盘 worktree 有 {} 个会话在看同一场，禁用 git add -A/./-u。\n"
        "原因：会把并行会话正在写的共享产物（signals / reviews / 别人的 actions）抓进同一次提交，归属混装。\n"
        "改法：按路径提交自己的产物，例如 `git add actions/<日期>-ET-actions-<本会话 tag>.md`；\n"
        "     共享文件（signals / reviews / CHANGELOG / TODO）留给最后收尾的会话统一提交。".format(n),
        file=sys.stderr,
    )
    return 2


if __name__ == "__main__":
    sys.exit(main())
