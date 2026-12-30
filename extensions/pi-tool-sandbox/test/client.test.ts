/**
 * Host-side client tests for the AbortSignal → JSONL cancellation lifecycle.
 *
 * These tests drive a SandboxClient against a fake in-process server and
 * verify BOTH lifecycles:
 *   - caller lifecycle: the exec promise settles exactly once (rejects with
 *     the "aborted" convention when the signal fires, resolves normally
 *     otherwise);
 *   - protocol lifecycle: exactly one cancel JSONL message per request, with
 *     the same command ID as the exec, internal request tracking retained
 *     until the server reports the exit (or the transport fails), and
 *     listener cleanup afterwards.
 *
 * Cancellation lifecycle coverage:
 *   - already-aborted signals (never send exec)
 *   - abort while running / immediately after submission / after completion
 *   - repeated abort events
 *   - cancel message content and ID correlation
 *   - pending-request and listener cleanup
 *   - output arriving after abort
 *   - server disconnection during cancellation
 *   - cancellation message transmission failure
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import {
  SandboxClient,
  type PendingRequest,
} from "../transport/client.ts";
import { PROTOCOL_VERSION } from "../transport/protocol.ts";

const EXPECTED_HASH = "test-client-hash";

// ── Harness ─────────────────────────────────────────────────────────────────

type StdinMode = "recording" | "throw-after" | "missing";

interface Harness {
  client: SandboxClient;
  child: EventEmitter;
  /** Every line written to the server stdin, in order. */
  writes: string[];
  /** Push a server → host protocol message onto the fake stdout. */
  feed(msg: Record<string, unknown>): void;
}

function createHarness(stdinMode: StdinMode = "recording", throwAfter = Infinity): Harness {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    stdin?: unknown;
    closed: boolean;
    killed: boolean;
    kill: () => boolean;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.closed = false;
  child.killed = false;
  child.kill = () => {
    child.closed = true;
    child.killed = true;
    return true;
  };

  const writes: string[] = [];

  if (stdinMode === "recording") {
    const stdin = new Writable({
      write(chunk: Buffer | string, _encoding, callback) {
        writes.push(typeof chunk === "string" ? chunk : chunk.toString("utf-8"));
        callback();
      },
    });
    child.stdin = stdin;
  } else if (stdinMode === "throw-after") {
    // Succeeds for the first `throwAfter` writes, then throws synchronously
    // (broken pipe / closed stdin simulation).
    child.stdin = {
      write(data: string): boolean {
        if (writes.length >= throwAfter) {
          throw new Error("EPIPE: broken pipe");
        }
        writes.push(data);
        return true;
      },
      on(): unknown {
        return undefined;
      },
    };
  } else {
    child.stdin = undefined;
  }

  const client = new SandboxClient({
    childProcess: child as never,
    expectedConfigHash: EXPECTED_HASH,
    generation: 1,
  });

  // Complete the ready handshake so the client is fully operational.
  child.stdout.write(
    JSON.stringify({
      type: "ready",
      protocol: PROTOCOL_VERSION,
      configHash: EXPECTED_HASH,
      generation: 1,
    }) + "\n",
  );

  return {
    client,
    child,
    writes,
    feed(msg) {
      child.stdout.write(JSON.stringify(msg) + "\n");
    },
  };
}

/** Let the fake streams deliver buffered data to the client. */
async function tick(): Promise<void> {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
}

/** Parse the host → server messages written so far. */
function parsedWrites(h: Harness): Array<Record<string, unknown>> {
  return h.writes.map((line) => JSON.parse(line.trim()));
}

function pendingSize(h: Harness): number {
  return (h.client as unknown as { pending: Map<string, PendingRequest> }).pending.size;
}

function dataMessage(id: string, text: string): Record<string, unknown> {
  return {
    type: "data",
    id,
    stream: "stdout",
    base64: Buffer.from(text, "utf-8").toString("base64"),
  };
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe("SandboxClient — exec basics", () => {
  it("resolves with the server-reported exit code and streams data", async () => {
    const h = createHarness();
    const chunks: string[] = [];
    const promise = h.client.exec("echo hello", "/tmp", (b) => chunks.push(b.toString()));

    await tick();
    const msgs = parsedWrites(h);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].type, "exec");
    const id = msgs[0].id as string;

    h.feed(dataMessage(id, "hello\n"));
    h.feed({ type: "exit", id, code: 0, signal: null });

    const result = await promise;
    assert.equal(result.exitCode, 0);
    assert.equal(chunks.join(""), "hello\n");
    assert.equal(pendingSize(h), 0, "request tracking ends when the exit arrives");
  });

  it("an exec with no stdin available rejects and leaves no pending request", async () => {
    const h = createHarness("missing");
    await assert.rejects(
      h.client.exec("echo x", "/tmp", () => {}),
      /failed to send exec request/i,
    );
    assert.equal(pendingSize(h), 0);
  });
});

describe("SandboxClient — already-aborted signal", () => {
  it("rejects with 'aborted' without sending any exec message", async () => {
    const h = createHarness();
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(
      h.client.exec("sleep 30", "/tmp", () => {}, controller.signal),
      (err: Error) => /aborted/i.test(err.message),
    );
    assert.equal(h.writes.length, 0, "no exec message may be sent");
    assert.equal(pendingSize(h), 0);
  });
});

describe("SandboxClient — abort while the command is running", () => {
  it("sends exactly one cancel with the same command ID, rejects the caller, and keeps tracking until exit", async () => {
    const h = createHarness();
    const controller = new AbortController();
    const chunks: string[] = [];
    const promise = h.client.exec("sleep 30", "/tmp", (b) => chunks.push(b.toString()), controller.signal);

    await tick();
    const msgs = parsedWrites(h);
    assert.equal(msgs.length, 1);
    const id = msgs[0].id as string;
    assert.equal(msgs[0].type, "exec");

    // Signal fires while the command is running.
    controller.abort();
    await assert.rejects(promise, (err: Error) => /aborted/i.test(err.message));

    // Exactly one cancel message, carrying the SAME id as the exec.
    const all = parsedWrites(h);
    assert.equal(all.length, 2, "one exec + one cancel, nothing else");
    assert.equal(all[1].type, "cancel");
    assert.equal(all[1].id, id, "cancel must correlate with the exec command ID");

    // Caller lifecycle is over, but the protocol lifecycle is NOT: the
    // client must keep tracking until the server reports the exit.
    assert.equal(pendingSize(h), 1);

    // Output arriving after the abort is handled safely: the reader keeps
    // consuming messages, but nothing is delivered to the gone caller.
    h.feed(dataMessage(id, "late output\n"));
    await tick();
    assert.equal(chunks.length, 0, "no data delivered after abort");
    assert.equal(pendingSize(h), 1, "still tracked");

    // A subsequent command's messages must not be disrupted.
    const otherId = "req-other";
    h.feed(dataMessage(otherId, "ignored\n"));
    await tick(); // unknown ID — safely ignored

    // Server reports the command's exit → tracking ends.
    h.feed({ type: "exit", id, code: 143, signal: "SIGTERM" });
    await tick();
    assert.equal(pendingSize(h), 0, "tracking cleaned up after exit");

    // The server's exit for an aborted request must not settle anything
    // again (promise was already rejected — this is a no-op by construction).
    h.feed({ type: "exit", id, code: 143, signal: "SIGTERM" });
    await tick();
    assert.equal(pendingSize(h), 0);
  });
});

describe("SandboxClient — abort immediately after submission", () => {
  it("exec and cancel reach the server in order through the same JSONL stream", async () => {
    const h = createHarness();
    const controller = new AbortController();
    const promise = h.client.exec("sleep 30", "/tmp", () => {}, controller.signal);

    // Abort in the same tick as submission — before any await.
    controller.abort();

    await assert.rejects(promise, (err: Error) => /aborted/i.test(err.message));

    const msgs = parsedWrites(h);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].type, "exec");
    assert.equal(msgs[1].type, "cancel");
    assert.equal(msgs[1].id, msgs[0].id, "same command ID, in order, on one stream");
    assert.equal(pendingSize(h), 1, "tracked until the server reports the exit");
  });
});

describe("SandboxClient — abort after completion", () => {
  it("does not generate a cancellation operation and does not re-settle", async () => {
    const h = createHarness();
    const controller = new AbortController();
    const promise = h.client.exec("true", "/tmp", () => {}, controller.signal);

    await tick();
    const id = parsedWrites(h)[0].id as string;

    h.feed({ type: "exit", id, code: 0, signal: null });
    const result = await promise;
    assert.equal(result.exitCode, 0);

    // Abort AFTER completion: no cancel message, no state change.
    controller.abort();
    await tick();
    const msgs = parsedWrites(h);
    assert.equal(msgs.length, 1, "no cancel message after completion");
    assert.equal(pendingSize(h), 0);
  });
});

describe("SandboxClient — repeated abort events", () => {
  it("sends only one cancel message and settles the promise once", async () => {
    const h = createHarness();
    const controller = new AbortController();
    const promise = h.client.exec("sleep 30", "/tmp", () => {}, controller.signal);

    await tick();
    controller.abort();
    controller.abort();
    controller.abort();

    await assert.rejects(promise, (err: Error) => /aborted/i.test(err.message));
    const msgs = parsedWrites(h);
    const cancels = msgs.filter((m) => m.type === "cancel");
    assert.equal(cancels.length, 1, "exactly one cancellation request");
  });

  it("repeated public cancel() calls are idempotent and safe after completion", async () => {
    const h = createHarness();
    const controller = new AbortController();
    const promise = h.client.exec("sleep 30", "/tmp", () => {}, controller.signal);

    await tick();
    const id = parsedWrites(h)[0].id as string;

    h.client.cancel(id);
    h.client.cancel(id);
    await assert.rejects(promise, (err: Error) => /aborted/i.test(err.message));

    const msgs = parsedWrites(h);
    assert.equal(msgs.filter((m) => m.type === "cancel").length, 1);

    // Cancel for an unknown ID is a harmless no-op.
    h.client.cancel("req-does-not-exist");
    await tick();
    assert.equal(parsedWrites(h).length, 2);
  });
});

describe("SandboxClient — listener cleanup", () => {
  it("detaches the abort listener once request tracking ends", async () => {
    const h = createHarness();
    const controller = new AbortController();
    const promise = h.client.exec("sleep 30", "/tmp", () => {}, controller.signal);

    await tick();
    const id = parsedWrites(h)[0].id as string;

    // Complete the request first.
    h.feed({ type: "exit", id, code: 0, signal: null });
    const result = await promise;
    assert.equal(result.exitCode, 0);

    // The listener was detached: firing the signal now must produce no
    // cancel message, no pending state, and no errors.
    controller.abort();
    await tick();
    assert.equal(parsedWrites(h).length, 1);
    assert.equal(pendingSize(h), 0);

    // The same signal object can still be observed without side effects on
    // the client (sanity: aborting an unrelated signal does nothing).
    const other = new AbortController();
    other.abort();
    await tick();
    assert.equal(parsedWrites(h).length, 1);
  });
});

describe("SandboxClient — output arriving after abort", () => {
  it("keeps the protocol reader healthy for subsequent requests", async () => {
    const h = createHarness();
    const controller = new AbortController();
    const chunks: string[] = [];
    const promise = h.client.exec("sleep 30", "/tmp", (b) => chunks.push(b.toString()), controller.signal);

    await tick();
    const id = parsedWrites(h)[0].id as string;
    controller.abort();
    await assert.rejects(promise, /aborted/i);

    // The server keeps streaming output for the cancelled command…
    h.feed(dataMessage(id, "trailing output\n"));
    await tick();
    assert.equal(chunks.length, 0);

    // …and a brand-new request on the same connection works normally.
    const chunks2: string[] = [];
    const promise2 = h.client.exec("echo ok", "/tmp", (b) => chunks2.push(b.toString()));
    await tick();
    const execMsgs = parsedWrites(h).filter((m) => m.type === "exec");
    const id2 = execMsgs[execMsgs.length - 1].id as string;
    h.feed(dataMessage(id2, "ok\n"));
    h.feed({ type: "exit", id: id2, code: 0, signal: null });

    const result2 = await promise2;
    assert.equal(result2.exitCode, 0);
    assert.equal(chunks2.join(""), "ok\n");

    // The aborted request's late exit still cleans up its tracking.
    h.feed({ type: "exit", id, code: 143, signal: "SIGTERM" });
    await tick();
    assert.equal(pendingSize(h), 0);
  });
});

describe("SandboxClient — server disconnection during cancellation", () => {
  it("cleans up pending requests when the server exits before reporting the cancellation", async () => {
    const h = createHarness();
    const controller = new AbortController();
    const promise = h.client.exec("sleep 30", "/tmp", () => {}, controller.signal);

    await tick();
    controller.abort();
    await assert.rejects(promise, /aborted/i);
    assert.equal(pendingSize(h), 1, "aborted request still tracked");

    // A non-aborted in-flight request is also outstanding at this point.
    // Attach the rejection handler BEFORE triggering the transport failure,
    // so the rejection is never momentarily unhandled.
    const promise2 = h.client.exec("sleep 30", "/tmp", () => {});
    const settled2 = promise2.catch((err: Error) => err);
    await tick();

    // The server dies while the cancellation is in flight — the client must
    // not wait forever for an exit message that will never arrive.
    h.child.emit("exit", 1, null);
    await tick();
    const err2 = await settled2;
    assert.match(err2.message, /exited unexpectedly/i);
    assert.equal(pendingSize(h), 0, "pending state cleaned up on server exit");

    // A fresh request after the server died fails fast rather than hanging.
    await assert.rejects(
      h.client.exec("echo x", "/tmp", () => {}),
      /no longer running/i,
    );
    assert.equal(pendingSize(h), 0);
  });

  it("stdin 'error' (broken pipe) fails outstanding requests without crashing", async () => {
    const h = createHarness();
    const promise = h.client.exec("sleep 30", "/tmp", () => {});
    const settled = promise.catch((err: Error) => err);
    await tick();

    // Simulate a transport-level write failure on the stdin stream.
    (h.child.stdin as Writable).emit("error", Object.assign(new Error("EPIPE"), { code: "EPIPE" }));
    await tick();

    const err = await settled;
    assert.match(err.message, /transport error|stdin is closed/i);
    assert.equal(pendingSize(h), 0);
  });
});

describe("SandboxClient — cancellation message transmission failure", () => {
  it("does not leave a stale pending request when the cancel write fails", async () => {
    const h = createHarness("throw-after", 1); // exec succeeds; cancel write throws
    const controller = new AbortController();
    const promise = h.client.exec("sleep 30", "/tmp", () => {}, controller.signal);

    await tick();
    controller.abort();

    // The caller still sees the abort; the failed cancel delivery must not
    // pretend the command was cancelled, and no stale tracking remains.
    await assert.rejects(promise, (err: Error) => /aborted/i.test(err.message));
    assert.equal(pendingSize(h), 0, "no stale pending request after failed delivery");

    // The failed cancel must not corrupt subsequent requests. With
    // throw-after=1, the second exec write also throws synchronously, so it
    // must reject cleanly rather than hang or leave stale state.
    assert.equal(parsedWrites(h).length, 1); // only the delivered exec write
    const promise2 = h.client.exec("echo ok", "/tmp", () => {});
    await assert.rejects(promise2, /failed to send exec request/i);
    await tick();
    assert.equal(pendingSize(h), 0);
  });
});
describe("SandboxClient — server-lifecycle completion signal (onComplete)", () => {
  // onComplete is the server-lifecycle completion signal used by the manager
  // to hold the per-project mutex until the SERVER finishes a command, even
  // when the caller's promise settled earlier (abort/timeout). It must fire
  // exactly once, at the end of protocol tracking — not when the caller
  // promise settles.

  function execId(h: Harness): string {
    const msgs = parsedWrites(h);
    return String((msgs[0] as { id?: string }).id);
  }

  it("fires exactly once when the server reports the command's exit", async () => {
    const h = createHarness();
    let completions = 0;
    const promise = h.client.exec("echo x", "/tmp", () => {}, undefined, () => {
      completions++;
    });
    await tick();
    assert.equal(completions, 0, "must not fire while the command is running");

    const id = execId(h);
    h.feed({ type: "exit", id, code: 0, signal: null });
    await tick();
    assert.equal(completions, 1);
    const result = await promise;
    assert.equal(result.exitCode, 0);

    // Duplicate exit messages must not re-fire the completion signal.
    h.feed({ type: "exit", id, code: 0, signal: null });
    await tick();
    assert.equal(completions, 1, "exactly-once guarantee");
  });

  it("does NOT fire on abort — only when the server later reports exit", async () => {
    const h = createHarness();
    let completions = 0;
    const controller = new AbortController();
    const promise = h.client.exec("sleep 30", "/tmp", () => {}, controller.signal, () => {
      completions++;
    });
    await tick();

    controller.abort();
    await assert.rejects(promise, /aborted/i);
    assert.equal(
      completions,
      0,
      "caller rejected on abort, but the command is still running server-side",
    );

    const id = execId(h);
    h.feed({ type: "exit", id, code: 143, signal: "SIGTERM" });
    await tick();
    assert.equal(completions, 1, "fires when server-side tracking finally ends");
  });

  it("fires when the transport fails with a request still pending", async () => {
    const h = createHarness();
    let completions = 0;
    const promise = h.client.exec("sleep 30", "/tmp", () => {}, undefined, () => {
      completions++;
    });
    const settled = promise.catch((err: Error) => err);
    await tick();

    h.child.emit("exit", 1, null);
    await tick();
    await settled;
    assert.equal(completions, 1, "tracking ended by transport failure ⇒ completion");
  });

  it("fires immediately when exec was never sent (server already dead)", async () => {
    const h = createHarness();
    h.child.emit("exit", 1, null);
    await tick();
    let completions = 0;
    await assert.rejects(
      h.client.exec("echo x", "/tmp", () => {}, undefined, () => {
        completions++;
      }),
      /no longer running/i,
    );
    assert.equal(completions, 1, "never-sent request completes immediately");
  });

  it("fires when the exec write fails synchronously", async () => {
    const h = createHarness("throw-after", 0); // every write throws
    let completions = 0;
    await assert.rejects(
      h.client.exec("echo x", "/tmp", () => {}, undefined, () => {
        completions++;
      }),
      /failed to send exec request/i,
    );
    assert.equal(completions, 1);
  });
});
