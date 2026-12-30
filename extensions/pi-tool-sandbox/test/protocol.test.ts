/**
 * Tests for the protocol message parsing.
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import {
  parseServerMessage,
  serializeHostMessage,
  PROTOCOL_VERSION,
  type HostMessage,
} from "../transport/protocol.ts";

describe("parseServerMessage", () => {
  it("parses a ready message", () => {
    const json = JSON.stringify({ type: "ready", protocol: 1, configHash: "abc123", generation: 1 });
    const msg = parseServerMessage(json);
    assert.ok(msg !== null);
    assert.equal(msg!.type, "ready");
    assert.equal((msg as any).protocol, 1);
    assert.equal((msg as any).configHash, "abc123");
    assert.equal((msg as any).generation, 1);
  });

  it("parses a data message", () => {
    const json = JSON.stringify({ type: "data", id: "req-001", stream: "stdout", base64: "SGVsbG8K" });
    const msg = parseServerMessage(json);
    assert.ok(msg !== null);
    assert.equal(msg!.type, "data");
    assert.equal((msg as any).id, "req-001");
    assert.equal((msg as any).stream, "stdout");
    assert.equal((msg as any).base64, "SGVsbG8K");
  });

  it("parses an exit message with code", () => {
    const json = JSON.stringify({ type: "exit", id: "req-001", code: 0, signal: null });
    const msg = parseServerMessage(json);
    assert.ok(msg !== null);
    assert.equal(msg!.type, "exit");
    assert.equal((msg as any).code, 0);
    assert.equal((msg as any).signal, null);
  });

  it("parses an exit message with signal", () => {
    const json = JSON.stringify({ type: "exit", id: "req-001", code: null, signal: "SIGKILL" });
    const msg = parseServerMessage(json);
    assert.ok(msg !== null);
    assert.equal((msg as any).code, null);
    assert.equal((msg as any).signal, "SIGKILL");
  });

  it("rejects malformed JSON", () => {
    assert.equal(parseServerMessage("{invalid"), null);
    assert.equal(parseServerMessage(""), null);
    assert.equal(parseServerMessage("not json at all"), null);
  });

  it("rejects unknown message types", () => {
    const msg = parseServerMessage(JSON.stringify({ type: "unknown" }));
    assert.equal(msg, null);
  });

  it("rejects data messages with invalid stream", () => {
    const json = JSON.stringify({ type: "data", id: "req-001", stream: "invalid", base64: "abc" });
    assert.equal(parseServerMessage(json), null);
  });

  it("rejects exit messages with invalid code type", () => {
    const json = JSON.stringify({ type: "exit", id: "req-001", code: "zero", signal: null });
    assert.equal(parseServerMessage(json), null);
  });
});

describe("serializeHostMessage", () => {
  it("serializes an exec request", () => {
    const msg: HostMessage = { type: "exec", id: "req-001", command: "ls -la", cwd: "/home/user" };
    const json = serializeHostMessage(msg);
    const parsed = JSON.parse(json);
    assert.equal(parsed.type, "exec");
    assert.equal(parsed.id, "req-001");
    assert.equal(parsed.command, "ls -la");
    assert.equal(parsed.cwd, "/home/user");
  });

  it("serializes a cancel request", () => {
    const msg: HostMessage = { type: "cancel", id: "req-001" };
    const json = serializeHostMessage(msg);
    const parsed = JSON.parse(json);
    assert.equal(parsed.type, "cancel");
    assert.equal(parsed.id, "req-001");
  });

  it("serializes a shutdown request", () => {
    const msg: HostMessage = { type: "shutdown" };
    const json = serializeHostMessage(msg);
    const parsed = JSON.parse(json);
    assert.equal(parsed.type, "shutdown");
  });
});

describe("protocol version", () => {
  it("is defined as 1", () => {
    assert.equal(PROTOCOL_VERSION, 1);
  });
});
