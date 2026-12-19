import { PairingSchema } from "../src/api/schema.ts";

type Review =
  | { kind: "package" | "contract" | "app" }
  | { kind: "ui"; group: string; pairing: () => Promise<unknown> };

interface ReviewSession {
  session: string;
  commit: string;
  isolated: boolean;
  scratch: boolean;
  udid?: string;
}

export interface IOSReviewRunner {
  verify(commit: string, kind: Review["kind"]): Promise<ReviewSession | undefined>;
  run(session: string, argv: string[], env: Record<string, string>): Promise<number>;
}

function pending(reason: string): never {
  throw new Error(`iOS review pending: ${reason}`);
}

if (import.meta.main) pending("call reviewIOS from a trusted external runner");

export async function reviewIOS(runner: IOSReviewRunner | undefined, commit: string, check: Review): Promise<void> {
  if (typeof runner?.run !== "function" || !/^[a-f0-9]{40}$/.test(commit)) pending("need a trusted runner and the full candidate commit");
  const { kind } = check;
  if (!["contract", "package", "app", "ui"].includes(kind)) pending("unknown check");
  if (kind === "ui") {
    if (!/^[A-Za-z]+UITests$/.test(check.group) || ["ShareUITests", "PushUITests"].includes(check.group)) pending("unsupported UI group");
    if (typeof check.pairing !== "function") pending("need a separate scratch service");
  }
  const simulator = kind === "app" || kind === "ui";
  let initial: ReviewSession | undefined;

  const run = async (argv: string[], env: Record<string, string> = {}) => {
    let verified: ReviewSession | undefined;
    try {
      verified = await runner.verify(commit, kind);
    } catch {
      pending("runner verification failed");
    }
    if (verified?.isolated !== true || verified.scratch !== true || verified.commit !== commit) {
      pending("unverified isolation or scratch inputs");
    }
    if (typeof verified.session !== "string" || !verified.session.trim()) pending("no verified session");
    if (simulator && (typeof verified.udid !== "string" || !verified.udid.trim())) pending("no approved simulator");
    if (initial && (initial.session !== verified.session || initial.udid !== verified.udid)) pending("review session changed");
    initial ??= { ...verified };
    const status = await runner.run(initial.session, argv, env);
    if (status !== 0) throw new Error(`${kind} review: ${argv[0]} exited with status ${status}`);
    return initial;
  };

  if (kind === "contract") {
    await run(["npm", "run", "check"]);
    await run(["npm", "test"]);
  }
  if (kind === "contract" || kind === "package") {
    await run(["swift", "test", "--package-path", "ios/AlfredKit"]);
    if (kind === "package") return;
  }
  const { udid } = await run(["xcodegen", "generate", "--spec", "ios/project.yml"]);
  const project = ["-project", "ios/Alfred.xcodeproj", "-scheme", "Alfred"];
  const derivedData = ["-derivedDataPath", "ios/build"];
  if (kind === "contract") {
    await run(["xcodebuild", ...project, "-destination", "generic/platform=iOS Simulator", ...derivedData, "CODE_SIGNING_ALLOWED=NO", "build"]);
    return;
  }

  if (!udid) pending("no approved simulator");
  const queue = ["simq", "run", "--device", udid, "--", "xcodebuild"];
  const target = [...project, "-destination", `id=${udid}`, ...derivedData];
  await run([...queue, "build-for-testing", ...target]);
  const env: Record<string, string> = {};
  let suite = "AlfredTests";
  if (kind === "ui") {
    const pairing = PairingSchema.safeParse(await check.pairing());
    if (!pairing.success || !pairing.data.server.startsWith("http://127.0.0.1:") || pairing.data.access.clientId !== "app-dev.access") {
      pending("need scratch app-dev pairing");
    }
    env.TEST_RUNNER_ALFRED_PAIRING = JSON.stringify(pairing.data);
    suite = `AlfredUITests/${check.group}`;
  }
  await run([...queue, "test-without-building", ...target, `-only-testing:${suite}`, "-collect-test-diagnostics", "never"], env);
}
