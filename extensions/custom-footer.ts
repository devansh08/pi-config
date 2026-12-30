/**
 * Custom footer extension.
 * Shows: model+provider, thinking, cwd, git branch, tokens in/out,
 *        prompt/generation speed (avg), context usage
 * Toggle with: /custom-footer
 */

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { spawn } from "node:child_process";

// ── Git helpers (cached) ─────────────────────────────────────────────────

const GIT_CACHE_MS = 1000;

let cachedBranch: string | null = null;
let gitFetchedAt = 0;
let gitFetching = false;

function fetchBranch(): Promise<string | null> {
  return new Promise((resolve) => {
    const proc = spawn("git", ["branch", "--show-current"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    const done = (r: string | null) => {
      clearTimeout(id);
      resolve(r);
    };
    proc.stdout.on("data", (d) => (out += d.toString()));
    proc.on("close", (c) => done(c === 0 ? out.trim() || null : null));
    proc.on("error", () => done(null));
    const id = setTimeout(() => {
      proc.kill();
      done(null);
    }, 300);
  });
}

/** Returns the cached branch, refreshing asynchronously when stale. */
function getGitBranch(): string | null {
  const now = Date.now();
  if (!gitFetching && now - gitFetchedAt >= GIT_CACHE_MS) {
    gitFetching = true;
    fetchBranch().then((branch) => {
      const changed = branch !== cachedBranch;
      cachedBranch = branch;
      gitFetchedAt = Date.now();
      gitFetching = false;
      // Only re-render if the branch actually changed
      if (changed) tuiRef?.requestRender();
    });
  }
  return cachedBranch;
}

// ── TPS engine (average speeds) ──────────────────────────────────────────

class TPSEngine {
  private _isStreaming = false;
  private _tokenCount = 0;
  private _startTime = 0;
  private _endTime = 0;
  private _firstTokenTime = 0; // ms since epoch when first token arrived
  private _promptTokens = 0; // persists across turns
  private _prefillMs = 0; // last completed turn's prefill time

  /** Time from message_start to first output token (ms) */
  private get livePrefillMs(): number {
    if (!this._firstTokenTime || this._startTime === 0) return 0;
    return this._firstTokenTime - this._startTime;
  }

  /** Streaming duration: first token → now/end (ms) */
  private get streamingMs(): number {
    if (this._firstTokenTime === 0) return 0;
    const end = this._isStreaming ? Date.now() : this._endTime;
    return end - this._firstTokenTime;
  }

  /** Average generation speed: output tokens / streaming duration */
  get tps(): number {
    const s = this.streamingMs / 1000;
    return s === 0 ? 0 : this._tokenCount / s;
  }

  /** Prompt processing speed: prompt tokens / prefill time */
  get promptSpeed(): number {
    const ms = this.livePrefillMs || this._prefillMs;
    const s = ms / 1000;
    return s === 0 || this._promptTokens === 0 ? 0 : this._promptTokens / s;
  }

  start() {
    this._isStreaming = true;
    this._tokenCount = 0;
    this._startTime = Date.now();
    this._endTime = this._startTime;
    this._firstTokenTime = 0;
  }

  markFirstToken() {
    if (this._firstTokenTime === 0) {
      this._firstTokenTime = Date.now();
    }
  }

  recordToken() {
    if (this._isStreaming) this._tokenCount++;
  }

  setPromptTokens(tokens: number) {
    if (tokens <= 0) return;
    this._promptTokens = tokens;
    if (this.livePrefillMs > 0) {
      this._prefillMs = this.livePrefillMs;
    }
  }

  stop() {
    if (!this._isStreaming) return;
    this._isStreaming = false;
    this._endTime = Date.now();
  }
}

// ── Token helpers ────────────────────────────────────────────────────────

function fmt(n: number): string {
  if (n < 1000) return `${n}`.padStart(3, "0");
  if (n < 10000) return `${(n / 1000).toFixed(1)}k`;
  return `${Math.round(n / 1000)}k`;
}

/** Format a speed; only switch to ktok/s once above 1000 tok/s */
function fmtSpeed(n: number): string {
  return n >= 1000
    ? `${(n / 1000).toFixed(1)} ktok/s`
    : `${Math.round(n)} tok/s`;
}

// ── Session usage (cached, recomputed on events) ─────────────────────────

let sessionEvents: any[] = [];
let usage = { input: 0, output: 0 };

function recomputeUsage() {
  let input = 0,
    output = 0;
  for (const e of sessionEvents) {
    if (e.type !== "message" || e.message?.role !== "assistant") continue;
    const m = e.message as AssistantMessage;
    if (m.stopReason === "error" || m.stopReason === "aborted") continue;
    const u = (m.usage as any) ?? {};
    if (typeof u.input === "number") input += u.input;
    if (typeof u.output === "number") output += u.output;
  }
  usage = { input, output };
}

function refreshSession(ctx: any) {
  sessionEvents = ctx.sessionManager?.getBranch?.() ?? [];
  recomputeUsage();
}

// ── Main extension ───────────────────────────────────────────────────────

let ctxRef: any = null;
let piRef: ExtensionAPI | null = null;
let tuiRef: any = null;
let footerHandle: any = null;
let firstTokenMarked = false;
const tpsEngine = new TPSEngine();

export default function (pi: ExtensionAPI) {
  piRef = pi;

  pi.on("session_start", (_event, ctx) => {
    ctxRef = ctx;
    refreshSession(ctx);
    gitFetchedAt = 0;
    enableFooter(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    ctxRef = ctx;
    refreshSession(ctx);
    requestRender();
  });

  pi.on("message_end", (event, ctx) => {
    refreshSession(ctx);
    if (event.message?.role === "assistant") {
      const u = (event.message as AssistantMessage).usage as any;
      if (u && typeof u.input === "number") {
        tpsEngine.setPromptTokens(u.input);
      }
      tpsEngine.stop();
    }
    requestRender();
  });

  pi.on("model_select", (_event, ctx) => {
    ctxRef = ctx;
    requestRender();
  });

  pi.on("thinking_level_select", () => {
    requestRender();
  });

  pi.on("tool_result", () => {
    // Git branch may change after tool actions
    gitFetchedAt = 0;
    requestRender();
  });

  pi.on("message_start", (event) => {
    if (event.message?.role !== "assistant") return;
    firstTokenMarked = false;
    tpsEngine.start();
    requestRender();
  });

  pi.on("message_update", (event) => {
    const ev = event.assistantMessageEvent;
    if (ev && (ev.type === "text_delta" || ev.type === "thinking_delta")) {
      if (!firstTokenMarked) {
        tpsEngine.markFirstToken();
        firstTokenMarked = true;
      }
      tpsEngine.recordToken();
      requestRender();
    }
  });

  pi.registerCommand("custom-footer", {
    description: "Toggle custom footer (shows model, tokens, git, context)",
    handler: async (_args, ctx) => {
      if (footerHandle) {
        ctx.ui.setFooter(undefined);
        footerHandle = null;
        ctx.ui.notify("Custom footer disabled", "info");
      } else {
        enableFooter(ctx);
      }
    },
  });
}

function enableFooter(ctx: any) {
  footerHandle = ctx.ui.setFooter((tui, theme, footerData) => {
    tuiRef = tui;
    return {
      dispose: footerData.onBranchChange?.(() => tui.requestRender()),
      invalidate() {},
      render(width: number): string[] {
        return [renderFooter(ctxRef, theme, width)];
      },
    };
  });
}

function renderFooter(ctx: any, theme: any, width: number): string {
  const sep = theme.fg("dim", " • ");

  // Model (with provider)
  const provider = ctx.model?.provider;
  const model = ctx.model?.name || ctx.model?.id || "no-model";
  const modelStr = provider
    ? `${theme.fg("dim", provider)}${theme.fg("dim", "/")}${theme.fg("accent", model)}`
    : theme.fg("accent", model);

  // Thinking level
  const thinkingLevel = piRef?.getThinkingLevel?.() || "off";
  const thinkStr = theme.fg(
    `thinking${thinkingLevel.charAt(0).toUpperCase() + thinkingLevel.slice(1)}`,
    thinkingLevel,
  );

  // CWD
  const cwd = (ctx.cwd || process.cwd()).replace(process.env.HOME || "", "~");
  const cwdStr = theme.fg("dim", cwd);

  // Git branch
  const branch = getGitBranch();
  const gitStr = branch ? theme.fg("accent", branch) : "";

  // Tokens
  const tokensStr = `I: ${fmt(usage.input)} O: ${fmt(usage.output)}`;

  // Speeds (averages)
  let tpsStr = "";
  const ppSpeed = tpsEngine.promptSpeed;
  const genTps = tpsEngine.tps;
  const speedParts: string[] = [];
  if (ppSpeed > 0) speedParts.push(`PP: ${fmtSpeed(ppSpeed)}`);
  if (genTps > 0) speedParts.push(`TG: ${fmtSpeed(genTps)}`);
  if (speedParts.length) tpsStr = speedParts.join(" ");

  // Context
  const coreUsage = ctx.getContextUsage?.();
  let ctxPct = 0,
    ctxWindow = 0;
  if (coreUsage) {
    ctxWindow = coreUsage.contextWindow || 0;
    ctxPct =
      coreUsage.percent ??
      (ctxWindow > 0 ? (coreUsage.tokens / ctxWindow) * 100 : 0);
  }
  const ctxStr =
    ctxWindow > 0
      ? theme.fg(
          ctxPct > 66 ? "error" : ctxPct > 33 ? "warning" : "success",
          `${fmt(coreUsage.tokens)}/${fmt(ctxWindow)} (${ctxPct.toFixed(1)}%)`,
        )
      : "";

  // Left side: context, tokens, speeds
  const leftParts: string[] = [];
  if (ctxStr) leftParts.push(ctxStr);
  leftParts.push(tokensStr);
  if (tpsStr) leftParts.push(tpsStr);
  const left = leftParts.join(sep);

  // Right side: git, cwd, thinking, model
  const rightParts: string[] = [];
  if (gitStr) rightParts.push(gitStr);
  rightParts.push(cwdStr);
  rightParts.push(thinkStr);
  rightParts.push(modelStr);
  const right = rightParts.join(sep);

  // Pad between left and right
  const totalWidth = visibleWidth(left) + visibleWidth(right);
  const pad = " ".repeat(Math.max(1, width - totalWidth));

  return truncateToWidth(left + pad + right, width);
}

// ── Render throttling ────────────────────────────────────────────────────

let renderTimeout: ReturnType<typeof setTimeout> | null = null;
function requestRender() {
  if (renderTimeout) {
    clearTimeout(renderTimeout);
  }
  renderTimeout = setTimeout(() => {
    renderTimeout = null;
    tuiRef?.requestRender();
  }, 50);
}