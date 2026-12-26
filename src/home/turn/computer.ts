import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { computerCalls, jobProfile, writeArgv } from "../../agent/computer-exec-tools.ts";
import { DEFAULT_BOT_ID } from "../../api/schema.ts";
import { ComputerAccess } from "../../computers/access.ts";
import type { JobHub } from "../../computers/hub.ts";
import { EventLog } from "../../events.ts";
import type { DeviceStore } from "../../workbench/devices.ts";
import { HomeOperations, type OperationHost, type OperationRun, type WriteRequest } from "../operations/index.ts";

export interface ScratchComputer {
  id: string;
  unlocked(): boolean;
  hub: JobHub;
  lookup?: OperationHost["lookup"];
}

interface ComputerContext {
  directory: string;
  devices: DeviceStore;
  computer: ScratchComputer;
  principal: string;
  runId: string;
  signal?: AbortSignal;
  active(): boolean;
  authenticatedOwner(): boolean;
  approver(): string | undefined;
}

export function computerOperations(db: DatabaseSync, context: ComputerContext) {
  const { directory, devices, computer, principal, runId, signal } = context;
  const botId = DEFAULT_BOT_ID;
  const events = new EventLog(join(directory, "grants.jsonl"));
  const computerId = computer.id;
  function current(): OperationRun {
    const identity: OperationRun = {
      principal, conversationId: botId, runId, botId,
      actor: "main", authenticatedOwner: context.authenticatedOwner(), attended: true,
      active: false, tools: [], pdfDocuments: false,
    };
    if (!signal) return identity;
    const grant = new ComputerAccess({ events }).get(botId, computerId);
    const last = events.readSince(0, Number.MAX_SAFE_INTEGER).findLast((event) =>
      event.type === "computer.access" && event.data.computerId === computerId && event.data.botId === botId);
    const registered = devices.list().some((device) =>
      device.id === computerId && !device.revokedAt && device.role === "computer");
    const device = context.approver();
    const unlocked = computer.unlocked() && (!device || devices.isActive(device));
    return {
      ...identity, active: context.active() && !signal.aborted, tools: ["Read", "computer_write"],
      computer: grant && last && {
        botId, computerId, grantRevision: last.id, profile: grant.profile,
        registered, unlocked, scratch: true,
      },
    };
  }

  async function dispatch(write: WriteRequest) {
    const device = context.approver();
    if (!signal || signal.aborted || !device || !devices.isActive(device)) return;
    const access = new ComputerAccess({ events });
    const grant = access.get(botId, computerId);
    if (!grant || write.computerId !== computerId || write.botId !== botId || jobProfile(grant, false) !== write.profile) return;
    const calls = computerCalls({ access, hub: computer.hub, botId, runId, unattended: false, signal });
    const bytes = Buffer.from(write.content);
    const job = await calls.runJob(grant, write.profile, "write", { argv: writeArgv(write.path, false) }, 5000, {}, bytes);
    if (!("result" in job) || job.result.stoppedBy || job.result.signal || job.result.code !== 0) return;
    return { operationId: write.operationId, intentId: write.intentId, computerId, outcome: "written" as const, bytes: bytes.length };
  }

  return new HomeOperations(db, { workspace: join(directory, "workspace"), current, dispatch, lookup: computer.lookup });
}
