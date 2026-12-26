import { isDeepStrictEqual } from "node:util";

import { DEFAULT_BOT_ID, type ComputerExecRecord, type Event, type Task } from "../../api/schema.ts";

type Of<T extends Event["type"]> = Extract<Event, { type: T }>;
type QuestionEvent = Of<"question.asked" | "question.answered">;
type ExecutionEvent = Of<"computer.exec">;

interface RunEvidence {
  botId: string;
  runId: string;
  events: Of<"run.updated">[];
}

function questionStatus(events: QuestionEvent[]) {
  const [ask, reply] = events;
  if (events.length !== 2 || ask?.type !== "question.asked" || reply?.type !== "question.answered") return "unresolved";
  const { answers, cancelled } = reply.data;
  if (cancelled) return "cancelled";
  const texts = ask.data.questions.map(question => question.question);
  if (new Set(texts).size !== texts.length || Object.keys(answers).length !== texts.length) return "unresolved";
  return texts.every(text => Object.hasOwn(answers, text)) ? "answered-unverified" : "unresolved";
}

function terminal({ events }: RunEvidence) {
  const last = events.at(-1)?.data;
  if (!last?.endedAt || last.status === "running" || last.status === "queued") return false;
  let previous: string | undefined;
  for (const { data } of events.slice(0, -1)) {
    if (data.kind !== last.kind || data.taskId !== last.taskId || data.documentId !== last.documentId ||
      data.parentRunId !== last.parentRunId || data.askedBy !== last.askedBy || data.endedAt) return false;
    if (data.status === "running" && data.startedAt === last.startedAt && previous !== "running") {
      previous = "running";
    } else if (data.status === "queued" && !previous) {
      previous = "queued";
    } else {
      return false;
    }
  }
  return true;
}

function exitRecorded(events: ExecutionEvent[]) {
  const first = events[0]?.data;
  const end = events.at(-1)?.data;
  if (!first || !end || end.started || end.error !== null) return false;
  if ((end.exitCode === null) === (end.signal === null)) return false;
  if (end.signal !== null && !/^SIG[A-Z0-9]{1,16}$/.test(end.signal)) return false;
  if (end.tool !== "job") return events.length === 1 && !end.jobId;
  return events.length === 2 && !!end.jobId && first.tool === "job" && first.started === true &&
    first.exitCode === null && first.signal === null && first.error === null && first.stoppedBy === null &&
    first.durationMs === 0 && first.stdoutBytes === 0 && first.stderrBytes === 0 &&
    first.profile === end.profile && first.cwd === end.cwd && first.cut === end.cut &&
    isDeepStrictEqual(first.argv, end.argv);
}

function jobScope(data: ComputerExecRecord, eventId: number) {
  if (!data.jobId) return String(eventId);
  return JSON.stringify([data.botId, data.computerId, data.runId, data.jobId]);
}

function append<T>(groups: Map<string, T[]>, key: string, event: T) {
  const group = groups.get(key);
  if (group) group.push(event);
  else groups.set(key, [event]);
}

export function evidence(events: Event[], tasks: Task[]) {
  const questions = new Map<string, QuestionEvent[]>();
  const grants: Of<"computer.access">[] = [];
  const runs = new Map<string, RunEvidence>();
  const executions = new Map<string, ExecutionEvent[]>();

  function run(runId: string, botId = DEFAULT_BOT_ID) {
    const key = JSON.stringify([botId, runId]);
    const found = runs.get(key);
    if (found) return found;
    const entry: RunEvidence = { botId, runId, events: [] };
    runs.set(key, entry);
    return entry;
  }

  for (const event of events) {
    if (event.type === "computer.access") grants.push(event);
    if (event.type === "run.updated") run(event.data.id, event.data.botId).events.push(event);
    if (event.type === "question.asked" || event.type === "question.answered") {
      const { id, botId, runId } = event.data;
      run(runId, botId);
      append(questions, JSON.stringify([botId ?? DEFAULT_BOT_ID, runId, id]), event);
    }
    if (event.type === "computer.exec") append(executions, jobScope(event.data, event.id), event);
    if ((event.type === "message.created" || event.type === "computer.exec") && event.data.runId) {
      run(event.data.runId, event.data.botId);
    }
  }
  for (const task of tasks) {
    if (task.lastRunId) run(task.lastRunId, task.botId);
  }

  return {
    questions: Array.from(questions.values(), events => ({ events, status: questionStatus(events) })),
    grants,
    runs: Array.from(runs.values(), entry => ({ ...entry, status: terminal(entry) ? "terminal" as const : "unverified" as const })),
    executions: Array.from(executions.values(), events => ({ events, status: exitRecorded(events) ? "exit-recorded" as const : "unverified" as const })),
  };
}
