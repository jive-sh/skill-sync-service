import { expect, mock, spyOn, test } from "bun:test";

// The Worker module imports the hub, whose base class exists only in the Workers runtime; no test here reaches the hub.
mock.module("cloudflare:workers", () => ({ DurableObject: class {} }));
const { default: worker } = await import("../src/index");

/** A Queue message as the consumer receives one, recording whether it was acknowledged or retried. */
function message(attempts: number) {
  const outcome: string[] = [];
  return {
    outcome,
    message: {
      id: `m${attempts}`, timestamp: new Date(), attempts,
      body: { account: "a", action: "PutObject", bucket: "jive-skills", object: { key: "pr-watch/SKILL.md" }, eventTime: new Date().toISOString() },
      ack: () => outcome.push("ack"), retry: () => outcome.push("retry"),
    },
  };
}

test("a change that keeps failing is retried until its last try, which logs that it was not recorded", async () => {
  const env = { SKILLS: { get: () => Promise.reject(new Error("D1_ERROR: exceeded daily limit")) } } as never;
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const early = message(23);
    const last = message(24);
    await worker.queue({ messages: [early.message, last.message] } as never, env);
    expect(early.outcome).toEqual(["retry"]);
    expect(last.outcome).toEqual(["ack"]);
    expect(errors.mock.calls.map((call) => String(call[0]))).toEqual([
      "skills bucket: message m23 failed on attempt 23 of 24 and is retried: D1_ERROR: exceeded daily limit",
      "skills bucket: the change to \"pr-watch/SKILL.md\" was not recorded: its notification failed all 24 attempts (D1_ERROR: exceeded daily limit). "
        + "Every computer keeps the version it has until that file changes again.",
    ]);
  } finally {
    errors.mockRestore();
  }
});
