// What both entry points share: check the request, run it, print the result,
// and leave nothing behind on any way out.

import { isXHost } from "./address.ts";
import { browse, cleanupNow, type Config } from "./browse.ts";
import { parseRequest, RequestError, type Request } from "./request.ts";

function leave(code: number, stdout?: string, stderr?: string): Promise<never> {
  return new Promise(() => {
    if (stderr !== undefined) process.stderr.write(`${stderr}\n`);
    if (stdout !== undefined) process.stdout.write(stdout, () => process.exit(code));
    else process.exit(code);
  });
}

/** Never returns: it exits with 0 (printed), 2 (the request is invalid) or 3 (the browser failed). */
export async function cli(argument: string, config: Config): Promise<never> {
  const ending = async (code: number) => {
    await cleanupNow();
    await leave(code);
  };
  process.once("SIGTERM", () => void ending(143));
  process.once("SIGINT", () => void ending(130));
  process.once("SIGHUP", () => void ending(129));
  const failed = async (err: unknown) => {
    await cleanupNow();
    await leave(3, undefined, `alfred-browse: failed: ${String((err as Error)?.message ?? err).split("\n")[0]?.slice(0, 200)}`);
  };
  process.once("uncaughtException", (err) => void failed(err));
  process.once("unhandledRejection", (err) => void failed(err));

  let request: Request;
  try {
    request = parseRequest(argument);
    if (isXHost(new URL(request.url).hostname)) throw new RequestError("url is on X: it goes through its own tools, not the browser");
  } catch (err) {
    if (err instanceof RequestError) return leave(2, undefined, `alfred-browse: invalid request: ${err.message}`);
    throw err;
  }
  const outcome = await browse(request, config);
  return outcome.code === 0 ? leave(0, outcome.stdout) : leave(outcome.code, undefined, outcome.stderr);
}
