/**
 * Two-line status bar for Pi.
 *
 * Line 1: directory path | git branch
 * Line 2: model | thinking level | mode (auto/manual/plan) | context usage | cost | credit | session duration
 *
 * Also provides `/mode [auto|manual|plan]` to switch the permission mode.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { Key, truncateToWidth } from "@earendil-works/pi-tui";

type CreditInfo = {
	limit: number | null;
	remaining: number | null;
	accountRemaining: number | null;
};

const CREDIT_REFRESH_MS = 60_000;

async function loadOpenRouterKey(): Promise<string | null> {
	const authPath =
		process.env.PI_AUTH_FILE ?? join(process.env.HOME || homedir(), ".pi", "agent", "auth.json");
	try {
		const raw = await readFile(authPath, "utf8");
		const parsed = JSON.parse(raw) as { openrouter?: { key?: unknown } };
		const key = parsed.openrouter?.key;
		return typeof key === "string" && key ? key : null;
	} catch {
		return null;
	}
}

async function fetchOpenRouterCredits(): Promise<CreditInfo | null> {
	const key = await loadOpenRouterKey();
	if (!key) return null;

	const headers = { Authorization: `Bearer ${key}` };
	try {
		const [keyRes, creditsRes] = await Promise.all([
			fetch("https://openrouter.ai/api/v1/key", { headers, signal: AbortSignal.timeout(10_000) }),
			fetch("https://openrouter.ai/api/v1/credits", { headers, signal: AbortSignal.timeout(10_000) }),
		]);

		if (!keyRes.ok) return null;
		const keyJson = (await keyRes.json()) as {
			data?: { limit?: number | null; limit_remaining?: number | null };
		};
		const keyData = keyJson.data;
		if (!keyData) return null;

		let accountRemaining: number | null = null;
		if (creditsRes.ok) {
			const creditsJson = (await creditsRes.json()) as {
				data?: { total_credits?: number; total_usage?: number };
			};
			const c = creditsJson.data;
			if (typeof c?.total_credits === "number" && typeof c?.total_usage === "number") {
				accountRemaining = c.total_credits - c.total_usage;
			}
		}

		const limit = typeof keyData.limit === "number" ? keyData.limit : null;
		const remaining = typeof keyData.limit_remaining === "number" ? keyData.limit_remaining : null;
		if (limit == null && remaining == null && accountRemaining == null) return null;
		return { limit, remaining, accountRemaining };
	} catch {
		return null;
	}
}

function formatMoney(value: number): string {
	return `$${value.toFixed(2)}`;
}

function formatPath(cwd: string): string {
	const home = process.env.HOME || process.env.USERPROFILE;
	if (!home) return cwd;

	const resolvedCwd = resolve(cwd);
	const resolvedHome = resolve(home);
	const rel = relative(resolvedHome, resolvedCwd);
	const insideHome =
		rel === "" ||
		(rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));

	if (!insideHome) return cwd;
	return rel === "" ? "~" : `~${sep}${rel}`;
}

function formatTokens(count: number): string {
	if (count < 1000) return `${Math.round(count)}`;
	if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
	return `${Math.round(count / 1_000_000)}M`;
}

function formatDuration(ms: number): string {
	const totalMinutes = Math.max(0, Math.floor(ms / 60_000));
	if (totalMinutes < 60) return `${totalMinutes}m`;

	const hours = Math.floor(totalMinutes / 60);
	const remainingMinutes = totalMinutes % 60;
	if (hours < 24) return `${hours}h ${String(remainingMinutes).padStart(2, "0")}m`;

	const days = Math.floor(hours / 24);
	const remainingHours = hours % 24;
	return `${days}d ${String(remainingHours).padStart(2, "0")}h`;
}

function totalCost(entries: readonly SessionEntry[]): number {
	let cost = 0;

	for (const entry of entries) {
		if (entry.type === "usage") {
			cost += entry.usage.cost.total;
		} else if (entry.type === "message") {
			const message = entry.message;
			if (message.role === "assistant") {
				cost += message.usage.cost.total;
			} else if (message.role === "toolResult" && message.usage) {
				cost += message.usage.cost.total;
			}
		} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
			cost += entry.usage.cost.total;
		}
	}

	return cost;
}

function thinkingColor(level: string) {
	switch (level) {
		case "off":
			return "thinkingOff";
		case "minimal":
			return "thinkingMinimal";
		case "low":
			return "thinkingLow";
		case "medium":
			return "thinkingMedium";
		case "high":
			return "thinkingHigh";
		case "xhigh":
			return "thinkingXhigh";
		case "max":
			return "thinkingMax";
		default:
			return "thinkingMedium";
	}
}

type PermissionMode = "auto" | "manual" | "plan";
const MODES: PermissionMode[] = ["auto", "manual", "plan"];
const MODE_ENTRY = "beautiful-status-mode";
const SAFE_TOOLS = new Set(["read", "grep", "find", "ls"]);
const SAFE_BASH = [
	/^\s*cat\b/, /^\s*head\b/, /^\s*tail\b/, /^\s*less\b/, /^\s*more\b/,
	/^\s*grep\b/, /^\s*find\b/, /^\s*ls\b/, /^\s*pwd\b/, /^\s*echo\b/,
	/^\s*printf\b/, /^\s*wc\b/, /^\s*sort\b/, /^\s*uniq\b/, /^\s*diff\b/,
	/^\s*file\b/, /^\s*stat\b/, /^\s*du\b/, /^\s*df\b/, /^\s*tree\b/,
	/^\s*which\b/, /^\s*whereis\b/, /^\s*type\b/, /^\s*env\b/, /^\s*printenv\b/,
	/^\s*uname\b/, /^\s*whoami\b/, /^\s*id\b/, /^\s*date\b/, /^\s*cal\b/,
	/^\s*uptime\b/, /^\s*ps\b/, /^\s*top\b/, /^\s*htop\b/, /^\s*free\b/,
	/^\s*git\s+(status|log|diff|show|branch|remote|config\s+--get)\b/i,
	/^\s*git\s+ls-/i, /^\s*npm\s+(list|ls|view|info|search|outdated|audit)\b/i,
	/^\s*yarn\s+(list|info|why|audit)\b/i, /^\s*node\s+--version\b/i,
	/^\s*python\s+--version\b/i, /^\s*curl\b/i, /^\s*wget\s+-O\s*-\b/i,
	/^\s*jq\b/, /^\s*sed\s+-n\b/, /^\s*awk\b/, /^\s*rg\b/, /^\s*fd\b/,
	/^\s*bat\b/, /^\s*eza\b/,
];
const DESTRUCTIVE_BASH = [
	/\brm\b/i, /\brmdir\b/i, /\bmv\b/i, /\bcp\b/i, /\bmkdir\b/i, /\btouch\b/i,
	/\bchmod\b/i, /\bchown\b/i, /\bchgrp\b/i, /\bln\b/i, /\btee\b/i, /\btruncate\b/i,
	/\bdd\b/i, /\bshred\b/i, /(^|[^<])>(?!>)/, />>/,
	/\bnpm\s+(install|uninstall|update|ci|link|publish)\b/i,
	/\byarn\s+(add|remove|install|publish)\b/i,
	/\bpnpm\s+(add|remove|install|publish)\b/i,
	/\bpip\s+(install|uninstall)\b/i,
	/\bapt(-get)?\s+(install|remove|purge|update|upgrade)\b/i,
	/\bbrew\s+(install|uninstall|upgrade)\b/i,
	/\bgit\s+(add|commit|push|pull|merge|rebase|reset|checkout|branch\s+-[dD]|stash|cherry-pick|revert|tag|init|clone)\b/i,
	/\bsudo\b/i, /\bsu\b/i, /\bkill\b/i, /\bpkill\b/i, /\bkillall\b/i,
	/\breboot\b/i, /\bshutdown\b/i,
	/\bsystemctl\s+(start|stop|restart|enable|disable)\b/i,
	/\bservice\s+\S+\s+(start|stop|restart)\b/i,
	/\b(vim?|nano|emacs|code|subl)\b/i,
];

function isSafeBash(command: string): boolean {
	const destructive = DESTRUCTIVE_BASH.some((pattern) => pattern.test(command));
	const safe = SAFE_BASH.some((pattern) => pattern.test(command));
	return !destructive && safe;
}

function isMutatingTool(toolName: string): boolean {
	if (SAFE_TOOLS.has(toolName)) return false;
	if (toolName === "bash" || toolName === "powershell") return true;
	if (toolName === "edit" || toolName === "write") return true;
	return true;
}

export default function (pi: ExtensionAPI) {
	const fallbackStart = Date.now();
	let currentMode: PermissionMode = "auto";
	let requestFooterRender: (() => void) | undefined;
	let creditInfo: CreditInfo | null = null;
	let creditFetching = false;

	function setMode(mode: PermissionMode, ctx?: ExtensionContext, persist = true): void {
		currentMode = mode;
		if (persist) pi.appendEntry(MODE_ENTRY, { mode });
		requestFooterRender?.();
		ctx?.ui.notify(`Mode: ${mode}`, "info");
	}

	function cycleMode(ctx: ExtensionContext): void {
		const next = MODES[(MODES.indexOf(currentMode) + 1) % MODES.length];
		setMode(next, ctx);
	}

	pi.registerCommand("mode", {
		description: "Switch permission mode: auto, manual, or plan",
		handler: async (args, ctx) => {
			const requested = args.trim().toLowerCase();
			if (requested) {
				if (!MODES.includes(requested as PermissionMode)) {
					ctx.ui.notify(`Unknown mode "${requested}". Use auto, manual, or plan.`, "warning");
					return;
				}
				setMode(requested as PermissionMode, ctx);
				return;
			}
			cycleMode(ctx);
		},
	});

	pi.registerShortcut(Key.shift("tab"), {
		description: "Cycle permission mode (auto/manual/plan)",
		handler: async (ctx) => cycleMode(ctx),
	});

	pi.on("tool_call", async (event, ctx) => {
		if (currentMode === "auto") return;

		if (currentMode === "plan") {
			if (event.toolName === "edit" || event.toolName === "write" || event.toolName === "powershell") {
				return { block: true, reason: `Plan mode: ${event.toolName} is disabled.` };
			}
			if (isToolCallEventType("bash", event)) {
				if (!isSafeBash(event.input.command)) {
					return {
						block: true,
						reason: `Plan mode: read-only commands only. Blocked command: ${event.input.command}`,
					};
				}
			}
			return;
		}

		// manual mode: confirm mutating tool calls
		if (currentMode === "manual" && isMutatingTool(event.toolName)) {
			if (!ctx.hasUI) {
				return { block: true, reason: `Manual mode: ${event.toolName} requires approval (no UI available).` };
			}
			const detail =
				isToolCallEventType("bash", event)
					? event.input.command
					: JSON.stringify(event.input).slice(0, 500);
			const ok = await ctx.ui.confirm("Allow tool call?", `${event.toolName}: ${detail}`);
			if (!ok) return { block: true, reason: "Blocked by user (manual mode)" };
		}
	});

	pi.on("session_start", async (_event, ctx) => {
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type === "custom" && entry.customType === MODE_ENTRY) {
				const data = entry.data as { mode?: unknown } | undefined;
				if (data && MODES.includes(data.mode as PermissionMode)) {
					currentMode = data.mode as PermissionMode;
				}
			}
		}

		ctx.ui.setFooter((tui, theme, footerData) => {
			requestFooterRender = () => tui.requestRender();
			const unsubscribe = footerData.onBranchChange(() => tui.requestRender());
			const timer = setInterval(() => tui.requestRender(), 1000);

			const refreshCredits = async () => {
				if (creditFetching) return;
				creditFetching = true;
				const next = await fetchOpenRouterCredits();
				creditFetching = false;
				if (next !== creditInfo) {
					creditInfo = next;
					tui.requestRender();
				}
			};
			void refreshCredits();
			const creditTimer = setInterval(refreshCredits, CREDIT_REFRESH_MS);

			const sep = () => theme.fg("dim", "  │  ");

			return {
				dispose() {
					unsubscribe();
					clearInterval(timer);
					clearInterval(creditTimer);
					if (requestFooterRender) requestFooterRender = undefined;
				},
				invalidate() {},
				render(width: number): string[] {
					// ── Line 1: directory path | git branch ─────────────────────────────
					const pathText = formatPath(ctx.sessionManager.getCwd());
					const branch = footerData.getGitBranch();

					const line1Parts = [
						theme.fg("accent", theme.bold(pathText)),
						sep(),
						branch
							? branch === "detached"
								? theme.fg("warning", "⎇ detached")
								: theme.fg("success", `⎇ ${branch}`)
							: theme.fg("dim", "no git"),
					];

					// ── Line 2: model | thinking | mode | context | price | duration ─────
					const model = ctx.model;
					const modelText = model
						? `${theme.fg("muted", `${model.provider}/`)}${theme.fg("accent", theme.bold(model.id))}`
						: theme.fg("dim", "no model");

					const level = ctx.thinkingLevel ?? "off";
					const thinkingText =
						theme.fg("dim", "thinking:") + theme.fg(thinkingColor(level) as never, level);

					// The bundled plan-mode extension owns /plan state; reflect it in the footer.
					let effectiveMode: PermissionMode = currentMode;
					for (const entry of ctx.sessionManager.getEntries()) {
						if (entry.type === "custom" && entry.customType === "plan-mode") {
							const data = entry.data as { enabled?: unknown; executing?: unknown } | undefined;
							if (data?.executing) effectiveMode = currentMode;
							else if (data?.enabled) effectiveMode = "plan";
						}
					}
					const modeColor =
						effectiveMode === "auto" ? "success" : effectiveMode === "manual" ? "warning" : "accent";
					const modeText = theme.fg("dim", "mode:") + theme.fg(modeColor, effectiveMode);

					const usage = ctx.getContextUsage();
					const contextWindow = usage?.contextWindow ?? model?.contextWindow ?? 0;
					const percent = usage?.percent;
					const tokens = usage?.tokens;
					const percentText = percent == null ? "?" : `${percent.toFixed(1)}%`;
					const contextColor =
						percent != null && percent > 90
							? "error"
							: percent != null && percent > 70
								? "warning"
								: "success";
					const contextText =
						theme.fg("dim", "ctx:") +
						theme.fg(contextColor, percentText) +
						theme.fg(
							"muted",
							` ${tokens == null ? "?" : formatTokens(tokens)}/${formatTokens(contextWindow)}`,
						);

					const cost = totalCost(ctx.sessionManager.getEntries());
					const costText = theme.fg("dim", "cost:") + theme.fg(cost > 0 ? "text" : "muted", `$${cost.toFixed(3)}`);

					let creditText: string | null = null;
					if (creditInfo) {
						const remaining = creditInfo.limit != null ? creditInfo.remaining : creditInfo.accountRemaining;
						if (remaining != null) {
							const ratio = creditInfo.limit ? remaining / creditInfo.limit : null;
							const creditColor =
								remaining <= 0
									? "error"
									: ratio != null && ratio < 0.2
										? "warning"
										: "text";
							const value =
								creditInfo.limit != null
									? `${formatMoney(remaining)}/${formatMoney(creditInfo.limit)}`
									: formatMoney(remaining);
							creditText = theme.fg("dim", "credit:") + theme.fg(creditColor, value);
						}
					}

					const header = ctx.sessionManager.getHeader();
					const startedAt = header?.timestamp ? Date.parse(header.timestamp) : Number.NaN;
					const startMs = Number.isFinite(startedAt) ? startedAt : fallbackStart;
					const durationText =
						theme.fg("dim", "time:") + theme.fg("muted", formatDuration(Date.now() - startMs));

					const line2 = [
						modelText,
						thinkingText,
						modeText,
						contextText,
						costText,
						creditText,
						durationText,
					].filter((part): part is string => part != null).join(sep());

					return [
						truncateToWidth(line1Parts.join(""), width, theme.fg("dim", "…")),
						truncateToWidth(line2, width, theme.fg("dim", "…")),
					];
				},
			};
		});
	});
}
