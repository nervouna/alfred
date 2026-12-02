// The job's cgroup, below the cgroup the job host's unit delegates to it. Every
// operation is a synchronous file operation: at its task limit the host may not
// be able to start a thread, and ending a job must not need one.

import fs from "node:fs";
import path from "node:path";

export const CGROUP_ROOT = "/sys/fs/cgroup";

export interface JobCgroup {
  /** The file a process writes its pid to in order to join the cgroup. */
  readonly procsFile: string;
  /** Sends `signal` to every process in the cgroup now. */
  signal(signal: NodeJS.Signals): void;
  /** Kills every process in the cgroup, atomically (cgroup.kill, Linux 5.14). */
  kill(): void;
  /** No process is left in it. A cgroup that is gone is empty. */
  isEmpty(): boolean;
  /** Removes the (empty) cgroup; what cannot be removed is left to the unit's end. */
  remove(): void;
}

/** The directory of the cgroup a `/proc/<pid>/cgroup` file says its process is in (cgroup v2 only). */
export function cgroupDirOf(procCgroup: string, root = CGROUP_ROOT): string {
  const line = procCgroup.split("\n").find((l) => l.startsWith("0::"));
  if (line === undefined) throw new Error("not a cgroup v2 system");
  const dir = path.join(root, line.slice(3));
  if (dir !== root && !dir.startsWith(`${root}/`)) throw new Error("the cgroup path is outside the cgroup root");
  return dir;
}

let counter = 0;

/** Creates a cgroup of its own below `parent`. */
export function createJobCgroup(parent: string): JobCgroup {
  counter += 1;
  const dir = path.join(parent, `job-${process.pid}-${counter}`);
  fs.mkdirSync(dir, { mode: 0o755 });
  const file = (name: string) => path.join(dir, name);
  return {
    procsFile: file("cgroup.procs"),
    signal(signal) {
      let pids: string[];
      try {
        pids = fs.readFileSync(file("cgroup.procs"), "utf8").split("\n").filter(Boolean);
      } catch {
        return;
      }
      for (const pid of pids) {
        try {
          process.kill(Number(pid), signal);
        } catch {
          // Gone already.
        }
      }
    },
    kill() {
      try {
        fs.writeFileSync(file("cgroup.kill"), "1");
      } catch {
        // The cgroup is gone, or cannot be killed; isEmpty() tells.
      }
    },
    isEmpty() {
      try {
        return /^populated 0$/m.test(fs.readFileSync(file("cgroup.events"), "utf8"));
      } catch {
        // Unreadable counts as empty only when the cgroup itself is gone.
        return !fs.existsSync(dir);
      }
    },
    remove() {
      try {
        fs.rmdirSync(dir);
      } catch {
        // Still populated or already gone.
      }
    },
  };
}
