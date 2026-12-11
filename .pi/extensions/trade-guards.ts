/**
 * trading-agent pi 宿主守卫桥（2026-09-29 立）。
 *
 * 职责：把 pi 的扩展事件合成成 hook 协议（tool_name / tool_input /
 * tool_response / session_id 字段）的 payload，spawn `hooks/` 下的同一批 Python 守卫
 * （单一源），执行结果按 pi 的语义落地：
 *
 * 1. `tool_call`（bash / background_run 命令）→ `secret_guard.py pretool`（凭证读取拦截）
 *    + `monitor_guard.py pretool`（密采样跑法 / 连跑 / 空转 / 标的池互斥拦截）。
 *    guard 退出码 2 = pi 返回 { block: true, reason: stderr }，工具调用被拦下、原因回给 AI。
 * 2. `tool_call`（read 工具）→ 凭证文件鉴权拦截：accounts.json / ~/.tigeropen 等凭证文件的
 *    Read 在 pi 里没有 settings 层禁用，这里直接拦。
 *    （secret_guard 只管 bash 命令行读数，管不到 pi 的 read 工具——不补的话 AI 在 pi
 *    会话里可以直接 read 到完整账户号与私钥，是实打实的防线缺口。）
 * 3. `tool_result`（edit / write）→ `changelog_guard.py`（CHANGELOG / TODO 卫生提醒），
 *    提醒文本追加进工具结果内容（模型下一轮就能看到，不额外触发回合）。
 * 4. `agent_settled`（回合静止、不再自动继续时）→ `monitor_guard.py stop`：盘中盯盘
 *    会话若密采样断链，把提醒作为自定义消息注入并唤醒一轮。
 * 5. **唤醒信箱**（2026-11-22 立，T202HKUS）：会话外的看护 `hooks/sampling_watchdog.py`
 *    发现「盘中断链且会话没有回合」时，往本会话自己的 `tmp/wake_requests/<stag>.json`
 *    写一条请求；本扩展每 15 秒看一眼，有请求就删掉并注入消息唤醒一轮。
 *    为什么用文件而不是外部工具：项目的核心功能不依赖项目外的东西（用户 2026-11-22 立）。
 * 6. **会话心跳**（2026-12-11 立）：每 15 秒往共享的 `state/session_beats/<stag>.json`
 *    写一份本会话的 pid / 心跳时间。多会话并行盯盘时，看护靠它逐个判活——一个会话
 *    被杀、另一个还在采样时，只看采样链根本发现不了；心跳才能把死掉的会话单独捞出来。
 *    正常退出 / 停盯注销时删除心跳，避免看护把主动关掉的会话当成死亡会话再拉起来。
 *
 * 规则本身一行都不在本文件里——改规则只改 `hooks/*.py`，立即生效。pi 没有内建 hooks
 * 机制，扩展是 pi 的官方扩展点，桥接脚本是最小重复的方案（规则单一源）。
 */
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { PROJECT_ROOT, additionalContext, runHook } from "./lib/hooks.ts";

// —— 廉价预筛（严格超集，命中才 spawn Python，省掉绝大多数命令的进程开销）——
// secret_guard 只在命令文本出现凭证路径特征时可能拦。
const SECRET_TRIGGER = /\.tigeropen|accounts\.json|private_key|TIGEROPEN|tiger_openapi_config/;
// monitor_guard pretool 只在命令出现采样相关脚本名时可能拦（跑法 / 连跑 / 空转 / 池互斥）。
const MONITOR_TRIGGER = /monitor_segment|ws_segment|futu_ws_segment|snapshot|hot_list/;
// jms_guard pretool 拦「盘中拉取 JMS 订阅」（2026-10-30 用户立：盘中只用本地 IP 池，
// 订阅只在「收到盯盘指令」与「收盘前写总结」两个窗口刷新）。
const JMS_TRIGGER = /jms_pool\.py|ip_pool\.py/;
// watch_commit_guard 只在共用盯盘 worktree 的 `git add -A/.` 上拦（多会话并行时归属混装）。
// 只有命令里出现 add 的批量形态才 spawn，普通按路径 add / commit 不增加钩子开销。
const COMMIT_SCOPE_TRIGGER = /\bgit\b[^;&|\n]*\badd\b[^;&|\n]*(?:-A\b|--all\b|-u\b|--update\b|\s\.(?:\s|$))/;
// read 工具禁止直接读的凭证文件（覆盖 ~/.tigeropen）。
// 路径写法兼容绝对 / 相对（`accounts.json` 裸文件名也算）与 Windows 反斜杠。
const READ_DENY = [
	/(^|[\\/])accounts\.json$/,
	/(^|[\\/])\.tigeropen([\\/]|$)/,
	/tiger_openapi_config/,
	/private_key/,
];

const READ_DENY_REASON =
	"⛔ [trade-guards] 拦截：该文件是券商凭证（完整账户号 / RSA 私钥 / API 配置）。" +
	"实盘与模拟共用同一套凭证，完整账户号与私钥不得进入 AI 对话上下文（会随上下文进入" +
	"模型请求）。需要账户信息时用打码口径（如 67****91）；需要切实盘确认时请用户自己核对" +
	"账户号。如确需检查凭证内容，请用户在终端自行查看。";

interface PiToolCallLike {
	toolName: string;
	input?: Record<string, unknown>;
}

/** 取「命令类」工具的命令文本：bash 与 background_run（pi 宿主的后台段工具）。 */
function commandOf(event: PiToolCallLike): string {
	if (event.toolName !== "bash" && event.toolName !== "background_run") return "";
	const cmd = event.input?.["command"];
	return typeof cmd === "string" ? cmd : "";
}

export default function tradeGuards(pi: ExtensionAPI) {
	// —— ① PreToolUse 桥 ——
	pi.on("tool_call", async (event, ctx) => {
		try {
			const toolName = (event as PiToolCallLike).toolName;

			// read 工具的凭证文件硬拦（pi 没有内置的文件读写鉴权层）
			if (toolName === "read") {
				const pathArg = (event as PiToolCallLike).input?.["path"];
				if (typeof pathArg === "string" && READ_DENY.some((re) => re.test(pathArg))) {
					return { block: true, reason: READ_DENY_REASON };
				}
				return;
			}

			const command = commandOf(event as PiToolCallLike);
			if (!command) return;

			const ctxSessionId = ctx.sessionManager.getSessionId();
			if (!sessionId) sessionId = ctxSessionId;
			const payload = {
				hook_event_name: "PreToolUse",
				session_id: ctxSessionId,
				tool_name: "Bash", // pi 的 bash / background_run 对守卫统一按 Bash 语义处理
				tool_input: { command },
			};

			const jobs: Array<{ label: string; result: Promise<{ code: number; stdout: string; stderr: string }> }> = [];
			if (SECRET_TRIGGER.test(command)) {
				jobs.push({ label: "secret_guard", result: runHook("secret_guard.py", ["pretool"], payload) });
			}
			if (MONITOR_TRIGGER.test(command)) {
				jobs.push({ label: "monitor_guard", result: runHook("monitor_guard.py", ["pretool"], payload) });
			}
			if (JMS_TRIGGER.test(command)) {
				jobs.push({ label: "jms_guard", result: runHook("jms_guard.py", ["pretool"], payload) });
			}
			if (COMMIT_SCOPE_TRIGGER.test(command)) {
				jobs.push({ label: "watch_commit_guard", result: runHook("watch_commit_guard.py", ["pretool"], payload) });
			}
			if (jobs.length === 0) return;

			const results = await Promise.all(jobs.map((j) => j.result));
			for (let i = 0; i < results.length; i++) {
				const r = results[i];
				if (r.code === 2) {
					const reason =
						r.stderr.trim() ||
						r.stdout.trim() ||
						`[trade-guards] ${jobs[i].label} 拦截（未附原因）`;
					return { block: true, reason };
				}
			}
		} catch {
			// 守卫自身异常不阻塞会话（与全局 git-commit-guard / twitter-guard 的 fail-open 口径一致）
		}
	});

	// —— ② PostToolUse 桥：edit / write 后的 CHANGELOG 与 TODO 卫生提醒 ——
	pi.on("tool_result", async (event, ctx) => {
		try {
			if (event.toolName !== "edit" && event.toolName !== "write") return;
			const input = (event.input ?? {}) as Record<string, unknown>;
			const filePath = input["path"] ?? input["file_path"] ?? input["filePath"];
			if (typeof filePath !== "string" || !filePath) return;

			const payload = {
				hook_event_name: "PostToolUse",
				session_id: ctx.sessionManager.getSessionId(),
				tool_name: event.toolName === "edit" ? "Edit" : "Write",
				tool_input: { file_path: filePath },
				tool_response: { ok: !event.isError },
			};
			const r = await runHook("changelog_guard.py", [], payload);
			const note = additionalContext(r.stdout);
			if (note) {
				// 追加到工具结果内容：提醒随下一次模型请求进入上下文，不额外触发回合
				return { content: [...event.content, { type: "text", text: note }] };
			}
		} catch {
			// 忽略
		}
	});

	// —— ③ TaskStop 桥：background_stop 后的密采样停盯提醒 ——
	// 本项目规则「密采样停盯前确认边界」的原实现挂在 background-tasks 扩展内部；
	// 2026-10-11 该扩展上移全局（通用能力）后，项目联动迁回本项目守卫桥这里，
	// 语义不变：不阻断、只把 monitor_guard 的提醒带回给 AI（随下一次模型请求进入上下文）。
	pi.on("tool_result", async (event, ctx) => {
		try {
			if (event.toolName !== "background_stop") return;
			const payload = {
				hook_event_name: "PreToolUse",
				session_id: ctx.sessionManager.getSessionId(),
				tool_name: "TaskStop", // monitor_guard taskstop 按此分支处理
				tool_input: {},
			};
			const r = await runHook("monitor_guard.py", ["taskstop"], payload);
			const note = additionalContext(r.stdout) || r.stderr.trim();
			if (note) {
				return { content: [...event.content, { type: "text", text: note }] };
			}
		} catch {
			// 忽略
		}
	});

	// —— ④ Stop 桥：回合静止时检查盯盘密采样是否断链 ——
	pi.on("agent_settled", async (_event, ctx) => {
		try {
			const payload = {
				hook_event_name: "Stop",
				session_id: ctx.sessionManager.getSessionId(),
			};
			const r = await runHook("monitor_guard.py", ["stop"], payload);
			const note = additionalContext(r.stdout);
			if (note) {
				// 注入提醒并让会话继续一轮。
				// 守卫内部已按「盯盘会话」门槛过滤（非盯盘会话静默），不会造成每回合反复唤醒。
				pi.sendMessage(
					{
						customType: "trade-guard",
						content: note,
						display: true,
					},
					{ deliverAs: "followUp", triggerTurn: true },
				);
			}
		} catch {
			// 忽略
		}
	});

	// —— ⑤ 外部看护的唤醒信箱（2026-11-22 立，T202HKUS） ——
	// 场景：会话在 ET 11:03 断链后再没有任何回合，`agent_settled` 那条兜底没有触发点，
	// 于是由会话外的看护（hooks/sampling_watchdog.py，launchd 每 60 秒）往**本会话自己的**
	// tmp/wake_requests/<stag>.json 写一条请求；这里每 15 秒看一眼，读到就删掉并注入消息
	// 唤醒一轮（AI 于是能重启采样段、补缺的分析）。
	//
	// 为什么用项目自己的文件信箱而不是任何外部 CLI：项目的核心功能不该依赖项目外的工具
	// （用户 2026-11-22 立）。信箱落在各会话自己的 tmp/ 下，天然按会话隔离，不存在
	// 「投错会话」的问题；tmp/ 被清掉也只是丢一条请求，不影响任何状态。
	const WAKE_DIR = path.join(PROJECT_ROOT, "tmp", "wake_requests");
	let sessionId = (process.env.PI_SESSION_ID ?? "").trim();

	// —— ⑥ 会话心跳（2026-12-11 立，多会话并行看护的活体信号）——
	// 看护只按心跳的 pid 判活：同一市场可以并行多个会话，谁死了救谁，不再假设「一个
	// 市场只跑一个会话」。心跳写到共享 state/（worktree 的 state 软链回主仓库），看护
	// 在任一目录都能看到；正常停盯 / 退出时删掉，避免把主动关掉的会话又拉起来。
	const BEAT_DIR = path.join(PROJECT_ROOT, "state", "session_beats");
	const BEAT_MS = 15000;
	const beatStag = () => sessionId.replace(/-/g, "");
	const sessionStartedAt = Date.now();
	const writeSessionBeat = () => {
		const stag = beatStag();
		if (!stag) return;
		try {
			fs.mkdirSync(BEAT_DIR, { recursive: true });
			const file = path.join(BEAT_DIR, `${stag}.json`);
			const tmp = `${file}.tmp`;
			const now = Date.now();
			fs.writeFileSync(
				tmp,
				JSON.stringify({
					session: sessionId,
					stag,
					pid: process.pid,
					cwd: PROJECT_ROOT,
					startedAt: sessionStartedAt,
					lastBeat: Math.floor(now / 1000),
					lastBeatIso: new Date(now).toISOString(),
				}),
			);
			fs.renameSync(tmp, file);
		} catch {
			// 心跳失败不影响会话（看护会按「没有心跳」保守处理）
		}
	};
	const beatTimer = setInterval(writeSessionBeat, BEAT_MS);
	(beatTimer as unknown as { unref?: () => void }).unref?.();
	writeSessionBeat();
	pi.on("session_shutdown", async () => {
		try {
			fs.unlinkSync(path.join(BEAT_DIR, `${beatStag()}.json`));
		} catch {
			// 文件可能已不存在
		}
	});
	// 会话切换 / 启动时刷新会话 id，保证心跳与唤醒信箱始终指向当前会话
	pi.on("session_start", async (_event, ctx) => {
		try {
			sessionId = ctx.sessionManager.getSessionId();
		} catch {
			// 忽略
		}
	});

	/** 读取并消费本会话的唤醒请求；返回要给 AI 的提醒文本（无请求返回 null）。 */
	const consumeWakeRequest = (): string | null => {
		const stag = sessionId.replace(/-/g, "");
		if (!stag) return null;
		const file = path.join(WAKE_DIR, `${stag}.json`);
		try {
			if (!fs.existsSync(file)) return null;
			const raw = fs.readFileSync(file, "utf8");
			fs.unlinkSync(file); // 先删再注入：同一请求不让它触发第二轮
			const data = JSON.parse(raw) as { market?: string; gap_sec?: number; at?: string };
			const label = data.market === "HK" ? "港股" : "美股";
			const mins = Math.max(1, Math.round(Number(data.gap_sec ?? 0) / 60));
			return (
				`⚠️ 外部看护（sampling_watchdog）｜${label}盘中密采样已停约 ${mins} 分钟` +
				`（检测时间 ${data.at ?? "刚才"}）。\n` +
				`会话当时已经没有任何回合、agent_settled 兜底发不出来，所以由看护直接唤醒。\n` +
				`请立刻 background_run 起下一段密采样（标的与关键位按本场最后一份 actions 记录 / ` +
				`最后一份 monitor_log 的文件名恢复），并补上这段时间缺的分析；` +
				`若确已到停盯边界，走停盯收尾（stop_summary → keepawake_off → monitor_unregister）。\n` +
				`（若看护已自行代跑过几段，痕迹在 tmp/sampling_watchdog_takeover_${data.market ?? "US"}.log。）`
			);
		} catch {
			return null; // 请求文件写坏 / 刚被另一端改掉：本轮忽略，下次再看
		}
	};

	// 轮询间隔：默认 15 秒；`TRADE_GUARDS_WAKE_POLL_MS` 可调（自检脚本用它把间隔缩到几十毫秒，
	// 排障时也可以临时调快）。下限 20ms，避免误设成 0 把自己打成忙等。
	const WAKE_POLL_MS = (() => {
		const raw = Number(process.env.TRADE_GUARDS_WAKE_POLL_MS ?? "");
		return Number.isFinite(raw) && raw >= 20 ? raw : 15000;
	})();
	const wakeTimer = setInterval(() => {
		const note = consumeWakeRequest();
		if (!note) return;
		try {
			pi.sendMessage(
				{ customType: "sampling-wake", content: note, display: true },
				{ deliverAs: "followUp", triggerTurn: true },
			);
		} catch {
			// 注入失败不阻塞会话（下一轮看护会按冷却再投一次）
		}
	}, WAKE_POLL_MS);
	// 不因这个定时器拖住进程退出（宿主关闭时立即放行）
	(wakeTimer as unknown as { unref?: () => void }).unref?.();
}
