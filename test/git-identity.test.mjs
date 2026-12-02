import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { restore, resume, STATE_KEY } from "../extensions/core.ts";
import { pinsMatch, readIdentity } from "../extensions/identity.ts";
import { harness } from "./harness.mjs";

import { gitFixture as fixture } from "./git-fixture.mjs";

const noJj = { exec: () => assert.fail("Must not run jj in a plain Git tree") };

test("Git probe pins canonical cwd, real worktree and current branch/commit", async (t) => {
  const f = fixture(t);
  const nested = join(f.cwd, "nested");
  mkdirSync(nested);
  const link = join(f.root, "alias");
  symlinkSync(nested, link, "dir");
  const pin = await readIdentity(noJj, link);
  assert.deepEqual(pin, {
    version: 2,
    cwd: nested,
    gitDir: f.gitDir,
    head: f.first,
    ref: "refs/heads/main",
  });
  const linked = await readIdentity(noJj, f.linked);
  assert.deepEqual(linked, {
    ...pin,
    cwd: f.linked,
    gitDir: f.linkedDir,
    ref: "refs/heads/other",
  });
  // Even if cwd/ref/HEAD are identical, a different per-worktree directory drifts.
  assert(!pinsMatch(pin, { ...pin, gitDir: linked.gitDir }));
  assert(!pinsMatch(pin, { ...pin, cwd: linked.cwd }));
});

test("jj wins in a colocated repository and failures do not fall back", async (t) => {
  const f = fixture(t);
  f.put(join(f.cwd, ".jj"), "broken workspace marker");
  const nested = join(f.cwd, "nested");
  mkdirSync(nested);
  const exec = async (command, args, options) => {
    assert.equal(command, "jj");
    assert.equal(args[0], "--ignore-working-copy");
    assert.equal(options.cwd, nested);
    assert.equal(options.timeout, 5000);
    return { code: 0, stdout: "abcdefgh", killed: false };
  };
  assert.deepEqual(await readIdentity({ exec }, nested), {
    version: 1,
    cwd: nested,
    change: "abcdefgh",
  });
  await assert.rejects(
    readIdentity(
      {
        exec: () => {
          throw new Error("raw jj error");
        },
      },
      nested,
    ),
    /^Error: Cannot verify a jj workspace or a Git working tree with a commit; Bird remains paused\.$/,
  );
});

test("Git probe ignores inherited repository redirection and rejects non-worktrees and unborn HEADs", async (t) => {
  const f = fixture(t);
  const oldDir = process.env.GIT_DIR;
  const oldWorkTree = process.env.GIT_WORK_TREE;
  try {
    process.env.GIT_DIR = f.linkedDir;
    process.env.GIT_WORK_TREE = f.linked;
    assert.equal((await readIdentity(noJj, f.cwd)).gitDir, f.gitDir);
    await assert.rejects(readIdentity(noJj, f.root), /Cannot verify/);
  } finally {
    if (oldDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = oldDir;
    if (oldWorkTree === undefined) delete process.env.GIT_WORK_TREE;
    else process.env.GIT_WORK_TREE = oldWorkTree;
  }
  f.head("ref: refs/heads/unborn");
  await assert.rejects(readIdentity(noJj, f.cwd), /Cannot verify/);
  f.head(`ref: refs/heads/main`);
  await assert.rejects(readIdentity(noJj, f.gitDir), /Cannot verify/);
  f.put(
    join(f.gitDir, "config"),
    "[core]\nrepositoryformatversion = 0\nbare = true\n",
  );
  await assert.rejects(readIdentity(noJj, f.cwd), /Cannot verify/);
});

test("Git startup, checkpoints, continuation, restoration, and resume retain the pin and budget", async (t) => {
  const f = fixture(t);
  const h = harness();
  h.ctx.cwd = f.linked;
  await h.command("start Keep going");
  const initial = h.latest();
  assert.equal(initial.mode, "running");
  assert.equal(initial.gitDir, f.linkedDir);
  assert.match(h.messages.at(-1), /Git worktree at HEAD .*Do not use Git/);
  await h.checkpoint({
    status: "continue",
    summary: "Working",
    evidence: ["test log"],
  });
  assert.equal((await h.settle()).continue, true);
  h.handlers.get("session_start")({}, h.ctx);
  assert.equal(h.latest().mode, "paused");
  assert.equal(h.latest().continuations, 1);
  assert.equal(h.latest().startedAt, initial.startedAt);
  assert.deepEqual(h.latest().evidence, ["test log"]);
  await h.command("start");
  assert.equal(h.latest().mode, "running");
  assert.equal(h.latest().continuations, 1);
  assert.equal(h.latest().startedAt, initial.startedAt);
  assert.equal(h.calls.length, 0);
});

test("queued Git start aborts when the branch changes at the same HEAD", async (t) => {
  const f = fixture(t);
  const h = harness();
  h.ctx.cwd = f.cwd;
  await h.rawCommand("start Goal");
  f.head("ref: refs/heads/other");
  await h.handlers.get("before_agent_start")(
    { messageType: "user", prompt: h.messages.at(-1) },
    h.ctx,
  );
  h.handlers.get("agent_start")({}, h.ctx);
  assert.equal(h.latest().mode, "paused");
  assert.equal(h.ctx.cwd, f.cwd);
  assert.equal(h.state.aborts, 1);
});

test("detached Git HEAD is allowed; attaching at the same commit refuses checkpoint and resume", async (t) => {
  const f = fixture(t);
  f.head(f.first);
  const h = harness();
  h.ctx.cwd = f.cwd;
  await h.command("start Goal");
  assert.equal(h.latest().ref, null);
  await h.command("status");
  assert.match(h.notifications.at(-1)[0], /Git HEAD: [0-9a-f]+ \(detached\)/);
  f.head("ref: refs/heads/main");
  await assert.rejects(
    h.checkpoint({ status: "continue", summary: "Working", evidence: [] }),
    /pin differs/,
  );
  assert.equal(h.latest().mode, "paused");
  const previous = h.messages.length;
  await h.command("start");
  assert.equal(h.messages.length, previous);
});

test("Git HEAD movement or a change of backend stops automatic continuation", async (t) => {
  const f = fixture(t);
  for (const change of [
    () => f.ref("main", f.second),
    () => f.put(join(f.cwd, ".jj"), "jj marker"),
  ]) {
    const h = harness();
    h.ctx.cwd = f.cwd;
    await h.command("start Goal");
    assert.equal(h.latest().mode, "running");
    change();
    assert.equal((await h.settle()).continue, undefined);
    assert.equal(h.latest().mode, "paused");
    assert.equal(h.latest().continuations, 0);
  }
});

test("malformed Git pins fail restoration instead of becoming jj pins", async (t) => {
  const f = fixture(t);
  const h = harness();
  h.ctx.cwd = f.cwd;
  await h.command("start Goal");
  const state = h.latest();
  for (const override of [
    { ref: undefined },
    { ref: "main" },
    { ref: "refs/heads/a\n" },
    { head: "bad" },
    { gitDir: "relative" },
    { cwd: "relative" },
    { gitDir: "/private\nworkspace" },
  ]) {
    assert.equal(
      restore({ ...state, ...override, change: "abcdefgh" }),
      undefined,
    );
  }
  const sha256 = { ...state, head: "a".repeat(64) };
  assert.equal(restore(sha256).head, sha256.head);
  assert.throws(
    () =>
      resume(state, { version: 1, cwd: f.cwd, change: "abcdefgh" }, Date.now()),
    /pin differs/,
  );
  const reopened = harness([
    { type: "custom", customType: STATE_KEY, data: state },
  ]);
  reopened.ctx.cwd = f.linked;
  reopened.handlers.get("session_start")({}, reopened.ctx);
  await reopened.command("start");
  assert.equal(reopened.latest().mode, "paused");
  assert.equal(reopened.messages.length, 0);
});
