import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { updateInputSource } from "#routes/xref/lib/scraper.ts";
import { env } from "#utils/misc.ts";

const DATA_DIR = env("DATA_DIR");
const CLONE_DIR = path.join(DATA_DIR, "webref");
const DFNS_FILE = "ed/dfns/a.json";
const NEW_FILE = "ed/dfns/new.json";
const STRAY_FILE = "ed/headings/stray.json";

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    "git",
    [
      ...["-c", "user.name=test", "-c", "user.email=test@example.com"],
      ...["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"],
      ...args,
    ],
    { cwd, encoding: "utf-8" },
  );
}

async function writeFiles(dir: string, files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content);
  }
}

const read = (dir: string, file: string) =>
  readFile(path.join(dir, file), "utf-8");

async function withEnv(vars: Record<string, string>, run: () => Promise<void>) {
  const saved = { ...process.env };
  Object.assign(process.env, vars);
  try {
    await run();
  } finally {
    for (const key of Object.keys(vars)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

describe("xref/lib/scraper - updateInputSource", () => {
  let fixtureDir: string;
  let bareDir: string;
  let upstreamWorkDir: string;

  async function pushUpstream(files: Record<string, string>) {
    await writeFiles(upstreamWorkDir, files);
    git(upstreamWorkDir, "add", "-A");
    git(upstreamWorkDir, "commit", "-m", "update");
    git(upstreamWorkDir, "push", "origin", "main");
  }

  // A `file://` URL, because git ignores `--depth` for a plain local path.
  const cloneFixture = () =>
    git(fixtureDir, "clone", "--depth", "1", `file://${bareDir}`, CLONE_DIR);

  beforeEach(async () => {
    fixtureDir = await mkdtemp(path.join(os.tmpdir(), "webref-fixture-"));
    bareDir = path.join(fixtureDir, "upstream.git");
    upstreamWorkDir = path.join(fixtureDir, "work");
    git(fixtureDir, "init", "--bare", "-b", "main", bareDir);
    git(fixtureDir, "init", "-b", "main", upstreamWorkDir);
    git(upstreamWorkDir, "remote", "add", "origin", bareDir);
    await pushUpstream({ [DFNS_FILE]: "v1" });
  });

  afterEach(async () => {
    const leftovers = [fixtureDir, CLONE_DIR, path.join(DATA_DIR, ".git")];
    leftovers.push(path.join(DATA_DIR, "ed"));
    await Promise.all(
      leftovers.map(dir => rm(dir, { recursive: true, force: true })),
    );
  });

  it("clones webref shallowly when it does not exist", async () => {
    // The updater clones a fixed GitHub URL, so point that URL at the fixture.
    const useFixture = {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.file://${bareDir}.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/w3c/webref.git",
    };
    await withEnv(useFixture, async () => {
      await expectAsync(updateInputSource()).toBeResolvedTo(true);
    });
    expect(await read(CLONE_DIR, DFNS_FILE)).toBe("v1");
    expect(git(CLONE_DIR, "rev-parse", "--is-shallow-repository")).toBe(
      "true\n",
    );
  });

  it("returns false when upstream has no new commits", async () => {
    cloneFixture();
    await expectAsync(updateInputSource()).toBeResolvedTo(false);
  });

  it("pulls new upstream commits and keeps the clone shallow", async () => {
    cloneFixture();
    await pushUpstream({ [DFNS_FILE]: "v2" });
    await pushUpstream({ [DFNS_FILE]: "v3" });

    await expectAsync(updateInputSource()).toBeResolvedTo(true);
    expect(await read(CLONE_DIR, DFNS_FILE)).toBe("v3");
    expect(git(CLONE_DIR, "rev-list", "--count", "HEAD")).toBe("1\n");
  });

  it("resets a dirty clone, including files that collide with upstream", async () => {
    cloneFixture();
    await writeFiles(CLONE_DIR, { "ed/dfns/local.json": "local" });
    git(CLONE_DIR, "add", "-A");
    git(CLONE_DIR, "commit", "-m", "local");
    await writeFiles(CLONE_DIR, {
      [DFNS_FILE]: "local edit",
      [NEW_FILE]: "local",
      [STRAY_FILE]: "{}",
    });
    await pushUpstream({ [DFNS_FILE]: "v2", [NEW_FILE]: "new" });

    await expectAsync(updateInputSource()).toBeResolvedTo(true);
    expect(git(CLONE_DIR, "rev-parse", "HEAD")).toBe(
      git(upstreamWorkDir, "rev-parse", "HEAD"),
    );
    expect(git(CLONE_DIR, "status", "--porcelain")).toBe("");
    expect(await read(CLONE_DIR, DFNS_FILE)).toBe("v2");
    expect(await read(CLONE_DIR, NEW_FILE)).toBe("new");
  });

  it("returns true when it discards local changes and upstream has no new commits", async () => {
    cloneFixture();
    await writeFiles(CLONE_DIR, { [STRAY_FILE]: "{}" });
    // A user's git config can hide untracked files from `git status`.
    const hideUntracked = {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "status.showUntrackedFiles",
      GIT_CONFIG_VALUE_0: "no",
    };
    await withEnv(hideUntracked, async () => {
      await expectAsync(updateInputSource()).toBeResolvedTo(true);
    });
    expect(
      git(CLONE_DIR, "status", "--porcelain", "--untracked-files=normal"),
    ).toBe("");
  });

  it("leaves a repository at DATA_DIR alone when webref is not a repository", async () => {
    git(DATA_DIR, "init", "-b", "main");
    git(DATA_DIR, "remote", "add", "origin", bareDir);
    git(DATA_DIR, "fetch", "origin");
    git(DATA_DIR, "checkout", "-f", "-B", "main", "origin/main");
    git(DATA_DIR, "branch", "--set-upstream-to=origin/main", "main");
    await writeFiles(DATA_DIR, { [DFNS_FILE]: "outer edit" });
    await mkdir(CLONE_DIR);
    await pushUpstream({ [DFNS_FILE]: "v2" });
    const outerHead = git(DATA_DIR, "rev-parse", "HEAD");
    const outerStatus = git(DATA_DIR, "status", "--porcelain");

    // Git stops at the ceiling before it can report the repository at DATA_DIR.
    await expectAsync(updateInputSource()).toBeRejectedWithError(
      /rev-parse --show-toplevel/,
    );
    expect(await read(DATA_DIR, DFNS_FILE)).toBe("outer edit");
    expect(git(DATA_DIR, "rev-parse", "HEAD")).toBe(outerHead);
    expect(git(DATA_DIR, "status", "--porcelain")).toBe(outerStatus);
  });
});
