// The Git addon's action, against a real repository.
//
// A temporary bare repository stands in for the remote and a temporary tree
// stands in for the site, so the deployment that runs here is the one that runs
// on a CloudPanel box: git init, fetch, reset, post-deploy command. The two
// overrides are the two things a test cannot be: `runuser` becomes a shim that
// runs the command as whoever is running the test, and the remote validator
// accepts a local path, which the installed addon deliberately refuses.

import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  runGitAction, validateBranch, validateDirectory, validatePostDeploy, validateRemote, WEBHOOK_TOKEN_RE,
} from "../addons/git/action";
import { ActionFailure } from "../lib/action";
import { acquireFileLock } from "../lib/file-lock";
import { isTerminalJobState } from "../lib/job-id";
import { stdio } from "../lib/stdio";

const DOMAIN = "app.example.test";
const USER = userInfo().username;
const originalPath = process.env.PATH ?? "";

afterEach(() => {
  process.env.PATH = originalPath;
});

interface Fixture {
  root: string;
  options: Parameters<typeof runGitAction>[1];
  siteDir: string;
  bare: string;
  work: string;
  jobsDir: string;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.test",
      GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.test",
    },
  });
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "clp-git-action-"));

  // `runuser -u <user> -- <command...>`, without the privilege drop a test
  // cannot make: the three leading arguments are dropped and the rest is run.
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const shim = join(bin, "runuser");
  writeFileSync(shim, "#!/bin/sh\nshift 3\nexec \"$@\"\n");
  chmodSync(shim, 0o755);

  // `deploy` and a webhook delivery hand the work to systemd, which a test has
  // no business starting. The shim accepts the unit and runs nothing, so the
  // job stays queued and what is asserted is what was enqueued.
  const systemdRun = join(bin, "systemd-run");
  writeFileSync(systemdRun, "#!/bin/sh\nexit 0\n");
  chmodSync(systemdRun, 0o755);
  process.env.PATH = `${bin}:${originalPath}`;

  const panelDb = join(root, "panel.db");
  const db = new Database(panelDb, { create: true });
  db.run("CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT, type TEXT, user TEXT)");
  db.query("INSERT INTO site (id, domain_name, type, user) VALUES (?, ?, ?, ?)").run(1, DOMAIN, "php", USER);
  db.close();

  const home = join(root, "home");
  const siteDir = join(home, USER, "htdocs", DOMAIN);
  mkdirSync(siteDir, { recursive: true });

  // The remote: a bare repository with one commit on `main`.
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "index.php"), "<?php echo 'one';\n");
  git(work, "init", "-q", "-b", "main");
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "first commit");
  const bare = join(root, "remote.git");
  git(root, "clone", "-q", "--bare", work, bare);

  return {
    root,
    siteDir,
    bare,
    work,
    jobsDir: join(root, "state", "jobs"),
    options: {
      rootUid: 0,
      domainValidator: (value: string) => value.toLowerCase(),
      remoteValidator: (value: unknown) => String(value),
      paths: {
        dataDir: join(root, "state"),
        lockDir: join(root, "locks"),
        panelDb,
        homeDir: home,
        runuser: shim,
      },
    },
  };
}

/** Run one verb and return its JSON reply. */
async function action(
  fx: Fixture, argv: string[], input?: string,
): Promise<{ ok: boolean; data?: any; error?: string }> {
  const chunks: string[] = [];
  const write = stdio.out;
  stdio.out = ((chunk: string) => { chunks.push(String(chunk)); return true; }) as never;
  const errorWrite = stdio.err;
  stdio.err = () => {};
  try {
    await runGitAction(argv, { ...fx.options, ...(input === undefined ? {} : { input }) });
  } finally {
    stdio.out = write;
    stdio.err = errorWrite;
  }
  return JSON.parse(chunks.join("").trim().split("\n").at(-1)!);
}

/** A queued deployment record, as `deploy` writes it before systemd takes over. */
function queueJob(fx: Fixture, id: string): string {
  const dir = join(fx.jobsDir, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [field, value] of [["kind", "deploy"], ["domain", DOMAIN], ["state", "queued"], ["step", "queued"]]) {
    writeFileSync(join(dir, field!), `${value}\n`, { mode: 0o600 });
  }
  writeFileSync(join(dir, "log"), "", { mode: 0o600 });
  return dir;
}

function field(dir: string, name: string): string {
  return readFileSync(join(dir, name), "utf8").trim();
}

test("the remote, branch, directory and command validators refuse what they should", () => {
  const refused = (run: () => unknown): string => {
    try {
      run();
    } catch (error) {
      if (!(error instanceof ActionFailure)) throw error;
      return error.message;
    }
    return "";
  };

  expect(validateRemote("git@github.com:owner/repo.git")).toBe("git@github.com:owner/repo.git");
  expect(validateRemote(" https://github.com/owner/repo.git ")).toBe("https://github.com/owner/repo.git");
  expect(validateRemote("ssh://git@github.com:22/owner/repo.git")).toBe("ssh://git@github.com:22/owner/repo.git");
  // A local path, a remote helper and a plain-text transport are all refused,
  // and so is a token pasted into an HTTPS URL.
  expect(refused(() => validateRemote("/srv/repo.git"))).toBeTruthy();
  expect(refused(() => validateRemote("file:///srv/repo.git"))).toBeTruthy();
  expect(refused(() => validateRemote("ext::sh -c whoami"))).toBeTruthy();
  expect(refused(() => validateRemote("http://github.com/owner/repo.git"))).toBeTruthy();
  expect(refused(() => validateRemote("https://user:token@github.com/owner/repo.git")))
    .toContain("deploy key");
  expect(refused(() => validateRemote("ssh://git:token@github.com/owner/repo.git")))
    .toContain("deploy key");
  expect(refused(() => validateRemote("ssh://git%3Atoken@github.com/owner/repo.git")))
    .toContain("deploy key");
  expect(refused(() => validateRemote("ssh://@github.com/owner/repo.git"))).toBeTruthy();
  expect(refused(() => validateRemote("--upload-pack=touch /tmp/x"))).toBeTruthy();
  expect(refused(() => validateRemote("https://github.com/owner/../../etc"))).toBeTruthy();

  expect(validateBranch("release/2.1")).toBe("release/2.1");
  expect(refused(() => validateBranch("--force"))).toBeTruthy();
  expect(refused(() => validateBranch("a..b"))).toBeTruthy();
  expect(refused(() => validateBranch("feature.lock"))).toBeTruthy();

  expect(validateDirectory("/public/")).toBe("public");
  expect(validateDirectory(undefined)).toBe("");
  expect(refused(() => validateDirectory("../escape"))).toBeTruthy();
  expect(refused(() => validateDirectory("a/../b"))).toBeTruthy();

  expect(validatePostDeploy(" composer install ")).toBe("composer install");
  expect(refused(() => validatePostDeploy("a\nb"))).toBeTruthy();
});

test("configure stores one site's settings and status reads them back", async () => {
  const fx = fixture();
  try {
    const missing = await action(fx, ["status", `--domain=${DOMAIN}`]);
    expect(missing.ok).toBe(true);
    expect(missing.data.site.configured).toBe(false);
    expect(missing.data.site.siteUser).toBe(USER);
    expect(missing.data.site.path).toBe(fx.siteDir);

    const saved = await action(fx, ["configure", `--domain=${DOMAIN}`],
      JSON.stringify({ remote: fx.bare, branch: "main", directory: "public", postDeploy: "true" }));
    expect(saved.ok).toBe(true);
    expect(saved.data.site.config.branch).toBe("main");
    expect(saved.data.site.config.directory).toBe("public");
    expect(saved.data.site.path).toBe(join(fx.siteDir, "public"));

    const listed = await action(fx, ["sites"]);
    expect(listed.data.sites.map((site: { domain: string }) => site.domain)).toEqual([DOMAIN]);
    // What the panel's own site list asks, which is the names and nothing else.
    expect((await action(fx, ["domains"])).data).toEqual({ domains: [DOMAIN] });

    // A password saved in an SSH URL before that was refused is never shown again, and the site still deploys.
    const file = join(fx.root, "state", "sites", `${DOMAIN}.json`);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), remote: "ssh://git:token@github.com:22/owner/repo.git" }), { mode: 0o600 });
    const cleaned = await action(fx, ["status", `--domain=${DOMAIN}`]);
    expect(cleaned.data.site.config.remote).toBe("ssh://git@github.com:22/owner/repo.git");
    expect(validateRemote(cleaned.data.site.config.remote)).toBe(cleaned.data.site.config.remote);
    expect(JSON.stringify((await action(fx, ["sites"])).data)).not.toContain("token@");
    // Nor in the log of a deployment from back then.
    const logged = queueJob(fx, "20260918T110000Z-cccccc");
    writeFileSync(join(logged, "log"), "deploying ssh://git:token@github.com/o/r.git (main)\nssh://git%3atoken@h/x ssh://:token@h/y ssh://git@h/z\n");
    writeFileSync(join(logged, "state"), "done");
    for (const verb of ["job", "watch-job"]) {
      expect((await action(fx, [verb, "--job=20260918T110000Z-cccccc"])).data.log)
        .toBe("deploying ssh://git@github.com/o/r.git (main)\nssh://git@h/x ssh://h/y ssh://git@h/z");
    }

    // Quick on a line made to be slow to read.
    writeFileSync(join(logged, "log"), `ssh://${"%3a".repeat(80_000)}\n`);
    const started = performance.now();
    expect((await action(fx, ["job", "--job=20260918T110000Z-cccccc"])).ok).toBe(true);
    expect(performance.now() - started).toBeLessThan(3000);

    const forgotten = await action(fx, ["forget", `--domain=${DOMAIN}`]);
    expect(forgotten.ok).toBe(true);
    expect((await action(fx, ["sites"])).data.sites).toEqual([]);
    expect((await action(fx, ["domains"])).data.domains).toEqual([]);

    // A record this addon cannot parse is not a site that deploys, so the
    // panel's site list is not told to offer it a link.
    writeFileSync(join(fx.root, "state", "sites", `${DOMAIN}.json`), "{ broken", { mode: 0o600 });
    expect((await action(fx, ["domains"])).data.domains).toEqual([]);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("a deployment fetches the branch, checks it out and runs the post-deploy command", async () => {
  const fx = fixture();
  try {
    await action(fx, ["configure", `--domain=${DOMAIN}`], JSON.stringify({
      remote: fx.bare, branch: "main", directory: "", postDeploy: "echo ran > post-deploy.txt",
    }));

    const dir = queueJob(fx, "20260918T120000Z-aaaaaa");
    expect(await runGitAction(["run", "--job=20260918T120000Z-aaaaaa"], { ...fx.options, emitReply: false })).toBe(0);

    expect(field(dir, "state")).toBe("done");
    expect(readFileSync(join(fx.siteDir, "index.php"), "utf8")).toContain("one");
    expect(readFileSync(join(fx.siteDir, "post-deploy.txt"), "utf8").trim()).toBe("ran");
    const result = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
    expect(result.postDeployRan).toBe(true);
    expect(result.commit.subject).toBe("first commit");
    expect(readFileSync(join(dir, "log"), "utf8")).toContain("deployment finished");

    // A second deployment moves the tree onto the new commit and leaves what
    // the site wrote for itself alone.
    writeFileSync(join(fx.siteDir, "uploads.txt"), "kept\n");
    writeFileSync(join(fx.work, "index.php"), "<?php echo 'two';\n");
    git(fx.work, "commit", "-qam", "second commit");
    git(fx.work, "push", "-q", fx.bare, "main");

    const second = queueJob(fx, "20260918T130000Z-bbbbbb");
    expect(await runGitAction(["run", "--job=20260918T130000Z-bbbbbb"], { ...fx.options, emitReply: false })).toBe(0);
    expect(field(second, "state")).toBe("done");
    expect(readFileSync(join(fx.siteDir, "index.php"), "utf8")).toContain("two");
    expect(readFileSync(join(fx.siteDir, "uploads.txt"), "utf8").trim()).toBe("kept");

    const status = await action(fx, ["status", `--domain=${DOMAIN}`]);
    expect(status.data.site.commit.subject).toBe("second commit");
    expect(status.data.site.lastJob.id).toBe("20260918T130000Z-bbbbbb");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("a post-deploy command can use the site's configured login PATH", async () => {
  const fx = fixture();
  try {
    const userBin = join(fx.root, "home", USER, "tools", "bin");
    mkdirSync(userBin, { recursive: true });
    writeFileSync(join(userBin, "site-tool"), "#!/bin/sh\necho path-ran > path-result.txt\n", { mode: 0o755 });
    writeFileSync(join(fx.root, "home", USER, ".profile"), `cd /tmp\nexport PATH="${userBin}:$PATH"\n`);

    await action(fx, ["configure", `--domain=${DOMAIN}`], JSON.stringify({
      remote: fx.bare, branch: "main", directory: "", postDeploy: "site-tool",
    }));
    const dir = queueJob(fx, "20260918T123000Z-aabbcc");
    expect(await runGitAction(["run", "--job=20260918T123000Z-aabbcc"], { ...fx.options, emitReply: false })).toBe(0);
    expect(field(dir, "state")).toBe("done");
    expect(readFileSync(join(fx.siteDir, "path-result.txt"), "utf8").trim()).toBe("path-ran");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

// Root would enter the directory before runuser drops its privileges, and the
// site user can put a link to any directory there.
test("runuser never starts in the site's directory, which the commands enter themselves", async () => {
  const fx = fixture();
  try {
    const cwds = join(fx.root, "cwds");
    writeFileSync(join(fx.root, "bin", "runuser"), `#!/bin/sh\nprintf '%s\\t%s\\n' "$(pwd -P)" "$*" >> '${cwds}'\nshift 3\nexec "$@"\n`, { mode: 0o755 });
    await action(fx, ["configure", `--domain=${DOMAIN}`], JSON.stringify({
      remote: fx.bare, branch: "main", directory: "public", postDeploy: "pwd -P > where.txt",
    }));
    const dir = queueJob(fx, "20260918T124500Z-abcdef");
    expect(await runGitAction(["run", "--job=20260918T124500Z-abcdef"], { ...fx.options, emitReply: false })).toBe(0);
    expect(field(dir, "state")).toBe("done");

    const started = readFileSync(cwds, "utf8").trim().split("\n").map((line) => line.split("\t"));
    const postDeploy = started.filter(([, command]) => command!.includes("bash -lc"));
    expect(postDeploy).toHaveLength(1);
    // Every way the action has of running a command: its output streamed, captured, or read with a time limit.
    for (const command of ["fetch", "ssh-keygen", "timeout --signal=KILL"]) expect(started.some(([, line]) => line!.includes(command)), command).toBe(true);
    expect(started.filter(([cwd]) => cwd !== "/")).toEqual([]);
    expect(readFileSync(join(fx.siteDir, "public", "where.txt"), "utf8").trim()).toBe(join(fx.siteDir, "public"));
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

// The lock is how a runner claims its job, not how it holds the site: a second
// deploy must meet the duplicate-job guard and be told the site is deploying,
// rather than wait on a lock until its caller's gateway gives up.
test("a deployment running now refuses a second one instead of blocking it", async () => {
  const fx = fixture();
  try {
    const gate = join(fx.root, "release-post-deploy");
    await action(fx, ["configure", `--domain=${DOMAIN}`], JSON.stringify({
      remote: fx.bare, branch: "main", directory: "",
      postDeploy: `while [ ! -f ${gate} ]; do sleep 0.05; done`,
    }));

    const dir = queueJob(fx, "20260918T170000Z-ffffff");
    const running = runGitAction(["run", "--job=20260918T170000Z-ffffff"], { ...fx.options, emitReply: false });
    while (field(dir, "step") !== "running the post-deploy command") {
      // A deployment that fails earlier leaves the step where it was, so
      // without this the wait is the test timeout.
      const state = field(dir, "state");
      if (isTerminalJobState(state)) throw new Error(`the deployment ended at '${field(dir, "step")}': ${field(dir, "error") || state}`);
      await Bun.sleep(20);
    }

    const refused = await action(fx, ["deploy", `--domain=${DOMAIN}`]);
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("already running");

    writeFileSync(gate, "");
    expect(await running).toBe(0);
    expect(field(dir, "state")).toBe("done");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("a deployment into a subdirectory creates it and stays inside the site", async () => {
  const fx = fixture();
  try {
    await action(fx, ["configure", `--domain=${DOMAIN}`],
      JSON.stringify({ remote: fx.bare, branch: "main", directory: "releases/current", postDeploy: "" }));
    const dir = queueJob(fx, "20260918T140000Z-cccccc");
    expect(await runGitAction(["run", "--job=20260918T140000Z-cccccc"], { ...fx.options, emitReply: false })).toBe(0);
    expect(field(dir, "state")).toBe("done");
    expect(existsSync(join(fx.siteDir, "releases", "current", "index.php"))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "result.json"), "utf8")).postDeployRan).toBe(false);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("a site without room for the new commit keeps the files it has, and the job says why", async () => {
  const fx = fixture();
  try {
    await action(fx, ["configure", `--domain=${DOMAIN}`], JSON.stringify({ remote: fx.bare, branch: "main", directory: "", postDeploy: "" }));
    const run = async (id: string, room: number) => {
      const dir = queueJob(fx, id);
      const code = await runGitAction(["run", `--job=${id}`], { ...fx.options, emitReply: false, siteRoom: () => room });
      return { code, error: existsSync(join(dir, "error")) ? field(dir, "error") : "" };
    };
    expect((await run("20260918T140000Z-cccccc", 5000)).code).toBe(0);
    writeFileSync(join(fx.work, "big.bin"), "x".repeat(3_000_000));
    writeFileSync(join(fx.work, "index.php"), "<?php echo 'two';\n");
    git(fx.work, "add", ".");
    git(fx.work, "commit", "-q", "-m", "second commit");
    git(fx.work, "push", "-q", fx.bare, "main");
    const refused = await run("20260918T140001Z-dddddd", 2_000_000);
    expect(refused.error).toContain("not enough storage left for the site: it needs about 3 MB, and has 2 MB");
    expect(refused.error).toEndWith("; the site's files were not changed");
    expect(readFileSync(join(fx.siteDir, "index.php"), "utf8")).toContain("one");
    expect(existsSync(join(fx.siteDir, "big.bin"))).toBe(false);
    expect((await run("20260918T140002Z-eeeeee", 4_000_000)).code).toBe(0);
    expect(readFileSync(join(fx.siteDir, "index.php"), "utf8")).toContain("two");

    // A file cut short since then has to be written again, though no commit changed it.
    writeFileSync(join(fx.siteDir, "big.bin"), "");
    expect((await run("20260918T140005Z-bbbbbb", 2_000_000)).error).toContain("it needs about 3 MB, and has 2 MB");
    expect((await run("20260918T140006Z-cccccc", 4_000_000)).code).toBe(0);

    // A file with a second name elsewhere frees nothing when it is written anew.
    linkSync(join(fx.siteDir, "big.bin"), join(fx.root, "kept.bin"));
    writeFileSync(join(fx.work, "big.bin"), "y".repeat(3_000_000));
    git(fx.work, "commit", "-q", "-a", "-m", "third commit");
    git(fx.work, "push", "-q", fx.bare, "main");
    expect((await run("20260918T140007Z-dddddd", 2_000_000)).error).toContain("it needs about 3 MB, and has 2 MB");
    expect((await run("20260918T140008Z-eeeeee", 4_000_000)).code).toBe(0);

    // Only what a full storage left behind is cleaned up, not what somebody could still get back.
    writeFileSync(join(fx.siteDir, "index.php"), "<?php echo 'unsaved';\n");
    git(fx.siteDir, "stash", "-q");
    const dropped = git(fx.siteDir, "rev-parse", "stash@{0}").trim();
    git(fx.siteDir, "stash", "drop", "-q");
    rmSync(fx.bare, { recursive: true });
    expect((await run("20260918T140009Z-ffffff", 4_000_000)).error).toEndWith("check the URL, the branch and the deploy key");
    expect(git(fx.siteDir, "cat-file", "-t", dropped).trim()).toBe("commit");
    expect((await run("20260918T140003Z-ffffff", 0)).error).toStartWith("could not fetch main from the remote: the site's storage is full");
    expect((await run("20260918T140004Z-aaaaaa", 4_000_000)).error).toEndWith("check the URL, the branch and the deploy key");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

/** What Nginx could hand a visitor out of `.git`: the text of the file there, or null for a directory. */
const servedGit = (dir: string): string | null => lstatSync(join(dir, ".git")).isDirectory() ? null : readFileSync(join(dir, ".git"), "utf8");
const storeOf = (fx: Fixture, name = `${DOMAIN}.git`) => join(fx.root, "home", USER, ".clp-addons-git", name);
function makeStatic(fx: Fixture): void {
  const db = new Database(fx.options!.paths!.panelDb!);
  db.run("UPDATE site SET type = 'static'");
  db.close();
}

test("a static site's repository stays outside its document root, and git works in the directory as before", async () => {
  const fx = fixture();
  try {
    makeStatic(fx);
    const store = storeOf(fx);
    await action(fx, ["configure", `--domain=${DOMAIN}`], JSON.stringify({
      remote: fx.bare, branch: "main", directory: "", postDeploy: "git log -1 --format=%s > built.txt",
    }));
    for (const id of ["20260918T140000Z-aaaaaa", "20260918T140000Z-bbbbbb"]) {
      const dir = queueJob(fx, id);
      expect(await runGitAction(["run", `--job=${id}`], { ...fx.options, emitReply: false })).toBe(0);
      expect(JSON.parse(readFileSync(join(dir, "result.json"), "utf8")).commit.subject).toBe("first commit");
      expect(servedGit(fx.siteDir)).toBe(`gitdir: ${store}\n`);
      expect(readFileSync(join(fx.siteDir, "built.txt"), "utf8")).toBe("first commit\n");
      expect(statSync(join(store, "..")).mode & 0o777).toBe(0o700);
    }
    expect((await action(fx, ["sites"])).data.sites[0].commit.subject).toBe("first commit");

    // A copy of another site's files, as a staging copy has, names that site's store.
    writeFileSync(join(fx.siteDir, ".git"), "gitdir: /home/other/.clp-addons-git/other.example.test.git\n");
    queueJob(fx, "20260918T140000Z-cccccc");
    expect(await runGitAction(["run", "--job=20260918T140000Z-cccccc"], { ...fx.options, emitReply: false })).toBe(0);
    expect(servedGit(fx.siteDir)).toBe(`gitdir: ${store}\n`);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("repair moves a static site's repository out of the document root with its submodules, and leaves a running deployment and other sites alone", async () => {
  const fx = fixture();
  try {
    const module = join(fx.root, "module");
    mkdirSync(module);
    writeFileSync(join(module, "lib.js"), "1\n");
    git(module, "init", "-q", "-b", "main");
    git(module, "add", ".");
    git(module, "commit", "-q", "-m", "module commit");
    const local = ["-c", "protocol.file.allow=always"];
    git(fx.work, ...local, "submodule", "--quiet", "add", module, "vendor/lib");
    git(fx.work, "commit", "-qam", "with a module");
    git(fx.siteDir, "init", "-q");
    git(fx.siteDir, "fetch", "-q", fx.work, "main");
    git(fx.siteDir, "reset", "-q", "--hard", "FETCH_HEAD");
    git(fx.siteDir, ...local, "submodule", "--quiet", "update", "--init");
    await action(fx, ["configure", `--domain=${DOMAIN}`], JSON.stringify({ remote: fx.bare, branch: "main", directory: "", postDeploy: "" }));

    await action(fx, ["prune"]);
    expect(servedGit(fx.siteDir)).toBeNull();
    makeStatic(fx);
    const job = queueJob(fx, "20260918T140000Z-dddddd");
    writeFileSync(join(job, "state"), "running\n");
    await action(fx, ["prune"]);
    expect(field(job, "state")).toBe("running");
    expect(servedGit(fx.siteDir)).toBeNull();
    writeFileSync(join(job, "state"), "done\n");

    mkdirSync(storeOf(fx), { recursive: true });
    writeFileSync(join(storeOf(fx), "stale"), "");
    await action(fx, ["prune"]);
    expect(servedGit(fx.siteDir)).toBe(`gitdir: ${storeOf(fx)}\n`);
    expect(existsSync(join(storeOf(fx), "stale"))).toBe(false);
    expect(git(fx.siteDir, "status", "--porcelain")).toBe("");
    expect(git(fx.siteDir, "log", "-1", "--format=%s").trim()).toBe("with a module");
    expect(git(join(fx.siteDir, "vendor/lib"), "log", "-1", "--format=%s").trim()).toBe("module commit");
    expect(servedGit(join(fx.siteDir, "vendor/lib"))).toBe(`gitdir: ${storeOf(fx)}/modules/vendor/lib\n`);
    const before = git(fx.siteDir, "rev-parse", "HEAD");
    await action(fx, ["prune"]);
    expect(git(fx.siteDir, "rev-parse", "HEAD")).toBe(before);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("the fleet reads many sites, one of them hung, in one short pass and in order", async () => {
  const fx = fixture();
  try {
    const db = new Database(fx.options!.paths!.panelDb!);
    const domains = Array.from({ length: 12 }, (_, index) => `s${String(index).padStart(2, "0")}.example.test`);
    for (const [index, domain] of domains.entries()) {
      db.query("INSERT INTO site (id, domain_name, type, user) VALUES (?, ?, ?, ?)").run(index + 10, domain.toUpperCase(), "php", USER);
      mkdirSync(join(fx.siteDir, "..", domain));
    }
    db.close();
    for (const domain of domains) {
      expect((await action(fx, ["configure", `--domain=${domain}`], JSON.stringify({ remote: fx.bare, branch: "main" }))).ok).toBe(true);
      git(join(fx.siteDir, "..", domain), "clone", "-q", fx.bare, ".");
    }
    rmSync(join(fx.siteDir, "..", domains[0]!, ".git", "HEAD"));
    execFileSync("mkfifo", [join(fx.siteDir, "..", domains[0]!, ".git", "HEAD")]);
    const { sites } = (await action(fx, ["sites"])).data;
    expect(sites.map((site: { domain: string }) => site.domain)).toEqual(domains);
    expect(sites.map((site: { commit: { subject: string } | null }) => site.commit?.subject ?? null)).toEqual([null, ...Array(11).fill("first commit")]);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
}, 15_000);

test("a branch the remote does not have fails the job and says so", async () => {
  const fx = fixture();
  try {
    await action(fx, ["configure", `--domain=${DOMAIN}`],
      JSON.stringify({ remote: fx.bare, branch: "no-such-branch", directory: "", postDeploy: "" }));
    const dir = queueJob(fx, "20260918T150000Z-dddddd");
    expect(await runGitAction(["run", "--job=20260918T150000Z-dddddd"], { ...fx.options, emitReply: false })).toBe(1);
    expect(field(dir, "state")).toBe("failed");
    expect(field(dir, "error")).toContain("could not fetch");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("no part of a post-deploy command runs outside its directory, whatever follows in it", async () => {
  const fx = fixture();
  try {
    const profile = join(fx.root, "home", USER, ".profile");
    const target = join(fx.siteDir, "public");
    const ran = join(fx.root, "ran");
    const deploy = async (id: string, postDeploy: string) => {
      rmSync(ran, { force: true });
      expect((await action(fx, ["configure", `--domain=${DOMAIN}`], JSON.stringify({ remote: fx.bare, branch: "main", directory: "public", postDeploy }))).ok).toBe(true);
      const dir = queueJob(fx, id);
      const code = await runGitAction(["run", `--job=${id}`], { ...fx.options, emitReply: false });
      return { code, state: field(dir, "state"), ran: existsSync(ran) ? readFileSync(ran, "utf8").trim().split("\n") : [] };
    };
    const both = `pwd -P >> ${ran}; pwd -P >> ${ran}`;

    writeFileSync(profile, "cd /tmp\n");
    expect(await deploy("20260918T161000Z-aaaaaa", both)).toEqual({ code: 0, state: "done", ran: [target, target] });
    // The profile takes the directory away, after the shell has entered it.
    writeFileSync(profile, `mv '${target}' '${target}.gone'\ncd /\n`);
    expect(await deploy("20260918T161100Z-bbbbbb", both)).toEqual({ code: 1, state: "failed", ran: [] });
    expect(await deploy("20260918T161200Z-cccccc", "true; true")).toMatchObject({ code: 1, state: "failed" });

    // It is gone before the shell starts: the profile does not run either.
    writeFileSync(profile, `pwd -P >> '${ran}'\n`);
    writeFileSync(join(fx.root, "bin", "runuser"), `#!/bin/sh\ncase "$*" in *'bash -lc'*) rm -rf '${target}' ;; esac\nshift 3\nexec "$@"\n`, { mode: 0o755 });
    expect(await deploy("20260918T161300Z-dddddd", "true; true")).toEqual({ code: 1, state: "failed", ran: [] });
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("a failing post-deploy command fails the job with the files already deployed", async () => {
  const fx = fixture();
  try {
    await action(fx, ["configure", `--domain=${DOMAIN}`],
      JSON.stringify({ remote: fx.bare, branch: "main", directory: "", postDeploy: "exit 3" }));
    const dir = queueJob(fx, "20260918T160000Z-eeeeee");
    expect(await runGitAction(["run", "--job=20260918T160000Z-eeeeee"], { ...fx.options, emitReply: false })).toBe(1);
    expect(field(dir, "state")).toBe("failed");
    expect(field(dir, "error")).toContain("post-deploy command failed");
    expect(existsSync(join(fx.siteDir, "index.php"))).toBe(true);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("a character split between two writes reaches the log whole", async () => {
  const fx = fixture();
  try {
    await action(fx, ["configure", `--domain=${DOMAIN}`],
      JSON.stringify({ remote: fx.bare, branch: "main", directory: "", postDeploy: "printf 'built \\342\\234'; sleep 0.3; printf '\\223 ok\\n'" }));
    const dir = queueJob(fx, "20260918T160000Z-ffffff");
    expect(await runGitAction(["run", "--job=20260918T160000Z-ffffff"], { ...fx.options, emitReply: false })).toBe(0);
    expect(readFileSync(join(dir, "log"), "utf8")).toContain("built \u2713 ok\n");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("a FIFO a site user puts in place of HEAD or the public key does not hold the fleet page", async () => {
  const fx = fixture();
  try {
    expect((await action(fx, ["configure", `--domain=${DOMAIN}`], JSON.stringify({ remote: "git@example.test:a/b.git", branch: "main" }))).ok).toBe(true);
    git(fx.siteDir, "init", "-q");
    rmSync(join(fx.siteDir, ".git", "HEAD"));
    const ssh = join(fx.root, "home", USER, ".ssh");
    rmSync(join(ssh, "clp-addons-deploy.pub"));
    execFileSync("mkfifo", [join(fx.siteDir, ".git", "HEAD"), join(ssh, "clp-addons-deploy.pub")]);
    const started = performance.now();
    const reply = await action(fx, ["sites"]);
    expect(performance.now() - started).toBeLessThan(6_000);
    expect(reply.data.sites).toMatchObject([{ domain: DOMAIN, publicKey: "", commit: null }]);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
}, 15_000);

test("the deploy key is generated as the site user and only its public half is reported", async () => {
  const fx = fixture();
  try {
    const generated = await action(fx, ["keygen", `--domain=${DOMAIN}`]);
    expect(generated.ok).toBe(true);
    expect(generated.data.publicKey).toStartWith("ssh-ed25519 ");
    expect(generated.data.publicKey).toContain(DOMAIN);

    const keyFile = join(fx.root, "home", USER, ".ssh", "clp-addons-deploy");
    expect(readFileSync(keyFile, "utf8")).toContain("OPENSSH PRIVATE KEY");

    // Asking again keeps the key that is already on the repository.
    const again = await action(fx, ["keygen", `--domain=${DOMAIN}`]);
    expect(again.data.publicKey).toBe(generated.data.publicKey);

    const replaced = await action(fx, ["keygen", `--domain=${DOMAIN}`, "--replace"]);
    expect(replaced.data.publicKey).not.toBe(generated.data.publicKey);

    const status = await action(fx, ["status", `--domain=${DOMAIN}`]);
    expect(status.data.site.publicKey).toBe(replaced.data.publicKey);
    // The private half is never part of a reply.
    expect(JSON.stringify(status)).not.toContain("PRIVATE KEY");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("the action refuses a site CloudPanel does not have and an unknown argument", async () => {
  const fx = fixture();
  try {
    const unknownSite = await action(fx, ["status", "--domain=absent.example.test"]);
    expect(unknownSite.ok).toBe(false);
    expect(unknownSite.error).toContain("CloudPanel site not found");

    const unknownFlag = await action(fx, ["status", `--domain=${DOMAIN}`, "--force"]);
    expect(unknownFlag.ok).toBe(false);
    expect(unknownFlag.error).toContain("unknown argument");

    const undeployed = await action(fx, ["deploy", `--domain=${DOMAIN}`]);
    expect(undeployed.ok).toBe(false);
    expect(undeployed.error).toContain("no repository configured");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("prune forgets the records of sites CloudPanel no longer has, and nothing when the panel cannot answer", async () => {
  const fx = fixture();
  try {
    await action(fx, ["configure", `--domain=${DOMAIN}`],
      JSON.stringify({ remote: fx.bare, branch: "main", directory: "", postDeploy: "" }));
    // A record as 1.5.2 wrote it, for a site since deleted from CloudPanel.
    const gone = "gone.example.test";
    writeFileSync(join(fx.root, "state", "sites", `${gone}.json`), `${JSON.stringify({
      domain: gone, remote: "git@github.com:example/gone.git", branch: "main", directory: "", postDeploy: "make",
      updatedAt: "2026-01-01T00:00:00Z",
      webhook: { token: "A".repeat(43), lastDeliveryAt: "", lastDelivery: "", lastDeliveryJob: "" },
    }, null, 2)}\n`, { mode: 0o600 });

    const fleet = (await action(fx, ["sites"])).data.sites as { domain: string; siteType: string; publicKey: string; keyMissing?: boolean }[];
    expect(fleet.map((site) => [site.domain, site.siteType])).toEqual([[DOMAIN, "php"], [gone, ""]]);
    // The fleet draws no key; it is told only whether an SSH remote has one.
    expect(fleet[0]).toMatchObject({ publicKey: "", keyMissing: false });
    rmSync(join(fx.root, "home", USER, ".ssh"), { recursive: true, force: true });
    expect((await action(fx, ["sites"])).data.sites[0]).toMatchObject({ publicKey: "", keyMissing: true });

    // An unreadable panel database, and one that lists no site, remove nothing.
    const withPanel = (panelDb: string) => ({ ...fx, options: { ...fx.options, paths: { ...fx.options!.paths, panelDb } } });
    expect((await action(withPanel(join(fx.root, "missing.db")), ["prune"])).data.forgotten).toEqual([]);
    const empty = join(fx.root, "empty.db");
    const db = new Database(empty, { create: true });
    db.run("CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT, type TEXT, user TEXT)");
    db.close();
    expect((await action(withPanel(empty), ["prune"])).data.forgotten).toEqual([]);
    expect(existsSync(join(fx.root, "state", "sites", `${gone}.json`))).toBe(true);

    expect((await action(fx, ["prune"])).data.forgotten).toEqual([gone]);
    expect((await action(fx, ["domains"])).data.domains).toEqual([DOMAIN]);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

/* --------------------------------------------------------- push to deploy */

/** What a repository POSTs: the ref is read out of the body, never beside it. */
function push(ref: string): string {
  return JSON.stringify({ ref, repository: { full_name: "example/shop" } });
}

/** Configure the fixture's site and turn push-to-deploy on, returning its token. */
async function withWebhook(fx: Fixture, branch = "main"): Promise<string> {
  await action(fx, ["configure", `--domain=${DOMAIN}`],
    JSON.stringify({ remote: fx.bare, branch, directory: "", postDeploy: "" }));
  const enabled = await action(fx, ["webhook-enable", `--domain=${DOMAIN}`]);
  return enabled.data.webhook.token;
}

/** The record as it is on disk, which is the only place the token is kept. */
function storedWebhook(fx: Fixture): { token: string; lastDelivery: string; lastDeliveryAt: string; lastDeliveryJob: string } | null {
  return JSON.parse(readFileSync(join(fx.root, "state", "sites", `${DOMAIN}.json`), "utf8")).webhook ?? null;
}

test("the webhook token is minted, kept, rotated and invalidated", async () => {
  const fx = fixture();
  try {
    const token = await withWebhook(fx);
    expect(token).toMatch(WEBHOOK_TOKEN_RE);

    // Enabling again keeps the URL that is already in the repository.
    expect((await action(fx, ["webhook-enable", `--domain=${DOMAIN}`])).data.webhook.token).toBe(token);

    const rotated = (await action(fx, ["webhook-enable", `--domain=${DOMAIN}`, "--replace"])).data.webhook.token;
    expect(rotated).toMatch(WEBHOOK_TOKEN_RE);
    expect(rotated).not.toBe(token);

    // Saving the repository settings again does not revoke a live URL.
    await action(fx, ["configure", `--domain=${DOMAIN}`],
      JSON.stringify({ remote: fx.bare, branch: "main", directory: "", postDeploy: "true" }));
    expect(storedWebhook(fx)!.token).toBe(rotated);

    // The site's own page is given the token; the fleet page is not.
    expect((await action(fx, ["status", `--domain=${DOMAIN}`])).data.site.config.webhook.token).toBe(rotated);
    expect((await action(fx, ["sites"])).data.sites[0].config.webhook.token).toBe("");

    const off = await action(fx, ["webhook-disable", `--domain=${DOMAIN}`]);
    expect(off.ok).toBe(true);
    expect(storedWebhook(fx)).toBeNull();
    // A delivery to the old URL is now refused like any other stranger's.
    expect((await action(fx, ["hook", `--domain=${DOMAIN}`], JSON.stringify({ token: rotated }))).ok).toBe(false);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("a delivery is authenticated by its token and nothing else", async () => {
  const fx = fixture();
  try {
    const token = await withWebhook(fx);
    const deliver = (payload: Record<string, unknown>) =>
      action(fx, ["hook", `--domain=${DOMAIN}`], JSON.stringify(payload));

    // A token of another length must be refused by the length check rather
    // than crash the comparison, which is what timingSafeEqual does on one.
    expect((await deliver({ token: "short" })).ok).toBe(false);
    expect((await deliver({})).ok).toBe(false);
    // The right length and the wrong value: one character short of the token.
    const nearMiss = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    const wrong = await deliver({ token: nearMiss });
    expect(wrong.ok).toBe(false);
    // Nothing was queued and nothing was recorded for a delivery that failed
    // to authenticate: only the operator's own page may learn it happened.
    expect(storedWebhook(fx)!.lastDeliveryAt).toBe("");
    expect((await action(fx, ["jobs"])).data.jobs).toEqual([]);

    const accepted = await deliver({ token, body: push("refs/heads/main") });
    expect(accepted.ok).toBe(true);
    expect(accepted.data.deployed).toBe(true);
    expect(accepted.data.outcome).toBe("started a deployment");

    const job = (await action(fx, ["jobs"])).data.jobs[0];
    expect(job.id).toBe(accepted.data.job);
    expect(job.startedBy).toBe("push");
    expect(job.state).toBe("queued");
    expect(storedWebhook(fx)!.lastDeliveryJob).toBe(job.id);
    expect(storedWebhook(fx)!.lastDeliveryAt).not.toBe("");

    // The duplicate-job guard is what makes a redelivery a no-op.
    const replay = await deliver({ token, body: push("refs/heads/main") });
    expect(replay.ok).toBe(true);
    expect(replay.data.deployed).toBe(false);
    expect(replay.data.outcome).toContain("already queued");
    expect((await action(fx, ["jobs"])).data.jobs.length).toBe(1);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("a delivery without the token is refused at once, not after waiting for the site's lock", async () => {
  const fx = fixture();
  try {
    await withWebhook(fx);
    mkdirSync(join(fx.root, "locks"), { recursive: true });
    const held = await acquireFileLock(join(fx.root, "locks", `git-${DOMAIN}.lock`), 1, "held");
    try {
      const started = Date.now();
      const refused = await action(fx, ["hook", `--domain=${DOMAIN}`], JSON.stringify({ token: "A".repeat(43) }));
      expect(refused.ok).toBe(false);
      expect(refused.error).toContain("no delivery");
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      held.release();
    }
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("a push for another branch and a ping are reported rather than deployed", async () => {
  const fx = fixture();
  try {
    const token = await withWebhook(fx);
    const deliver = (payload: Record<string, unknown>) =>
      action(fx, ["hook", `--domain=${DOMAIN}`], JSON.stringify(payload));

    const otherBranch = await deliver({ token, body: push("refs/heads/dev") });
    expect(otherBranch.data.deployed).toBe(false);
    expect(otherBranch.data.outcome).toContain("refs/heads/dev");
    expect(storedWebhook(fx)!.lastDelivery).toContain("refs/heads/dev");

    const ping = await deliver({ token, event: "ping" });
    expect(ping.data.deployed).toBe(false);
    expect(ping.data.outcome).toContain("ping");

    expect((await action(fx, ["jobs"])).data.jobs).toEqual([]);

    // The URL is the whole credential, so a delivery that carries it deploys.
    const pushed = await deliver({ token, body: push("refs/heads/main") });
    expect(pushed.data.deployed).toBe(true);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("push-to-deploy cannot be turned on for a site with no repository", async () => {
  const fx = fixture();
  try {
    const refused = await action(fx, ["webhook-enable", `--domain=${DOMAIN}`]);
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("no repository configured");
    expect((await action(fx, ["webhook-enable", "--domain=absent.example.test"])).ok).toBe(false);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});
