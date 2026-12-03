// Starting the browser and ending it, with everything it wrote.

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";

import { DevTools } from "./pipe.ts";

export interface LaunchOptions {
  browser: string;
  images: boolean;
  /** The port of the program's own exit (exit.ts). */
  exitPort: number;
  /** Only for the check, which maps names and marks loopback pages public. Never set by the installed launcher. */
  extraArgs?: string[];
}

export function newProfile(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "alfred-browse-"));
}

export function removeProfile(profile: string): void {
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

export function browserArgs(profile: string, options: LaunchOptions): string[] {
  return [
    "--headless",
    "--remote-debugging-pipe",
    `--user-data-dir=${path.join(profile, "data")}`,
    // The browser's own sandbox needs namespaces the observe unit does not allow; the unit is the boundary (docs/computers.md, "The browser program").
    "--no-sandbox",
    // One renderer process and no site isolation keep a heavy page inside the unit's memory; one page, no credentials, nothing to isolate from.
    "--renderer-process-limit=1",
    "--disable-site-isolation-trials",
    "--disable-features=IsolateOrigins,site-per-process,SitePerProcess,Translate,MediaRouter,OptimizationHints",
    // Shared memory in the temporary directory, which is bigger than /dev/shm in the unit.
    "--disable-dev-shm-usage",
    // Everything goes through the program's exit, the machine's own addresses too, and nothing goes around it.
    `--proxy-server=socks5://127.0.0.1:${options.exitPort}`,
    "--proxy-bypass-list=<-loopback>",
    "--disable-quic",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--disable-gpu",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-breakpad",
    "--no-first-run",
    "--no-default-browser-check",
    "--password-store=basic",
    "--use-mock-keychain",
    "--deny-permission-prompts",
    "--mute-audio",
    "--hide-scrollbars",
    ...(options.images ? [] : ["--blink-settings=imagesEnabled=false"]),
    ...(options.extraArgs ?? []),
    // Without an address Chrome opens its new tab page, which the session's filter would sometimes catch and report as refused.
    "about:blank",
  ];
}

export interface Browser {
  devtools: DevTools;
  /** Ends the browser and everything it started in its process group. */
  kill(): Promise<void>;
}

/** Throws when the browser cannot be started. */
export async function launch(profile: string, options: LaunchOptions): Promise<Browser> {
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: profile, LANG: process.env.LANG ?? "C.UTF-8", TMPDIR: os.tmpdir() };
  const child: ChildProcess = spawn(options.browser, browserArgs(profile, options), {
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    detached: true,
    env,
  });
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", () => resolve());
    child.once("error", (err) => reject(err));
  });
  const devtools = new DevTools(child.stdio[4] as Readable, child.stdio[3] as Writable);
  const kill = async (): Promise<void> => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    } catch {
      // The group is already gone.
    }
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 3000))]);
  };
  return { devtools, kill };
}
