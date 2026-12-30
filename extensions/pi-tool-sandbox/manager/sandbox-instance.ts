import { ChildProcess } from "node:child_process";
import { rmSync, existsSync } from "node:fs";
import { SandboxClient, type ServerReadyInfo } from "../transport/client.ts";
import type { WorkspaceIdentity } from "../workspace/identity.ts";

export type SandboxInstanceState =
  | { state: "starting" }
  | { state: "ready"; info: ServerReadyInfo }
  | { state: "restarting" }
  | { state: "stopping" }
  | { state: "failed"; error: string };

export interface SandboxInstance {
  readonly projectPath: string;
  readonly configHash: string;
  readonly generation: number;
  readonly tempDirectory: string;
  readonly process: ChildProcess;
  readonly client: SandboxClient;
  readonly state: SandboxInstanceState;
  /**
   * The session workspace identity this instance was created for.
   * `null` only in the transitional state where no session workspace has
   * been established (a manager used outside a Pi session, e.g. tests).
   * Sandbox REUSE requires this to match the manager's workspace identity:
   * instances from different workspaces must never be shared.
   */
  readonly workspace: WorkspaceIdentity | null;

  /** Dispose of this instance, cleaning up resources */
  dispose(): Promise<void>;
}

export class SandboxInstanceImpl implements SandboxInstance {
  public readonly projectPath: string;
  public readonly configHash: string;
  public readonly generation: number;
  public readonly tempDirectory: string;
  public readonly process: ChildProcess;
  public readonly client: SandboxClient;
  public readonly workspace: WorkspaceIdentity | null;
  private _state: SandboxInstanceState;
  private disposed = false;

  constructor(opts: {
    projectPath: string;
    configHash: string;
    generation: number;
    tempDirectory: string;
    process: ChildProcess;
    client: SandboxClient;
    workspace?: WorkspaceIdentity | null;
  }) {
    this.projectPath = opts.projectPath;
    this.configHash = opts.configHash;
    this.generation = opts.generation;
    this.tempDirectory = opts.tempDirectory;
    this.process = opts.process;
    this.client = opts.client;
    this.workspace = opts.workspace ?? null;
    this._state = { state: "starting" };
  }

  get state(): SandboxInstanceState {
    return this._state;
  }

  set state(value: SandboxInstanceState) {
    this._state = value;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    // Stop accepting new requests
    this._state = { state: "stopping" };

    try {
      // Try graceful shutdown first
      await this.client.shutdown(2000).catch(() => {});
    } catch {
      // Ignore shutdown errors
    }

    // Force kill if still alive
    if (!this.process.closed && !this.process.killed) {
      this.process.kill("SIGKILL");
    }

    // Wait briefly for process exit
    await new Promise<void>((resolve) => {
      if (this.process.closed || this.process.killed) {
        resolve();
        return;
      }
      this.process.once("exit", () => resolve());
      setTimeout(resolve, 1000);
    });

    // Clean up temp directory
    try {
      if (existsSync(this.tempDirectory)) {
        rmSync(this.tempDirectory, { recursive: true, force: true, maxRetries: 3 });
      }
    } catch {
      // Best-effort cleanup — don't throw
    }
  }
}
