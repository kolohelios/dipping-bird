import { execFile } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type Pin = Readonly<
  | { version: 1; cwd: string; change: string }
  | {
      version: 2;
      cwd: string;
      gitDir: string;
      head: string;
      ref: string | null;
    }
>;

const changeId = /^[a-z]{8}$/;
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const control = /\p{Cc}/u;
const run = promisify(execFile);
const timeout = 5000;

export function readPin(raw: object): Pin | undefined {
  if (!("cwd" in raw) || typeof raw.cwd !== "string" || !raw.cwd)
    return undefined;
  const { cwd } = raw;
  if (
    "version" in raw &&
    raw.version === 1 &&
    "change" in raw &&
    typeof raw.change === "string" &&
    changeId.test(raw.change)
  )
    return { version: 1, cwd, change: raw.change };
  if (
    "version" in raw &&
    raw.version === 2 &&
    isAbsolute(cwd) &&
    !control.test(cwd) &&
    "gitDir" in raw &&
    typeof raw.gitDir === "string" &&
    isAbsolute(raw.gitDir) &&
    !control.test(raw.gitDir) &&
    "head" in raw &&
    typeof raw.head === "string" &&
    objectId.test(raw.head) &&
    "ref" in raw &&
    (raw.ref === null ||
      (typeof raw.ref === "string" &&
        /^refs\/heads\/.+$/u.test(raw.ref) &&
        !control.test(raw.ref)))
  )
    return {
      version: 2,
      cwd,
      gitDir: raw.gitDir,
      head: raw.head,
      ref: raw.ref,
    };
  return undefined;
}

export function pinsMatch(a: Pin, b: Pin): boolean {
  if (a.cwd !== b.cwd) return false;
  if (a.version === 1) return b.version === 1 && a.change === b.change;
  return (
    b.version === 2 &&
    a.gitDir === b.gitDir &&
    a.head === b.head &&
    a.ref === b.ref
  );
}

function hasJjWorkspace(cwd: string): boolean {
  for (let dir = cwd; ; dir = dirname(dir)) {
    // Even a broken .jj marker must not downgrade a workspace to Git.
    if (lstatSync(join(dir, ".jj"), { throwIfNoEntry: false })) return true;
    if (dirname(dir) === dir) return false;
  }
}

async function gitPin(cwd: string): Promise<Pin> {
  const opts = {
    cwd,
    signal: AbortSignal.timeout(timeout),
    killSignal: "SIGKILL" as const,
    maxBuffer: 16 * 1024,
    // Do not let inherited GIT_DIR/GIT_WORK_TREE (or config overrides) redirect
    // discovery. Never fetch missing objects from a partial clone.
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
      ),
      GIT_NO_LAZY_FETCH: "1",
      GIT_ALLOW_PROTOCOL: "",
    },
  };
  const git = async (...args: string[]): Promise<string> => {
    const result = await run(
      "git",
      ["--no-optional-locks", "--no-replace-objects", ...args],
      opts,
    );
    return result.stdout.replace(/\r?\n$/, "");
  };
  const [inside, dir, root, head, commit, extra] = (
    await git(
      "rev-parse",
      "--is-inside-work-tree",
      "--absolute-git-dir",
      "--show-toplevel",
      "HEAD",
      "HEAD^{commit}",
    )
  ).split(/\r?\n/);
  if (
    inside !== "true" ||
    extra !== undefined ||
    !dir ||
    !root ||
    !head ||
    head !== commit
  )
    throw new Error("Invalid Git working tree or HEAD.");
  // A core.worktree configuration must not bind the pin to an unrelated tree.
  const offset = relative(realpathSync(root), cwd);
  if (offset === ".." || offset.startsWith(`..${sep}`) || isAbsolute(offset))
    throw new Error("Git working tree does not contain the current directory.");
  let ref: string | null;
  try {
    ref = await git("symbolic-ref", "--quiet", "HEAD");
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== 1)
      throw error;
    ref = null;
  }
  const pin = readPin({
    version: 2,
    cwd,
    gitDir: realpathSync(dir),
    head,
    ref,
  });
  if (!pin) throw new Error("Invalid Git pin.");
  return pin;
}

export async function readIdentity(
  pi: Pick<ExtensionAPI, "exec">,
  directory: string,
): Promise<Pin> {
  try {
    const cwd = realpathSync(directory);
    if (!hasJjWorkspace(cwd)) return await gitPin(cwd);
    const result = await pi.exec(
      "jj",
      [
        "--ignore-working-copy",
        "log",
        "-r",
        "@",
        "--no-graph",
        "-T",
        "change_id.short(8)",
      ],
      { cwd, timeout, maxBuffer: 16 * 1024 },
    );
    const change = result.stdout.trim();
    if (result.code === 0 && !result.killed && changeId.test(change))
      return { version: 1, cwd, change };
  } catch {
    // Do not expose filesystem paths, process output, or environment details.
  }
  throw new Error(
    "Cannot verify a jj workspace or a Git working tree with a commit; Bird remains paused.",
  );
}
