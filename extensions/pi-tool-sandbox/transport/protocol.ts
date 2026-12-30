/**
 * Host ↔ Sandbox Server Protocol definitions.
 * Messages are JSON Lines over stdin/stdout pipes.
 */

// ── Protocol version ────────────────────────────────────────────────────────

export const PROTOCOL_VERSION = 1;

// ── Server → Host messages ──────────────────────────────────────────────────

/** Server sends this immediately after startup */
export interface ReadyMessage {
  type: "ready";
  protocol: number;
  configHash: string;
  generation: number;
}

/** Streaming output chunk from a child bash process */
export interface DataMessage {
  type: "data";
  id: string;
  stream: "stdout" | "stderr";
  base64: string;
}

/** Command completion */
export interface ExitMessage {
  type: "exit";
  id: string;
  code: number | null;
  signal: string | null;
}

export type ServerMessage = ReadyMessage | DataMessage | ExitMessage;

// ── Host → Server messages ──────────────────────────────────────────────────

/** Execute a command */
export interface ExecRequest {
  type: "exec";
  id: string;
  command: string;
  cwd: string;
}

/** Cancel an in-flight command */
export interface CancelRequest {
  type: "cancel";
  id: string;
}

/** Graceful shutdown request */
export interface ShutdownRequest {
  type: "shutdown";
}

export type HostMessage = ExecRequest | CancelRequest | ShutdownRequest;

// ── Message parsing helpers ─────────────────────────────────────────────────

/** Parse a server message from a JSON string. Returns null for invalid JSON. */
export function parseServerMessage(line: string): ServerMessage | null {
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }

  if (!obj || typeof obj !== "object") return null;
  const o = obj as Record<string, unknown>;
  const type = o.type as string | undefined;

  switch (type) {
    case "ready": {
      const msg = o as unknown as ReadyMessage;
      if (typeof msg.protocol !== "number" || typeof msg.configHash !== "string" || typeof msg.generation !== "number") {
        return null;
      }
      return msg;
    }
    case "data": {
      const msg = o as unknown as DataMessage;
      if (typeof msg.id !== "string" || typeof msg.base64 !== "string" || (msg.stream !== "stdout" && msg.stream !== "stderr")) {
        return null;
      }
      return msg;
    }
    case "exit": {
      const msg = o as unknown as ExitMessage;
      if (typeof msg.id !== "string") return null;
      // code can be number or null; signal is string or null
      if (msg.code !== null && typeof msg.code !== "number") return null;
      if (msg.signal !== null && typeof msg.signal !== "string") return null;
      return msg;
    }
    default:
      return null; // unknown message type
  }
}

/** Serialize a host message to JSON string */
export function serializeHostMessage(msg: HostMessage): string {
  return JSON.stringify(msg);
}
