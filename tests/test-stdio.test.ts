// Writes that must arrive whole, what counts as a terminal, and the menu's keys
// on a real pseudo-terminal.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { closeSync, constants, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stdio, writeAll } from "../lib/stdio";

const repo = resolve(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "clp-stdio-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A process that opens the pipe at once, and reads it to its end after `sleep` seconds. */
async function fifoReader(name: string, command: string) {
  const path = join(dir, name);
  expect(spawnSync("mkfifo", [path]).status).toBe(0);
  const reader = Bun.spawn(["sh", "-c", `exec 3< "$1"; echo open; ${command}`, "sh", path], { stdout: "pipe" });
  const output = reader.stdout.getReader();
  // Opening for writing waits for the reader, so both ends exist from here.
  const blocking = openSync(path, constants.O_WRONLY);
  const first = new TextDecoder().decode((await output.read()).value);
  expect(first).toBe("open\n");
  const rest = async () => {
    let text = "";
    for (let part = await output.read(); !part.done; part = await output.read()) text += new TextDecoder().decode(part.value);
    return text.trim();
  };
  return { path, blocking, rest, exited: reader.exited };
}

test("a reply larger than the pipe arrives whole when the process exits straight after it", async () => {
  const size = 3_000_000;
  const child = Bun.spawn([process.execPath, "-e", `
    import { stdio } from "./lib/stdio";
    stdio.out(JSON.stringify({ ok: true, data: "é".repeat(${size}) }) + "\\n");
    process.exit(0);`], { cwd: repo, stdout: "pipe", stderr: "inherit" });
  await Bun.sleep(300);
  const reply = JSON.parse(await child.stdout.text()) as { data: string };
  expect(reply.data.length).toBe(size);
  expect(await child.exited).toBe(0);
});

test("a full non-blocking pipe is waited for", async () => {
  const reader = await fifoReader("slow", "sleep 0.3; wc -c <&3");
  const fd = openSync(reader.path, constants.O_WRONLY | constants.O_NONBLOCK);
  closeSync(reader.blocking);
  writeAll(fd, "x".repeat(1_000_000));
  closeSync(fd);
  expect(await reader.rest()).toBe("1000000");
});

test("a reader that has gone is no error; a bad descriptor is", async () => {
  const reader = await fifoReader("gone", "exit 0");
  await reader.exited;
  writeAll(reader.blocking, "nobody hears this");
  closeSync(reader.blocking);
  expect(() => writeAll(reader.blocking, "x")).toThrow("EBADF");
});

test("only a terminal is one", () => {
  const probe = `import { stdio, showsColors } from "./lib/stdio";
    console.log(JSON.stringify([0, 1].map((fd) => stdio.isTerminal(fd)).concat(stdio.columns(1), showsColors(1))));`;
  const piped = spawnSync(process.execPath, ["-e", probe], { cwd: repo, encoding: "utf8", input: "", env: { ...process.env, TERM: "xterm", FORCE_COLOR: "1" } });
  expect(JSON.parse(piped.stdout)).toEqual([false, false, null, false]);
  const devNull = openSync("/dev/null", constants.O_RDWR);
  const nulled = spawnSync(process.execPath, ["-e", `${probe.replace("console.log(", "stdio.err(")}`], { cwd: repo, encoding: "utf8", stdio: [devNull, devNull, "pipe"] });
  closeSync(devNull);
  expect(JSON.parse(nulled.stderr)).toEqual([false, false, null, false]);
  expect(typeof stdio.isTerminal(2)).toBe("boolean");
});

/** Runs a script on a 60-column terminal. `until` waits for text on its screen, `type` presses keys. */
function onTerminal(script: string) {
  let screen = "";
  const decoder = new TextDecoder();
  const file = join(dir, `${Bun.hash(script)}.ts`);
  const child = (async () => {
    await Bun.write(file, script);
    return Bun.spawn([process.execPath, file], {
      cwd: repo,
      env: { ...process.env, TERM: "xterm-256color", NO_COLOR: "" },
      terminal: { cols: 60, rows: 40, data: (_terminal, data) => { screen += decoder.decode(data, { stream: true }); } },
    });
  })();
  return {
    screen: () => screen,
    type: async (keys: string) => { (await child).terminal!.write(keys); },
    hangUp: async () => { (await child).terminal!.close(); },
    exited: async () => (await child).exited,
    until: async (text: string) => {
      const deadline = Date.now() + 10_000;
      while (!screen.includes(text)) {
        if (Date.now() > deadline) throw new Error(`never saw ${JSON.stringify(text)} in ${JSON.stringify(screen)}`);
        await Bun.sleep(10);
      }
    },
  };
}

test("captured keys arrive one by one, unechoed, and the terminal is put back", async () => {
  const run = onTerminal(`
    import { captureKeys, readKeys, showsColors, stdio } from ${JSON.stringify(join(repo, "lib/stdio"))};
    const modes = () => Bun.spawnSync(["stty", "-g"], { stdin: "inherit" }).stdout.toString();
    const before = modes();
    stdio.out(JSON.stringify([stdio.isTerminal(0), stdio.isTerminal(1), stdio.columns(1), showsColors(1)]) + "\\n");
    const restore = captureKeys();
    stdio.out("ready\\n");
    for (let key = readKeys(); key !== "q"; key = readKeys()) stdio.out("<" + JSON.stringify(key) + ">\\n");
    restore();
    stdio.out(before === modes() ? "restored\\n" : "changed\\n");
  `);
  await run.until("ready\r\n");
  expect(run.screen()).toContain("[true,true,60,true]\r\n");
  // Ctrl-C and Enter would otherwise end the process or arrive as "\n".
  for (const [typed, shown] of [["\x03", "\\u0003"], ["\r", "\\r"], ["\x1b[A", "\\u001b[A"], [" ", " "], ["x", "x"]] as const) {
    await run.type(typed);
    await run.until(`<"${shown}">\r\n`);
  }
  await run.type("q");
  expect(await run.exited()).toBe(0);
  expect(run.screen()).toContain("restored\r\n");
  expect(Bun.stripANSI(run.screen()).split("ready\r\n")[1]).toBe('<"\\u0003">\r\n<"\\r">\r\n<"\\u001b[A">\r\n<" ">\r\n<"x">\r\nrestored\r\n');
});

test("a terminal that has gone cannot be put back, and leaving it is no failure", async () => {
  const outcome = join(dir, "hang-up");
  // Each script outlives the hangup, as under nohup, and reports where the terminal cannot.
  const outlive = (body: string) => onTerminal(`
    import { writeFileSync } from "node:fs";
    import { captureKeys, readKeys, stdio } from ${JSON.stringify(join(repo, "lib/stdio"))};
    import { cmdMenu } from ${JSON.stringify(join(repo, "cli/menu"))};
    process.on("SIGHUP", () => {});
    let outcome = "";
    try { ${body} } catch (error) { outcome = String(error); }
    writeFileSync(${JSON.stringify(outcome)}, outcome);
    process.exit(0);
  `);
  const keys = outlive(`
    const restore = captureKeys();
    stdio.out("ready\\n");
    const key = readKeys();
    // Linux ends the read a moment before it hangs the terminal up, and until then stty still works.
    const stty = () => Bun.spawnSync(["stty", "-g"], { stdin: "inherit" }).exitCode;
    const deadline = Date.now() + 10_000;
    let exit = stty();
    while (exit === 0 && Date.now() < deadline) exit = stty();
    outcome = "key " + key + ", stty " + exit;
    restore();
    stdio.out("nobody sees this\\n");
    outcome += ", left";`);
  await keys.until("ready\r\n");
  await keys.hangUp();
  expect(await keys.exited()).toBe(0);
  expect(readFileSync(outcome, "utf8")).toBe("key null, stty 1, left");

  const menu = outlive(`await cmdMenu(); outcome = "left the menu";`);
  await menu.until("Space toggle");
  await menu.hangUp();
  expect(await menu.exited()).toBe(0);
  expect(readFileSync(outcome, "utf8")).toBe("left the menu");
});

test("the menu moves, toggles without applying, fits the terminal and leaves on q", async () => {
  const run = onTerminal(`
    import { cmdMenu } from ${JSON.stringify(join(repo, "cli/menu"))};
    await cmdMenu();
    console.log("left the menu");
    process.exit(0);
  `);
  await run.until("Space toggle");
  const pointed = (screen: string) => Bun.stripANSI(screen.split("\x1b[J").at(-1)!).split("\r\n").findIndex((line) => line.startsWith(" › "));
  const first = pointed(run.screen());
  expect(first).toBeGreaterThan(0);
  const frames = () => run.screen().split("\x1b[J").length;
  const press = async (key: string) => {
    const seen = frames();
    await run.type(key);
    for (let tries = 0; frames() === seen || !run.screen().endsWith("\r\n"); tries++) {
      if (tries > 500) throw new Error(`the menu did not answer ${JSON.stringify(key)}`);
      await Bun.sleep(10);
    }
  };
  await press("j");
  expect(pointed(run.screen())).toBe(first + 1);
  await press("\x1b[A");
  expect(pointed(run.screen())).toBe(first);
  // The key hints fill the last line, so the count is cut off at this width.
  await press(" ");
  expect(run.screen().split("\x1b[J").at(-1)).toContain("\x1b[33m[x]");
  await press(" ");
  expect(run.screen().split("\x1b[J").at(-1)).not.toContain("\x1b[33m[x]");
  const last = Bun.stripANSI(run.screen().split("\x1b[J").at(-1)!).split("\r\n");
  expect(Math.max(...last.map((line) => Bun.stringWidth(line)))).toBe(59);
  await run.type("q");
  expect(await run.exited()).toBe(0);
  expect(run.screen()).toContain("\x1b[?25h");
  expect(run.screen()).toContain("left the menu\r\n");
});
