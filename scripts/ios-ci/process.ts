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
  child.stdin?.on("error", () => { interrupted = 1; });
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
    interrupted = 143;
    void stop();
  }
  const timer = setTimeout(() => {
    interrupted = 124;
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
  return { active: () => active, stop, finished };
}

export async function output(argv: string[], options: Options): Promise<string> {
  let text = "";
  const child = start(argv, { ...options, output(chunk) {
    if (text.length < 8_388_608) text += chunk;
  } });
  const code = await child.finished;
  if (code !== 0 || text.length >= 8_388_608) throw new Error("Command failed");
  return text.trim();
}
