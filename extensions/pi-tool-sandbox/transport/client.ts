import { ChildProcess } from "node:child_process";
import { Buffer } from "node:buffer";
import {
  PROTOCOL_VERSION,
  parseServerMessage,
  serializeHostMessage,
  type ServerMessage,
  type HostMessage,
  type ReadyMessage,
  type DataMessage,
  type ExitMessage,
} from "./protocol.ts";

// ── Pending request state ───────────────────────────────────────────────────

export interface PendingRequest {
  resolve: (result: { exitCode: number | null }) => void;
  reject: (error: Error) => void;
  onData: (data: Buffer) => void;

  /** True once the caller's promise has settled (resolve or reject). */
  settled: boolean;
  /** True once the caller's promise was rejected because an AbortSignal fired. */
  aborted: boolean;
  /** True once a cancel message has been written for this request. */
  cancelSent: boolean;
  /** Removes any AbortSignal listener; called when request tracking ends. */
  detach?: () => void;
  /**
   * Called EXACTLY ONCE when protocol-level tracking of this request ends —
   * i.e. when the server reports its exit, the transport fails, the request
   * is dropped because a cancel could not be delivered, or the request was
   * never sent at all. This is the server-lifecycle completion signal, and
   * it is deliberately separate from the caller promise's settlement: a
   * cancelled/aborted caller rejects immediately while tracking continues
   * until the server finishes cleanup. The manager holds its per-project
   * mutex until this fires, so a new command never starts while a timed-out
   * or aborted one is still running server-side.
   */
  onComplete?: () => void;
  /** Guard so onComplete fires at most once per request. */
  trackingEnded?: boolean;
}

function abortError(): Error {
  // Preserve the existing abort error convention used by the manager and
  // the public cancel() path: a plain Error with the message "aborted".
  return new Error("aborted");
}

// ── Server ready state ──────────────────────────────────────────────────────

export interface ServerReadyInfo {
  configHash: string;
  generation: number;
}

// ── Streaming JSONL parser ──────────────────────────────────────────────────

const MAX_LINE_LENGTH = 1024 * 1024; // 1 MB max line

class LineParser {
  private buffer = "";
  private onLine: (line: string) => void;
  private onError: (err: Error) => void;

  constructor(onLine: (line: string) => void, onError: (err: Error) => void) {
    this.onLine = onLine;
    this.onError = onError;
  }

  feed(chunk: Buffer | string): void {
    const str = typeof chunk === "string" ? chunk : chunk.toString("utf-8");
    this.buffer += str;

    let endIndex: number;
    while ((endIndex = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, endIndex);
      this.buffer = this.buffer.slice(endIndex + 1);

      if (line.length > MAX_LINE_LENGTH) {
        this.onError(new Error(`Line exceeds maximum size (${MAX_LINE_LENGTH} chars)`));
        return;
      }

      if (line.length > 0) {
        this.onLine(line);
      }
    }
  }
}

// ── SandboxClient ───────────────────────────────────────────────────────────

export type SandboxClientOptions = {
  childProcess: ChildProcess;
  expectedConfigHash: string;
  generation: number;
};

export class SandboxClient {
  private child: ChildProcess;
  private pending = new Map<string, PendingRequest>();
  private parser: LineParser;
  private diagnosticsHandler: ((msg: string) => void) | null = null;
  private onServerExitHandler: ((code: number | null, signal: string | null) => void) | null = null;
  private expectedConfigHash: string;
  private serverExited = false;

  // Ready handshake state
  private readyResolve!: (info: ServerReadyInfo) => void;
  private readyReject!: (err: Error) => void;
  private readyPromise: Promise<ServerReadyInfo>;
  private readyResolved = false;

  public get isDead(): boolean {
    return this.child.closed || this.child.killed;
  }

  constructor(opts: SandboxClientOptions) {
    this.expectedConfigHash = opts.expectedConfigHash;
    this.child = opts.childProcess;

    // Create the ready promise
    this.readyPromise = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });

    // Parse protocol messages from server stdout
    this.parser = new LineParser(
      (line: string) => this.handleLine(line),
      (err: Error) => this.failAll(err),
    );

    this.child.stdout!.on("data", (chunk: Buffer) => {
      this.parser.feed(chunk);
    });

    // A broken pipe or closed server stdin must never crash the extension
    // process (unhandled 'error' event). Outstanding requests are failed so
    // nothing hangs waiting for a server that can no longer be reached.
    if (this.child.stdin) {
      this.child.stdin.on("error", () => {
        this.failAll(new Error("Sandbox transport error: server stdin is closed"));
      });
    }

    // Capture diagnostics from server stderr
    this.child.stderr!.on("data", (chunk: Buffer) => {
      const msg = chunk.toString("utf-8").trim();
      if (msg && this.diagnosticsHandler) {
        this.diagnosticsHandler(msg);
      }
    });

    // Handle process exit — reject any pending work (including requests
    // whose caller already aborted but whose server-side lifecycle is still
    // being tracked). Without this, an aborted-but-tracked request would
    // linger forever waiting for an exit message that will never arrive.
    this.child.on("exit", (code, signal) => {
      this.serverExited = true;
      this.failAll(new Error(`Sandbox server exited unexpectedly (code=${code}, signal=${signal})`));

      if (!this.readyResolved) {
        this.readyReject(new Error(`Sandbox server exited before ready (code=${code}, signal=${signal})`));
      }

      this.onServerExitHandler?.(code, signal);
    });

    // Handle spawn errors
    this.child.on("error", (err: Error) => {
      if (!this.readyResolved) {
        this.readyReject(new Error(`Bubblewrap process error: ${err.message}`));
      }
      this.failAll(new Error(`Sandbox transport error: ${err.message}`));
    });
  }

  private handleLine(line: string): void {
    const msg = parseServerMessage(line);
    if (!msg) return; // malformed or unknown — skip

    switch (msg.type) {
      case "ready":
        this.handleReady(msg as ReadyMessage);
        break;
      case "data":
        this.handleData(msg as DataMessage);
        break;
      case "exit":
        this.handleExit(msg as ExitMessage);
        break;
    }
  }

  private handleReady(msg: ReadyMessage): void {
    const expectedHash = this.expectedConfigHash;
    if (this.readyResolved) return; // already resolved
    this.readyResolved = true;

    if (msg.protocol !== PROTOCOL_VERSION) {
      const err = new Error(`Protocol version mismatch: server=${msg.protocol}, expected=${PROTOCOL_VERSION}`);
      this.readyReject(err);
      this.failAll(err);
      return;
    }

    if (msg.configHash !== expectedHash) {
      const err = new Error(
        `Config hash mismatch: server=${msg.configHash}, expected=${expectedHash}`,
      );
      this.readyReject(err);
      this.failAll(err);
      return;
    }

    this.readyResolve(msg);
  }

  private handleData(msg: DataMessage): void {
    const req = this.pending.get(msg.id);
    // Output for an unknown, completed, or aborted request is safely
    // ignored: the caller is gone, but the protocol reader keeps consuming
    // messages so subsequent commands are not disrupted.
    if (!req || req.settled || req.aborted) return;

    try {
      const data = Buffer.from(msg.base64, "base64");
      req.onData(data);
    } catch {
      if (!req.settled) {
        req.settled = true;
        req.reject(new Error(`Failed to decode base64 data for request ${msg.id}`));
        this.pending.delete(msg.id);
        req.detach?.();
        this.endTracking(req);
      }
    }
  }

  private handleExit(msg: ExitMessage): void {
    const req = this.pending.get(msg.id);
    if (!req) return; // unknown or already cleaned up — ignore

    // The protocol lifecycle is complete: stop tracking the request and
    // detach any abort listener. If the caller's promise was already
    // rejected by an abort, there is nothing to settle — the caller saw
    // the abort, and the server-side cleanup is now finished.
    this.pending.delete(msg.id);
    req.detach?.();
    if (!req.settled && !req.aborted) {
      req.settled = true;
      req.resolve({ exitCode: msg.code });
    }
    this.endTracking(req);
  }

  // ── Public API ────────────────────────────────────────────────────────────

  /** Wait for the server to be ready */
  async waitForReady(): Promise<ServerReadyInfo> {
    return this.readyPromise;
  }

  setDiagnostics(handler: (msg: string) => void): void {
    this.diagnosticsHandler = handler;
  }

  setOnExit(handler: (code: number | null, signal: string | null) => void): void {
    this.onServerExitHandler = handler;
  }

  /**
   * Send an exec request. Returns a promise that resolves with the exit code.
   *
   * When an AbortSignal is supplied:
   *  - an already-aborted signal rejects without any exec message being sent;
   *  - a signal that fires later sends exactly ONE cancel JSONL message with
   *    the same command ID and rejects the caller's promise with "aborted";
   *  - the request stays tracked until the server reports the command's exit,
   *    even though the caller's promise has already settled.
   *
   * `onComplete` (optional) fires exactly once when protocol-level tracking
   * of the request ends — the server's exit was received, the transport
   * failed, or the request was never sent/dropped. It is the
   * server-lifecycle completion signal: unlike the caller promise, it does
   * NOT fire early on abort/timeout, so callers that must not start a new
   * command until the old one is truly finished server-side (the manager's
   * per-project mutex) can await it.
   */
  exec(
    command: string,
    cwd: string,
    onData: (data: Buffer) => void,
    signal?: AbortSignal,
    onComplete?: () => void,
  ): Promise<{ exitCode: number | null }> {
    const id = `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    return new Promise((resolve, reject) => {
      const req: PendingRequest = {
        resolve,
        reject,
        onData,
        settled: false,
        aborted: false,
        cancelSent: false,
        onComplete,
      };

      // An already-aborted signal must never produce an exec request.
      if (signal?.aborted) {
        req.settled = true;
        reject(abortError());
        this.endTracking(req);
        return;
      }

      // A server that has already exited can never report this command's
      // outcome; fail fast instead of hanging on a message that will be
      // consumed by nobody.
      if (this.serverExited || this.isDead) {
        req.settled = true;
        reject(new Error("Sandbox server is no longer running"));
        this.endTracking(req);
        return;
      }

      // Track the request BEFORE writing so a cancel racing with the write
      // (same tick, or via the public cancel() path) always finds it. Both
      // the exec and a subsequent cancel travel the same JSONL stream, so
      // their ordering is preserved.
      this.pending.set(id, req);

      const msg: HostMessage = { type: "exec", id, command, cwd };
      try {
        if (!this.child.stdin) {
          throw new Error("Sandbox client stdin is not available");
        }
        this.child.stdin.write(serializeHostMessage(msg) + "\n");
      } catch (err) {
        this.pending.delete(id);
        req.settled = true;
        reject(new Error(`Failed to send exec request: ${(err as Error).message}`));
        this.endTracking(req);
        return;
      }

      // Wire cancellation. The listener is detached as soon as request
      // tracking ends (exit received, transport failure, or an undeliverable
      // cancel), so it never fires for a completed request.
      if (signal) {
        const onAbort = () => this.requestCancel(id, req);
        req.detach = () => signal.removeEventListener("abort", onAbort);
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  /**
   * Request cancellation of an in-flight command: mark the request as
   * cancellation-requested, send ONE cancel JSONL message carrying the same
   * command ID as the original exec, reject the caller's promise with the
   * existing "aborted" convention, and keep protocol-level tracking until
   * the server reports the command's exit.
   *
   * Idempotent: repeated calls (or repeated abort events) neither send
   * duplicate cancel messages nor settle the caller's promise twice.
   */
  private requestCancel(id: string, req: PendingRequest): void {
    if (req.cancelSent || req.settled) return; // duplicate abort — harmless

    req.cancelSent = true;
    req.aborted = true;

    // Deliver the cancellation over the same JSONL stream. A write failure
    // (broken pipe, closed stdin) must not pretend the command was
    // cancelled: stop tracking the request instead.
    const msg: HostMessage = { type: "cancel", id };
    let delivered = false;
    try {
      if (this.child.stdin) {
        this.child.stdin.write(serializeHostMessage(msg) + "\n");
        delivered = true;
      }
    } catch {
      delivered = false;
    }

    // Settle the caller's promise exactly once, with the abort error.
    req.settled = true;
    req.reject(abortError());

    if (!delivered) {
      // Nothing is being tracked server-side that we can observe; drop the
      // entry so no stale pending request remains.
      this.pending.delete(id);
      req.detach?.();
      this.endTracking(req);
    }
  }

  /**
   * Fire a request's onComplete exactly once, when protocol-level tracking
   * ends (see PendingRequest.onComplete). Safe to call from multiple paths
   * (exit received, transport failure, undeliverable cancel, never-sent).
   */
  private endTracking(req: PendingRequest): void {
    if (req.trackingEnded) return;
    req.trackingEnded = true;
    try {
      req.onComplete?.();
    } catch {
      // A throwing completion callback must never break protocol handling.
    }
  }

  /** Cancel an in-flight request. Idempotent; a no-op after completion. */
  cancel(id: string): void {
    const req = this.pending.get(id);
    if (req && !req.settled) {
      this.requestCancel(id, req);
    }
    // Unknown or already-settled ids: there is nothing to cancel. In
    // particular, cancelling after the command completed must not produce
    // a cancellation operation.
  }

  /** Send shutdown request */
  async shutdown(graceMs = 2000): Promise<void> {
    const msg: HostMessage = { type: "shutdown" };
    this.child.stdin?.write(serializeHostMessage(msg) + "\n");

    return new Promise((resolve) => {
      if (this.child.closed || this.child.killed) {
        resolve();
        return;
      }
      const timeout = setTimeout(() => {
        this.child.kill("SIGKILL");
        resolve();
      }, graceMs);

      this.child.once("exit", () => {
        clearTimeout(timeout);
        resolve();
      });
    });
  }

  /** Kill the underlying process immediately */
  kill(): void {
    if (!this.child.closed && !this.child.killed) {
      this.child.kill("SIGKILL");
    }
  }

  /** Fail all pending requests with an error (used on transport failure) */
  private failAll(err: Error): void {
    for (const req of this.pending.values()) {
      if (!req.settled) {
        req.settled = true;
        req.reject(err);
      }
      req.detach?.();
      this.endTracking(req);
    }
    this.pending.clear();
  }
}
