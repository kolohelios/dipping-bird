import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";

// Minimal loose objects and refs exercise Git's real read commands in isolation.
export function gitFixture(t) {
  const scratch = mkdtempSync(join(tmpdir(), "bird-git-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const root = realpathSync(scratch);
  const cwd = join(root, "primary");
  const gitDir = join(cwd, ".git");
  const put = (file, text) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  function object(type, body) {
    const bytes = Buffer.from(`${type} ${Buffer.byteLength(body)}\0${body}`);
    const id = createHash("sha1").update(bytes).digest("hex");
    put(
      join(gitDir, "objects", id.slice(0, 2), id.slice(2)),
      deflateSync(bytes),
    );
    return id;
  }
  const tree = object("tree", "");
  const author = "Bird Fixture <fixture@example.invalid> 1 +0000";
  const commit = (message) =>
    object(
      "commit",
      `tree ${tree}\nauthor ${author}\ncommitter ${author}\n\n${message}\n`,
    );
  const first = commit("first");
  const second = commit("second");
  put(
    join(gitDir, "config"),
    "[core]\nrepositoryformatversion = 0\nbare = false\n",
  );
  const ref = (name, id) => put(join(gitDir, "refs", "heads", name), `${id}\n`);
  ref("main", first);
  ref("other", first);
  const head = (target) => put(join(gitDir, "HEAD"), `${target}\n`);
  head("ref: refs/heads/main");
  const linked = join(root, "linked");
  const linkedDir = join(gitDir, "worktrees", "linked");
  put(join(linked, ".git"), `gitdir: ${linkedDir}\n`);
  put(join(linkedDir, "gitdir"), `${join(linked, ".git")}\n`);
  put(join(linkedDir, "commondir"), "../..\n");
  put(join(linkedDir, "HEAD"), "ref: refs/heads/other\n");
  return {
    root,
    cwd,
    gitDir,
    first,
    second,
    ref,
    head,
    linked,
    linkedDir,
    put,
  };
}
