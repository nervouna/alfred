import { spawn } from "node:child_process";

interface Options {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeout: number;
  grace?: number;
  signal?: AbortSignal;
  input?: string;
  output?: (chunk: string) => void;
  error?: (chunk: string) => void;
  onTimeout?: () => void;
}

export function start(argv: string[], options: Options) {
  const { signal, timeout, output, error } = options;
  signal?.throwIfAborted();
  if (timeout <= 0) throw new Error("Deadline reached");
  const child = spawn(argv[0]!, argv.slice(1), {
    cwd: options.cwd, env: options.env, stdio: [options.input ? "pipe" : "ignore", output ? "pipe" : "ignore", error ? "pipe" : "ignore"],
  });
  child.stdout?.setEncoding("utf8").on("data", output!);
  child.stderr?.setEncoding("utf8").on("data", error!);
  let active = true;
  let interrupted: number | undefined;
  child.stdin?.on("error", () => { interrupted ??= 1; });
  child.stdin?.end(options.input);
  let escalation: NodeJS.Timeout | undefined;
  function stop() {
    if (active && !escalation) {
      child.kill("SIGTERM");
      escalation = setTimeout(() => child.kill("SIGKILL"), options.grace ?? 10000);
    }
    return finished;
  }
  function cancel() {
    interrupted ??= 143;
    void stop();
  }
  const timer = setTimeout(() => {
    if (interrupted === undefined) {
      interrupted = 124;
      options.onTimeout?.();
    }
    void stop();
  }, timeout);
  const finished = new Promise<number>(resolve => {
    child.once("error", () => { interrupted ??= 127; });
    child.once("exit", () => { active = false; });
    child.once("close", code => {
      active = false;
      clearTimeout(timer);
      clearTimeout(escalation);
      signal?.removeEventListener("abort", cancel);
      resolve(interrupted ?? code ?? 1);
    });
  });
  signal?.addEventListener("abort", cancel, { once: true });
  return { active: () => active && !escalation, stop, finished };
}

export class CommandFailure extends Error {
  readonly exit: number;
  readonly timedOut: boolean;

  constructor(exit: number, timedOut: boolean, message = "Command failed") {
    super(message);
    this.exit = exit;
    this.timedOut = timedOut;
  }
}

export async function output(argv: string[], options: Options & { raw?: boolean }): Promise<string> {
  let text = "";
  let timedOut = false;
  const child = start(argv, {
    ...options,
    onTimeout() { timedOut = true; },
    output(chunk) {
      if (text.length < 8_388_608) text += chunk;
    },
  });
  const code = await child.finished;
  if (code !== 0) throw new CommandFailure(code, timedOut);
  if (text.length >= 8_388_608) throw new Error("Command failed");
  return options.raw ? text : text.trim();
}
