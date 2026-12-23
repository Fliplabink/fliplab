import { execFileSync, spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Start time and command line of a process, or null. Together they tell our process from a later one with the same id. */
export function identity(pid) {
  try {
    return execFileSync("ps", ["-ww", "-o", "lstart=,command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

const signal = (pid, name) => {
  try {
    process.kill(-pid, name); // every child leads its own process group
  } catch {
    // already gone
  }
};

export async function portIsFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen(port, () => s.close(() => resolve(true)));
  });
}

/** Starts, records and stops the processes of one demo run, and nothing else. */
export class Processes {
  #running = [];
  #stopping = false;
  /** True from the moment the state directory belongs to this run. */
  owner = false;
  /** With `server` a service that stops is started again, and output goes to stdout instead of files. */
  constructor(dir, onExit, { server = false } = {}) {
    this.server = server;
    this.pidFile = path.join(dir, "pids.json");
    this.logs = path.join(dir, "logs");
    this.onExit = onExit;
  }

  /** Stops what a killed earlier run left behind. Refuses to start next to a run that is still alive. */
  async takeOver() {
    if (existsSync(this.pidFile)) {
      const old = JSON.parse(readFileSync(this.pidFile, "utf8"));
      if (old.parent.pid !== process.pid && identity(old.parent.pid) === old.parent.identity) throw new Error(`The demo is already running (process ${old.parent.pid}). Stop it first.`);
      const left = old.children.filter((c) => c.identity && identity(c.pid) === c.identity);
      for (const c of left) signal(c.pid, "SIGTERM");
      if (left.length) await sleep(2_000);
      for (const c of left) if (identity(c.pid) === c.identity) signal(c.pid, "SIGKILL");
    }
    this.owner = true;
    rmSync(this.logs, { recursive: true, force: true });
    mkdirSync(this.logs, { recursive: true });
    this.all = this.server ? process.stdout : createWriteStream(path.join(this.logs, "all.log"));
    this.#save();
  }

  #save() {
    writeFileSync(this.pidFile, JSON.stringify({ parent: { pid: process.pid, identity: identity(process.pid) }, children: this.#running.map(({ name, pid, identity }) => ({ name, pid, identity })) }, null, 1));
  }

  #spawn(name, cmd, args, { cwd, env } = {}) {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const file = this.server ? null : createWriteStream(path.join(this.logs, `${name}.log`), { flags: "a" });
    const tail = [];
    for (const stream of [child.stdout, child.stderr])
      createInterface({ input: stream }).on("line", (line) => {
        file?.write(`${line}\n`);
        this.all.write(`[${name}] ${line}\n`);
        tail.push(line);
        if (tail.length > 40) tail.shift();
      });
    const entry = { name, pid: child.pid, child, tail };
    entry.closed = new Promise((resolve) => {
      child.once("error", (e) => { tail.push(e.message); resolve(-1); });
      child.once("close", (code, sig) => resolve(code ?? sig));
    });
    if (child.pid) {
      entry.identity = identity(child.pid);
      this.#running.push(entry);
      this.#save();
    }
    entry.closed.then(() => {
      this.#running = this.#running.filter((r) => r !== entry);
      file?.end();
      if (!this.#stopping) this.#save();
    });
    return entry;
  }

  /** Runs a command to its end. */
  async run(name, cmd, args, options) {
    const p = this.#spawn(name, cmd, args, options);
    const code = await p.closed;
    if (code !== 0) throw new Error(`${name} failed (${code}). See ${path.join(this.logs, `${name}.log`)}\n${p.tail.join("\n")}`);
  }

  /** Starts a service. If it stops by itself, the whole demo stops; on a server it is started again. */
  service(name, cmd, args, options, failures = 0) {
    const p = this.#spawn(name, cmd, args, options);
    const since = Date.now();
    p.closed.then(async (code) => {
      if (this.#stopping || p.halted) return;
      if (this.server) {
        const again = Date.now() - since > 300_000 ? 0 : failures;
        const wait = Math.min(60, 2 ** (again + 1));
        console.error(`[server] ${name} stopped (${code}), starting it again in ${wait}s`);
        await sleep(wait * 1000);
        if (!this.#stopping) this.service(name, cmd, args, options, again + 1);
      } else this.onExit(new Error(`${name} stopped (${code}). See ${path.join(this.logs, `${name}.log`)}\n${p.tail.join("\n")}`));
    });
  }

  /** Stops one service on purpose, while the others go on. */
  async halt(name) {
    const p = this.#running.find((r) => r.name === name);
    if (!p) return;
    p.halted = true;
    signal(p.pid, "SIGTERM");
    await Promise.race([p.closed, sleep(10_000).then(() => signal(p.pid, "SIGKILL"))]);
    await p.closed;
  }

  /** Last started, first stopped, so that no service loses the chain under it. */
  async stop() {
    this.#stopping = true;
    const wait = (list, ms) => Promise.race([Promise.all(list.map((p) => p.closed)), sleep(ms)]);
    const chain = this.#running.filter((p) => p.name === "anvil");
    const rest = this.#running.filter((p) => p.name !== "anvil").reverse();
    for (const [list, ms] of [[rest, 12_000], [chain, 5_000]]) {
      for (const p of list) signal(p.pid, "SIGTERM");
      await wait(list, ms);
      const stuck = list.filter((p) => this.#running.includes(p));
      for (const p of stuck) signal(p.pid, "SIGKILL");
      await wait(stuck, 2_000);
    }
    rmSync(this.pidFile, { force: true });
  }
}
