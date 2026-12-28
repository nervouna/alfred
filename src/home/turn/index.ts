import { createHash } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import { looksLikeSecret } from "../../agent/memory.ts";
import type { QuestionOutcome } from "../../agent/questions.ts";
import { DEFAULT_BOT_ID as bot, MessageSendSchema, type Question, type QuestionAsked, QuestionSchema, RunStopSchema } from "../../api/schema.ts";
import { DeviceStore } from "../../workbench/devices.ts";
import { AskStore } from "../asks/store.ts";
import { Budget, type BudgetPolicy } from "../budget/index.ts";
import { Initiative, type InitiativeHost } from "../initiative/index.ts";
import { Journal, type JournalEvent } from "../journal/index.ts";
import type { AnswerEvidence, MessageSend } from "../journal/records.ts";
import { ModelPolicy, type Assignment, type Choice, type Proposal } from "../models/index.ts";
import type { OperationResult } from "../operations/index.ts";
import { OperationStore } from "../operations/store.ts";
import { AskHistory } from "./ask-history.ts";
import { type AskedHost, type AskTap, captureAsked, type PairedAskHost, SelectedAsk, storedQuestion } from "./asked.ts";
import { type AttachmentHost, type AttachmentMessage, Evidence, selectAttachment } from "./attachment.ts";
import { deliveryCharge } from "./charge.ts";
import { computerOperations, type ScratchComputer } from "./computer.ts";
import { directChat, type DirectHost } from "./direct.ts";
import { dispatch } from "./dispatch.ts";
import { admitFind, type FindHost, SelectedFind } from "./find.ts";
import { History } from "./history.ts";
import {
  captureImage, imageChoice, imageEvidence, ImageEvidence, imageIntent, imageRuntimes, selectImage,
  type ImageHost, type SelectedImage,
} from "./image.ts";
import { capturePage, pageChoice, SelectedPage, type PageHost } from "./page.ts";
import { type NoteHost, SelectedNote } from "./read.ts";
import { captureSearch, searchChoice, selectSearch, textMessage, type SearchHost, type SelectedSearch } from "./search.ts";
import {
  destinations, responsesDestination, textRuntimes, type BusyTextTarget, type Runtime, type Steering, type TextSession, type TurnHost,
} from "./runtime.ts";

export interface SteeringTarget {
  runId: string;
  position: number;
}

export type { BusyTextTarget } from "./runtime.ts";

export interface HomeOptions {
  directory: string;
  token: string;
  policy: BudgetPolicy;
  runCapMicros: number;
  computer: ScratchComputer;
  runtime: Runtime;
  dictation?: boolean;
  note?: NoteHost;
  attachment?: AttachmentHost;
  image?: ImageHost;
  search?: SearchHost;
  page?: PageHost;
  find?: FindHost;
  initiative?: InitiativeHost;
  direct?: DirectHost;
  asked?: AskedHost;
}

type State = NonNullable<ReturnType<Journal["get"]>>["state"];
type RoutedMessage = Pick<MessageSend, "clientId" | "text" | "files" | "input">;

function writer(directory: string) {
  if (!isAbsolute(directory) || (statSync(directory).mode & 0o077)) throw new Error("Private scratch directory required");
  const lock = new DatabaseSync(join(directory, "writer.sqlite"));
  try {
    lock.exec("BEGIN EXCLUSIVE");
    return lock;
  } catch {
    lock.close();
    throw new Error("Home in use");
  }
}

function operationId(runId: string) {
  return "write." + runId;
}

export class TurnHome {
  readonly #options: HomeOptions;
  readonly #devices: DeviceStore;
  readonly #owner = "owner";
  readonly #device: string;
  readonly #connections: DatabaseSync[] = [];
  readonly #core: DatabaseSync;
  readonly #commands: DatabaseSync;
  readonly #journal: Journal;
  readonly #models: ModelPolicy;
  readonly #history: History;
  readonly #budget: Budget;
  readonly #initiative?: Initiative;
  readonly #direct?: ReturnType<typeof directChat>;
  readonly #listeners = new Set<(runId: string, delta: string) => void>();
  readonly #tasks = new Set<Promise<unknown>>();
  #pairedAsk?: { host: PairedAskHost; refresh(): void };
  #askHistory?: AskHistory;
  #pendingAsk?: { runId: string; id: string; apply?: AskTap; resolve(approved: boolean): void };
  #busy?: { choice: Choice; current: boolean; restoredThrough: number; refresh(): void; live?: TextSession };
  #closing?: Promise<void>;
  #credited?: string;
  #active?: { runId: string; controller: AbortController; closing: PromiseWithResolvers<void>; work: Promise<State> };

  constructor(options: HomeOptions) {
    const { directory, search, page, find, image } = options;
    this.#options = {
      ...options, computer: { ...options.computer }, search: search && captureSearch(search), page: page && capturePage(page),
      image: image && captureImage(image),
      asked: options.asked && captureAsked(options.asked),
      find: find && { approved: structuredClone(find.approved), current: () => find.current(), review: answer => find.review(answer) },
    };
    this.#connections.push(writer(directory));
    try {
      this.#devices = new DeviceStore(join(directory, "devices"));
      const owner = this.#devices.authenticate(options.token);
      if (!owner || owner.role) throw new Error("Paired owner required");
      this.#device = owner.id;
      const commands = new DatabaseSync(join(directory, "commands.sqlite"));
      this.#commands = commands;
      this.#connections.push(commands);
      this.#journal = new Journal(commands);
      this.#core = new DatabaseSync(join(directory, "core.sqlite"));
      this.#connections.push(this.#core);
      const now = () => this.#options.policy.now();
      this.#models = new ModelPolicy(this.#core, () => now().getTime());
      this.#history = new History(this.#core);
      this.#budget = new Budget(this.#core, this.#options.policy);
      mkdirSync(join(directory, "engines"), { mode: 0o700, recursive: true });
      if (options.direct) {
        this.#direct = directChat(options.direct, {
          directory: join(directory, "engines"), principal: this.#owner, deviceId: this.#device,
          journal: this.#journal, history: this.#history, models: this.#models, budget: this.#budget,
          now: () => now().getTime(), runCapMicros: options.runCapMicros,
          current: () => this.#authorized(), credentialCheck: () => this.#credentialCheck(),
          paired: id => this.#devices.isActive(id), charge: fact => this.#charge(fact),
        });
      }
      if (this.#options.initiative) {
        const { tasks, taskEvents, grant, choice, adapter, helper } = this.#options.initiative;
        this.#initiative = new Initiative({
          tasks, taskEvents, grant, adapter, helper, now, owner: this.#owner, bot,
          db: this.#core, budget: this.#budget, models: this.#models,
          home: { current: () => this.#authorized(), choice },
        });
      }
    } catch (error) {
      this.#release();
      throw error;
    }
  }

  #release() {
    this.#listeners.clear();
    for (const db of this.#connections.reverse()) db.close();
  }

  #authorize() {
    if (!this.#authorized()) throw new Error("Owner session closed");
  }

  #authorized() {
    if (this.#closing) return false;
    const owner = this.#devices.authenticate(this.#options.token);
    return owner?.id === this.#device && !owner.role;
  }

  #credentialCheck() {
    this.#authorize();
    const width = this.#options.token.length;
    const hashes = new Set(this.#devices.list().map((device) => device.tokenSha256));
    return (value: string) => {
      if (value.length < width) return false;
      for (const word of value.split(/[^A-Za-z0-9_-]+/)) {
        for (let end = width; end <= word.length; end++) {
          const candidate = word.slice(end - width, end);
          const hash = createHash("sha256").update(candidate).digest("hex");
          if (hashes.has(hash)) return true;
        }
      }
      return false;
    };
  }

  containsCredential(value: string) {
    const check = this.#credentialCheck();
    return check(value);
  }

  #track<T>(task: Promise<T>) {
    this.#tasks.add(task);
    return task.finally(() => this.#tasks.delete(task));
  }

  #run(runId: string) {
    const run = this.#journal.get(this.#owner, bot, runId);
    if (!run) throw new Error("Unknown run");
    return run;
  }

  #assignment(runId: string): Assignment {
    return { principal: this.#owner, bot, conversation: bot, role: "primary", turn: runId };
  }

  #operations(runId: string, signal?: AbortSignal) {
    const { directory, computer } = this.#options;
    return computerOperations(this.#core, {
      directory, computer, devices: this.#devices, principal: this.#owner, runId, signal,
      authenticatedOwner: () => this.#authorized(),
      approver: () => this.#history.devices(runId).answer,
      active: () => {
        const state = this.#run(runId).state;
        return !this.#closing && (state === "running" || state === "waiting");
      },
    });
  }

  get attachmentsEnabled() {
    if (this.#options.image && imageRuntimes.has(this.#options.runtime)) return !this.#options.attachment && !this.#options.note;
    return !!this.#options.attachment && !!this.#options.runtime.syntheticPi && !this.#options.note;
  }

  get initiative() {
    this.#authorize();
    return this.#initiative;
  }

  get direct() {
    this.#authorize();
    return this.#direct?.chat;
  }

  get dictationEnabled() {
    const { dictation, runtime } = this.#options;
    return dictation === true && runtime.syntheticPi === true && !runtime.responses;
  }

  #searchFor(clientId: string) {
    const { search } = this.#options;
    if (search?.approved.clientId === clientId) return search;
  }

  #imageFor(clientId: string) {
    const { image } = this.#options;
    if (image?.approved.clientId === clientId) return image;
  }

  #pageFor(clientId: string) {
    const { page } = this.#options;
    if (page?.approved.clientId === clientId) return page;
  }

  #findFor(clientId: string) {
    const { find } = this.#options;
    if (find?.approved.clientId === clientId) return find;
  }

  #askedFor(clientId: string) {
    const paired = this.#pairedAsk?.host;
    if (paired?.clientId === clientId) return paired;
    const { asked } = this.#options;
    if (asked?.clientId === clientId) return asked;
  }

  #allowsDictation({ clientId, files }: AttachmentMessage, choice: Choice) {
    const { note, attachment } = this.#options;
    return this.dictationEnabled && choice.disclose.includes("text") &&
      !files && !this.#searchFor(clientId) && !this.#pageFor(clientId) && !this.#findFor(clientId) &&
      !note?.current() && attachment?.current()?.clientId !== clientId;
  }

  submit(raw: AttachmentMessage & { input?: unknown }, choice?: Choice, targets?: ReadonlyMap<string, SteeringTarget>) {
    this.#authorize();
    const parsed = MessageSendSchema.safeParse({ type: "message.send", ...raw });
    if (!parsed.success || parsed.data.botId) return { status: "unsupported" } as const;
    const message = parsed.data;
    const { clientId, text, files, input } = message;
    if (this.#busy && (files || input === "voice" || !this.#plain(message) || !text.isWellFormed() || text.includes("\0") ||
        targets?.has(clientId) || !isDeepStrictEqual(this.#busy.choice, choice))) return { status: "unsupported" } as const;
    if (input === "voice" && (!choice || targets?.has(clientId) || !this.#allowsDictation(message, choice) ||
        !text.isWellFormed() || text.includes("\0") || !this.#plain(message))) return { status: "unsupported" } as const;
    const search = this.#searchFor(clientId);
    const page = this.#pageFor(clientId);
    const find = this.#findFor(clientId);
    const asked = this.#askedFor(clientId);
    if (asked && !asked.confirm && asked.text !== text) return { status: "unsupported" } as const;
    const image = this.#imageFor(clientId);
    const selected = [search, page, find, image, asked].filter(Boolean).length;
    if ((this.#options.search || page || find || asked) && !this.#plain(message)) return { status: "unsupported" } as const;
    if (selected && ((!image && !textMessage(message)) || targets?.has(clientId) || selected !== 1)) {
      return { status: "unsupported" } as const;
    }
    if (files && (!choice || !this.attachmentsEnabled)) return { status: "unsupported" } as const;
    const prior = this.#journal.lookup(this.#owner, message);
    if (prior?.status === "conflict") return prior;
    const raster = image && imageEvidence(image, message, choice);
    if (image || imageIntent(message)) {
      if (!raster || !imageRuntimes.has(this.#options.runtime) || !this.#options.runtime.responses || input === "voice" ||
          !isDeepStrictEqual(raw.files, files) || !this.#plain(message) || this.containsCredential(JSON.stringify(raster))) {
        if (prior) return { status: "conflict" } as const;
        return { status: "unsupported" } as const;
      }
    }
    const target = targets?.get(clientId);
    if (targets?.has(clientId) && !target) return { status: "conflict" } as const;
    if (prior) {
      const { receipt } = prior;
      if (choice !== undefined && this.#history.selectedDevice(receipt.runId, "find") !== undefined) {
        const saved = this.#commands.prepare("SELECT route FROM gateway_routes WHERE clientId = ? AND version = 1").get(clientId);
        if (typeof saved?.route !== "string" || !isDeepStrictEqual(JSON.parse(saved.route).choice, choice)) {
          return { status: "conflict" } as const;
        }
      }
      if (this.#busy && prior.kind === "steered") {
        const { steering } = this.#checkText(receipt.runId);
        if (!steering?.queue || steering.id > this.#busy.restoredThrough) return { status: "conflict" } as const;
      }
      if (input === "voice" && (!choice || !this.#matchesDictation(message, choice))) return { status: "conflict" } as const;
      if (target && (prior.kind !== "steered" || receipt.runId !== target.runId ||
          this.#run(receipt.runId).steering?.after !== target.position)) return { status: "conflict" } as const;
      if (raster && (this.#savedRoute(clientId) !== this.#route(message, imageChoice, raster) ||
          this.#history.devices(receipt.runId).submit !== this.#device)) return { status: "conflict" } as const;
      if (files) this.request(receipt.runId);
      if (prior.kind === "steered" && this.#history.devices(receipt.runId).submit !== this.#device) {
        return { status: "conflict" } as const;
      }
      return { status: "duplicate", receipt } as const;
    }
    const saved = this.#savedRoute(clientId);
    if (saved && (raster || JSON.parse(saved).image !== undefined) &&
        (!raster || saved !== this.#route(message, imageChoice, raster))) return { status: "conflict" } as const;
    if (target) return this.#steer(message, choice, target);
    const last = this.events(0).at(-1);
    if (last) {
      const terminal = last.kind === "done" || last.kind === "failed" || last.kind === "stopped";
      const uncertain = this.#operations(last.runId).inspect(operationId(last.runId))?.outcome === "uncertain";
      if (!terminal || uncertain) return { status: "conflict" } as const;
    }
    if (raster) {
      this.#saveRoute(clientId, this.#route(message, imageChoice, raster));
    } else if (find) {
      const { directory, runtime } = this.#options;
      const { provider, model, disclose } = find.approved;
      const destination = { provider, model, disclose };
      if (!runtime.syntheticPi || runtime.responses || !this.#supports(destination) ||
          (choice && !isDeepStrictEqual(choice, destination)) || this.containsCredential(JSON.stringify(find.approved))) {
        return { status: "unsupported" } as const;
      }
      const identity = admitFind(find, join(directory, "workspace"), message, this.#options.policy.now().getTime());
      if (!identity) return { status: "unsupported" } as const;
      this.#saveRoute(clientId, this.#route(message, destination, undefined, undefined, identity));
    } else if (choice) {
      if (!this.#supports(choice)) return { status: "conflict" } as const;
      let evidence: Evidence | undefined;
      if (files) {
        const source = this.#options.attachment;
        const selected = source && selectAttachment(source, message, this.#device, choice);
        if (!selected?.lookup()) return { status: "unsupported" } as const;
        evidence = selected.evidence;
        this.#authorize();
      }
      this.#saveRoute(clientId, this.#route(message, choice, evidence));
    } else if (search) {
      this.#saveRoute(clientId, this.#route(message, searchChoice));
    } else if (page) {
      this.#saveRoute(clientId, this.#route(message, pageChoice(page.approved)));
    }
    const admission = this.#journal.admit(this.#owner, message);
    if (admission.status === "accepted") {
      if (files && !raster) this.#credited = admission.receipt.runId;
      this.#history.audit(admission.receipt.runId, "submit", this.#device);
      if (image) this.#history.audit(admission.receipt.runId, "image", this.#device);
      if (search) this.#history.audit(admission.receipt.runId, "search", this.#device);
      if (page) this.#history.audit(admission.receipt.runId, "page", this.#device);
      if (find) this.#history.audit(admission.receipt.runId, "find", this.#device);
      if (asked) this.#history.audit(admission.receipt.runId, "ask", this.#device);
    }
    return admission;
  }

  #steer(message: AttachmentMessage, choice: Choice | undefined, { runId, position }: SteeringTarget) {
    const conflict = { status: "conflict" } as const;
    const { clientId, text, files } = message;
    if (files || !this.#plain(message)) return { status: "unsupported" } as const;
    if (!choice || this.#active || this.#tasks.size || !RunStopSchema.shape.runId.safeParse(runId).success) return conflict;
    const last = this.events(0).at(-1);
    if (last?.runId !== runId || last.id !== position || last.kind !== "progress" || last.key !== "runner") return conflict;
    const { computer } = this.#options;
    const id = operationId(runId);
    const current = this.#operations(runId, new AbortController().signal);
    if (computer.hub.online(computer.id) || current.inspect(id)?.outcome !== "approved") return conflict;
    const call = this.#steeringCall(runId, position, choice);
    if (!call || current.propose(id, call).outcome !== "approved") return conflict;
    if (!this.#authorized() || this.#active || computer.hub.online(computer.id)) return conflict;
    this.#saveRoute(clientId, this.#route(message, choice, undefined, { runId, position }));
    return this.#journal.steer(this.#owner, runId, position, { type: "message.send", clientId, text });
  }

  #plain({ clientId, text }: AttachmentMessage) {
    return !text.trimStart().startsWith("/") && !looksLikeSecret(text) && !looksLikeSecret(clientId) &&
      !/\bBearer\s+\S+/i.test(text) && !this.containsCredential(clientId + "\n" + text);
  }

  bindBusyText(choice: Choice | undefined, refresh: () => void, current = false) {
    this.#authorize();
    if (this.#busy) throw new Error("Busy text already bound");
    if (!choice) {
      if (this.#commands.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'gateway_routes'").get() &&
          this.#commands.prepare("SELECT 1 FROM gateway_routes WHERE json_extract(route, '$.busyText') = 1").get()) {
        throw new Error("Busy text profile required");
      }
      return;
    }
    const { runtime, direct, asked, note, attachment, dictation, image, search, page, find, initiative } = this.#options;
    if (!textRuntimes.has(runtime) || !runtime.syntheticPi || runtime.responses || direct || asked || note || attachment ||
        dictation || image || search || page || find || initiative || this.#pairedAsk || this.#active ||
        !this.#supports(choice) || !isDeepStrictEqual(choice.disclose, ["text"])) throw new Error("Incompatible busy text profile");
    const history = this.events(0);
    const last = history.at(-1);
    this.#busy = { choice, current, refresh, restoredThrough: last?.id ?? 0 };
    for (const event of history) {
      if (event.kind === "accepted") this.#checkText(event.runId);
      if (event.kind === "replied" || (event.kind === "done" && event.answer)) {
        this.#textReceipt(event.runId, event.text, event.answer!);
      }
    }
    if (current && last?.kind === "accepted" && !this.#models.inspect(this.#assignment(last.runId))) {
      this.#authorize();
      if (this.#journal.stop(this.#owner, last.runId).status !== "applied") throw new Error("Text recovery failed");
    }
  }

  #checkText(runId: string) {
    const { choice, current } = this.#busy!;
    const run = this.#run(runId);
    const { intent, steering } = run;
    this.#destination(intent, choice);
    const devices = this.#history.devices(runId);
    if (intent.input !== "text" || intent.files || !this.#plain(intent) || devices.submit !== this.#device ||
        devices.answer || this.#operations(runId).inspect(operationId(runId))) throw new Error("Invalid text assignment");
    if (steering) {
      const { queue } = steering;
      if (!queue || !this.#plain(steering)) throw new Error("Invalid text queue");
      const target = { runId, position: steering.after, clientId: queue.client, attemptId: queue.attemptId };
      this.#destination(steering, choice, target);
    }
    const assignment = this.#assignment(runId);
    const model = this.#models.inspect(assignment);
    if (!model && current && (run.state === "accepted" || run.state === "stopped")) {
      const claimed = this.events(0).some(event => event.runId === runId && event.kind === "claimed");
      const proposal = this.#core.prepare("SELECT 1 FROM model_proposals WHERE json_extract(card, '$.assignment.turn') = ?").get(runId);
      if (claimed || proposal || this.#history.attempts(runId).length || this.#budget.report(this.#owner, runId).runCapMicros !== null) {
        throw new Error("Incomplete text selection");
      }
      return run;
    }
    if (!model && run.state === "accepted") return run;
    const row = this.#core.prepare("SELECT proposal FROM model_turns WHERE turn = ? AND scope = ?")
      .get(runId, JSON.stringify([this.#owner, bot, bot, "primary"]));
    const approval = row && this.#models.proposal(assignment, String(row.proposal));
    if (approval?.decision !== "accept" || approval.proposal.id !== row?.proposal || !isDeepStrictEqual(approval.proposal.assignment, assignment) ||
        !isDeepStrictEqual(approval.proposal.choice, choice) || !isDeepStrictEqual(model?.choice, choice)) {
      throw new Error("Text selection changed");
    }
    return run;
  }

  #textReceipt(runId: string, text: string, answer: AnswerEvidence, run = this.#checkText(runId)) {
    const first = run.intent.clientId === answer.client;
    if (!first && run.steering?.clientId !== answer.client) throw new Error("Text reply has no matching input");
    const phase = first ? "initial" : "followUp";
    const charge = this.#budget.inspect(this.#owner, answer.attemptId);
    const call = this.#core.prepare("SELECT response FROM turn_calls WHERE id = ? AND run = ? AND request = ? AND phase = ?")
      .get(answer.attemptId, runId, runId + ".0", phase);
    if (charge?.runId !== runId || charge.status !== "settled" || charge.purpose !== phase ||
        charge.model !== this.#busy!.choice.model || charge.actualMicros === null || charge.reason ||
        call?.response !== JSON.stringify({ kind: "answer", text })) throw new Error("Text receipt unavailable");
  }

  #currentText(runId: string, intent: RoutedMessage) {
    try {
      const run = this.#checkText(runId);
      const { replied } = run;
      if (replied) this.#textReceipt(runId, replied.text, replied.answer, run);
      return isDeepStrictEqual(run.intent, intent);
    } catch {
      return false;
    }
  }

  busyTarget() {
    this.#authorize();
    const target = this.#busy?.live?.target();
    if (!target || this.#active?.runId !== target.runId || this.#active.controller.signal.aborted) return;
    const { runId, position } = target;
    const model = this.#models.inspect(this.#assignment(runId));
    const last = this.events(0).at(-1);
    if (last?.kind !== "claimed" || last.id !== position || last.runId !== runId || last.clientId !== target.clientId ||
        model?.status !== "running" || model.id !== target.attemptId ||
        this.#budget.inspect(this.#owner, model.id)?.status !== "dispatched") return;
    this.#checkText(runId);
    return target;
  }

  #textMessage(command: MessageSend) {
    const parsed = MessageSendSchema.safeParse(command);
    if (!parsed.success || parsed.data.botId || parsed.data.files || parsed.data.input === "voice" ||
        !this.#plain(parsed.data) || !parsed.data.text.isWellFormed() || parsed.data.text.includes("\0")) return;
    return parsed.data;
  }

  #textRetry(message: MessageSend): "duplicate" | "conflict" | undefined {
    const prior = this.#journal.lookup(this.#owner, message);
    if (!prior || prior.status === "conflict") return prior?.status;
    try {
      this.#checkText(prior.receipt.runId);
      return "duplicate";
    } catch {
      return "conflict";
    }
  }

  admitCurrentText(command: MessageSend) {
    this.#authorize();
    const busy = this.#busy;
    const message = this.#textMessage(command);
    if (!busy?.current || !message) return "unsupported" as const;
    const prior = this.#textRetry(message);
    if (prior) return prior;
    const pending = busy.live?.admission;
    if (pending) {
      return pending.then(() => {
        this.#authorize();
        return this.#textRetry(message) ?? "conflict" as const;
      }, () => "conflict" as const);
    }
    const target = this.busyTarget();
    if (target) return this.submitBusy(message, target);
    if (this.#active) return "conflict" as const;
  }

  async submitBusy(command: MessageSend, observed: BusyTextTarget): Promise<"accepted" | "duplicate" | "conflict" | "unsupported"> {
    this.#authorize();
    const message = this.#textMessage(command);
    if (!message) return "unsupported";
    const { text, clientId } = message;
    const busy = this.#busy;
    if (!busy || !observed || !RunStopSchema.shape.runId.safeParse(observed.runId).success) return "conflict";
    const { runId, position } = observed;
    const target = { runId, position, clientId: observed.clientId, attemptId: observed.attemptId };
    if (!isDeepStrictEqual(target, observed)) return "conflict";
    if (this.#active?.runId === runId && busy.live?.admission) {
      try {
        await busy.live.admission;
        this.#authorize();
      } catch {
        return "conflict";
      }
    }
    const request = { type: "message.send", clientId, text } as const;
    const prior = this.#journal.lookup(this.#owner, request, runId);
    if (prior) {
      if (prior.status === "conflict") return "conflict";
      const { steering } = this.#checkText(runId);
      if (steering?.after !== position || this.#savedRoute(clientId) !== this.#route(request, busy.choice, undefined, target)) {
        return "conflict";
      }
      return "duplicate";
    }
    const live = busy.live;
    if (!live || !isDeepStrictEqual(this.busyTarget(), target)) return "conflict";
    try {
      await live.enqueue(target, { clientId, text }, () => {
        this.#authorize();
        const queue = { client: target.clientId, attemptId: target.attemptId };
        const { state, position: current } = this.#checkText(runId);
        const model = this.#models.inspect(this.#assignment(runId));
        if (state !== "running" || current !== position || model?.status !== "running" || model.id !== queue.attemptId ||
            this.#active?.runId !== runId || this.#active.controller.signal.aborted ||
            this.#budget.inspect(this.#owner, model.id)?.status !== "dispatched") throw new Error("Text assignment ended");
        this.#saveRoute(clientId, this.#route(request, busy.choice, undefined, target));
        const saved = this.#journal.steer(this.#owner, runId, position, request, queue);
        if (saved.status !== "accepted") throw new Error("Text admission failed");
      });
    } catch {
      return "conflict";
    }
    busy.refresh();
    return "accepted";
  }

  #steeringCall(runId: string, position: number, choice: Choice) {
    const { runtime, computer } = this.#options;
    if (!runtime.syntheticPi || runtime.responses || !this.#supports(choice) ||
        !choice.disclose.includes("text") || !choice.disclose.includes("tool") || !choice.disclose.includes("project")) return;
    const { intent } = this.#run(runId);
    const { submit, answer } = this.#history.devices(runId);
    if (intent.files || intent.input === "voice" || submit !== this.#device || answer !== this.#device) return;
    const model = this.#models.inspect(this.#assignment(runId));
    if (model?.status !== "ready" || !isDeepStrictEqual(model.choice, choice)) return;
    this.#destination(intent, choice);
    const before = this.events(0).filter(event => event.runId === runId && event.id <= position);
    const [accepted, claimed, asked, resumed, wait] = before;
    const id = operationId(runId);
    if (before.length !== 5 || accepted?.kind !== "accepted" || claimed?.kind !== "claimed" ||
        asked?.kind !== "waiting" || asked.decisionId !== id || resumed?.kind !== "resumed" || resumed.decisionId !== id ||
        wait?.kind !== "progress" || wait.id !== position || wait.key !== "runner" ||
        wait.text !== "Waiting for computer " + computer.id) return;
    const card = QuestionSchema.parse(JSON.parse(asked.text));
    if (this.decision(runId, card) !== "confirm") return;
    return this.#history.call(runId);
  }

  events(after: number) {
    this.#authorize();
    return this.#journal.readAfter(this.#owner, bot, after, Number.MAX_SAFE_INTEGER);
  }

  pairedEvents(after: number) {
    const direct = this.direct;
    if (!direct) throw new Error("Direct chat unavailable");
    const events = this.events(after);
    const selected = this.#journal.readAfter(this.#owner, direct.botId, after, Number.MAX_SAFE_INTEGER);
    const ordered = events.concat(selected).sort((a, b) => a.id - b.id);
    const counts = this.#commands.prepare(`
      SELECT (SELECT count(*) FROM journal_events) AS facts, (SELECT count(*) FROM journal_commands) AS requests
    `).get()!;
    if (counts.facts !== after + ordered.length || ordered.some((event, index) => event.id !== after + index + 1) ||
        (after === 0 && ordered.filter(event => event.kind === "accepted").length !== counts.requests)) {
      throw new Error("Incomplete paired history");
    }
    return ordered;
  }

  #saveRoute(clientId: string, route: string) {
    this.#commands.exec(`CREATE TABLE IF NOT EXISTS gateway_routes (
      clientId TEXT PRIMARY KEY, version INTEGER NOT NULL, route TEXT NOT NULL
    ) STRICT`);
    const saved = this.#commands.prepare(`
      INSERT INTO gateway_routes (clientId, version, route) VALUES (?, 1, ?)
      ON CONFLICT(clientId) DO UPDATE SET route = excluded.route WHERE version = 1 AND
        (route = excluded.route OR (json_type(route, '$.image') IS NULL AND json_type(excluded.route, '$.image') IS NULL))
    `).run(clientId, route);
    if (saved.changes !== 1) throw new Error("Destination not recorded");
  }

  #route({ clientId, text, input: origin }: RoutedMessage, choice: Choice, evidence?: Evidence | ImageEvidence, target?: SteeringTarget, identity?: string) {
    const image = evidence && "raster" in evidence ? evidence : undefined;
    const upload = evidence && "file" in evidence ? evidence : undefined;
    const search = this.#searchFor(clientId)?.approved;
    const page = this.#pageFor(clientId)?.approved;
    const find = this.#findFor(clientId)?.approved;
    const input = upload || search || page || find || image ? JSON.stringify({ clientId, text, upload, search, page, find, identity, image }) : text;
    const hash = createHash("sha256");
    if (origin === "voice") hash.update(JSON.stringify([origin, clientId, choice, this.#device, this.#options.computer.id]) + "\0");
    const digest = hash.update(input).digest("hex");
    return JSON.stringify({
      principal: this.#owner, bot, device: this.#device, computer: this.#options.computer.id, choice, digest, upload, target, identity, image,
      pairedAsk: this.#pairedAsk?.host.clientId === clientId || undefined,
      busyText: this.#busy && true,
    });
  }

  #findIdentity(clientId: string) {
    if (!this.#commands.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'gateway_routes'").get()) return;
    const row = this.#commands.prepare("SELECT route FROM gateway_routes WHERE clientId = ?").get(clientId);
    if (!row) return;
    const { identity } = JSON.parse(String(row.route));
    if (identity !== undefined && (typeof identity !== "string" || !/^[a-f0-9]{64}$/.test(identity))) {
      throw new Error("Invalid selection");
    }
    return identity as string | undefined;
  }

  #savedRoute(clientId: string) {
    if (!this.#commands.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'gateway_routes'").get()) return;
    const row = this.#commands.prepare("SELECT version, route FROM gateway_routes WHERE clientId = ?").get(clientId);
    if (row?.version === 1 && typeof row.route === "string") return row.route;
  }

  #matchesDictation(intent: RoutedMessage, choice: Choice) {
    return this.#allowsDictation(intent, choice) && this.#savedRoute(intent.clientId) === this.#route(intent, choice);
  }

  #currentDictation(runId: string, intent: RoutedMessage, choice: Choice) {
    return this.#matchesDictation(intent, choice) && this.#history.devices(runId).submit === this.#device &&
      isDeepStrictEqual(this.#models.inspect(this.#assignment(runId))?.choice, choice) &&
      isDeepStrictEqual(this.#run(runId).intent, intent) && this.#authorized();
  }

  #destination(intent: RoutedMessage, choice?: Choice, target?: SteeringTarget) {
    if (intent.input === "voice") {
      if (!choice || target || !this.#matchesDictation(intent, choice)) throw new Error("Destination changed");
      return;
    }
    const saved = this.#savedRoute(intent.clientId);
    if (!saved) throw new Error("Destination unavailable");
    const route = JSON.parse(saved);
    if (imageIntent(intent) || route.image !== undefined) {
      const evidence = ImageEvidence.safeParse(route.image).data;
      const host = this.#imageFor(intent.clientId);
      if (!evidence || target || !isDeepStrictEqual(intent.files, [evidence.source.file]) ||
          saved !== this.#route(intent, imageChoice, evidence) ||
          (choice && (!host || !isDeepStrictEqual(imageEvidence(host, intent, choice), evidence)))) {
        throw new Error("Image destination changed");
      }
      return;
    }
    const upload = intent.files ? Evidence.safeParse(route.upload).data : undefined;
    if (intent.files && (!upload || !isDeepStrictEqual(intent.files, [upload.file]))) throw new Error("Attachment unavailable");
    const find = this.#findFor(intent.clientId);
    if (find && choice !== undefined && !isDeepStrictEqual(route.choice, choice)) throw new Error("Destination changed");
    const identity = this.#busy ? undefined : route.identity;
    if (saved !== this.#route(intent, find ? route.choice : choice ?? route.choice, upload, target, identity)) {
      throw new Error("Destination changed");
    }
    return upload;
  }

  unboundTextMatches(runId: string, choice: Choice) {
    this.#authorize();
    const { state, intent } = this.#run(runId);
    if (state !== "accepted" || intent.files || !this.#plain(intent) ||
        !intent.text.isWellFormed() || intent.text.includes("\0") || !this.#supports(choice)) return false;
    if (intent.input === "voice") {
      if (!this.#matchesDictation(intent, choice)) return false;
    } else if (intent.input !== "text" || this.#savedRoute(intent.clientId) !== this.#route(intent, choice)) return false;
    const audits = this.#core.prepare("SELECT action, device FROM turn_devices WHERE run = ?").all(runId);
    if (audits.some(row => row.action !== "submit" || row.device !== this.#device)) return false;
    if (this.#core.prepare("SELECT 1 FROM model_turns WHERE turn = ?").get(runId)) return false;
    const rows = this.#core.prepare(`
      SELECT id, card, decision, json_extract(card, '$.assignment.turn') AS turn FROM model_proposals
      WHERE json_extract(card, '$.assignment.turn') = ? OR (scope = ? AND decision IN ('pending', 'superseded'))
      ORDER BY sequence
    `).all(runId, JSON.stringify([this.#owner, bot, bot, "primary"]));
    const assignment = this.#assignment(runId);
    let started = false;
    for (const [index, row] of rows.entries()) {
      const last = index === rows.length - 1;
      if (row.turn !== runId) {
        if (started || typeof row.turn !== "string") return false;
        const prior = this.#run(row.turn);
        if (row.decision === "pending") return last && prior.state === "stopped";
        if (prior.state !== "stopped" && prior.state !== "done" && prior.state !== "failed") return false;
        continue;
      }
      started = true;
      if (!audits.length || typeof row.id !== "string") return false;
      const saved = this.#models.proposal(assignment, row.id);
      const expected = last ? "pending" : "superseded";
      if (saved?.decision !== expected || saved.trial !== "untried" || saved.proposal.id !== row.id ||
          !isDeepStrictEqual(saved.proposal.assignment, assignment) || !isDeepStrictEqual(saved.proposal.choice, choice) ||
          JSON.stringify(saved.proposal) !== row.card) return false;
    }
    return true;
  }

  bindDestination(runId: string, choice: Choice) {
    this.#authorize();
    if (!this.#supports(choice)) throw new Error("Unsupported destination");
    const { intent, state } = this.#run(runId);
    this.#destination(intent, choice);
    const device = this.#history.devices(runId).submit;
    if (!device && state === "accepted") this.#history.audit(runId, "submit", this.#device);
    else if (device !== this.#device) throw new Error("Missing submitter");
    const pinned = this.#models.inspect(this.#assignment(runId))?.choice;
    if (pinned) {
      if (!isDeepStrictEqual(pinned, choice)) throw new Error("Destination changed");
      return;
    }
    if (state !== "accepted" || !this.approve(this.offer(runId, choice))) throw new Error("Destination unavailable");
  }

  authorizeApp(id: string) {
    return this.#authorized() && id === this.#device;
  }

  bindPairedAsk(
    host: PairedAskHost | undefined, refresh: () => void, stop: (runId: string) => Promise<boolean>, historyChoice?: Choice,
  ) {
    this.#authorize();
    if (this.#options.asked || this.#pairedAsk || (host && "confirm" in host)) throw new Error("Conflicting ask host");
    const selected = host && captureAsked(host);
    if (!historyChoice && this.#core.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('ask_profile', 'ask_cards')").get() &&
        (this.#core.prepare("SELECT 1 FROM ask_cards").get() ||
          (this.#core.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'home_asks_v1'").get() &&
            this.#core.prepare("SELECT 1 FROM home_asks_v1 WHERE shown = 1").get()))) {
      throw new Error("Incompatible ask history");
    }
    if (historyChoice) {
      if (!selected || this.#direct || !this.#options.runtime.syntheticPi || this.#options.runtime.responses) {
        throw new Error("Incompatible ask history");
      }
      this.#askHistory = new AskHistory({
        history: this.#history, commands: this.#commands, models: this.#models, budget: this.#budget,
        host: selected, parent: historyChoice, principal: this.#owner, deviceId: this.#device,
        facts: runId => {
          const { intent } = this.#run(runId);
          if (intent.text !== selected.text || intent.input !== "text" || intent.files) throw new Error("Changed ask request");
          this.#destination(intent, historyChoice);
          return this.events(0).filter(event => event.runId === runId);
        },
      });
    }
    if (selected) this.#pairedAsk = { host: selected, refresh };
    const last = this.events(0).at(-1);
    if (last && !this.#active && !["done", "stopped", "failed"].includes(last.kind)) {
      const route = this.#savedRoute(last.clientId);
      if (route && JSON.parse(route).pairedAsk && (last.kind !== "waiting" || last.decisionId.startsWith("ask."))) {
        if (this.#history.devices(last.runId).submit !== this.#device) throw new Error("Ask owner unavailable");
        const assignment = this.#assignment(last.runId);
        const interrupted = last.kind === "claimed" ? this.#askHistory?.beforeWait(assignment) : undefined;
        if (interrupted !== "cancelled") this.#interruptAsk(last.runId, interrupted);
        const stopped = this.#journal.stop(this.#owner, last.runId);
        if (stopped.status !== "applied") throw new Error("Ask recovery failed");
        if (interrupted) this.#askHistory?.terminal(assignment, stopped.event);
      }
    }
    return async (id: string, answers: Record<string, string>) => {
      this.#authorize();
      const pending = this.#pendingAsk;
      if (!host || !pending?.apply || pending.id !== id) return false;
      const { runId, apply } = pending;
      const decisionId = "ask." + id;
      if (this.#run(runId).pending?.decisionId !== decisionId || this.#active?.runId !== runId) return false;
      pending.apply = undefined;
      let approved = false;
      try {
        const status = apply({ via: "tap", answers });
        if (status !== "approved") {
          await stop(runId);
          return status === "declined";
        }
        if (this.#journal.resume(this.#owner, runId, decisionId).status !== "applied") throw new Error("Ask not resumed");
        this.#pendingAsk = undefined;
        refresh();
        approved = true;
        return true;
      } finally {
        pending.resolve(approved);
      }
    };
  }

  askRecord(runId: string, id: string) {
    this.#authorize();
    if (this.#askHistory) return this.#askHistory.question(this.#assignment(runId), id);
    return storedQuestion(this.#history, this.#assignment(runId), this.#device, id);
  }

  static askProfile(home: TurnHome) {
    home.#authorize();
    home.#askHistory?.verify();
    return home.#askHistory?.profile;
  }

  terminalAsk(runId: string) {
    this.#authorize();
    if (!this.#askHistory) return;
    const terminal = this.events(0).findLast(event => event.runId === runId);
    if (!terminal || !["done", "failed", "stopped"].includes(terminal.kind)) throw new Error("Missing terminal");
    return this.#askHistory.terminal(this.#assignment(runId), terminal);
  }

  async #waitForAsk(question: QuestionAsked, apply: AskTap) {
    const { runId, id } = question;
    if (!this.#pairedAsk || this.#pendingAsk || this.#active?.runId !== runId || !this.#authorized()) return false;
    const decision = Promise.withResolvers<boolean>();
    const saved = this.#journal.wait(this.#owner, runId, "ask." + id, "Waiting for owner confirmation");
    if (saved.status !== "applied") return false;
    this.#pendingAsk = { id, runId, apply, resolve: decision.resolve };
    this.#pairedAsk.refresh();
    return decision.promise;
  }

  #interruptAsk(runId: string, prepare?: () => void) {
    if (this.#pendingAsk?.runId === runId) {
      this.#pendingAsk.resolve(false);
      this.#pendingAsk = undefined;
    }
    const store = new AskStore(this.#core);
    const now = this.#options.policy.now().getTime();
    const interrupted = store.transaction(() => {
      prepare?.();
      return store.interrupt(runId, now);
    });
    if (!interrupted) throw new Error("Ask interruption failed");
  }

  resumeWrite(runId: string) {
    this.#authorize();
    const id = operationId(runId);
    const { pending, state } = this.#run(runId);
    if (state !== "running" && pending?.decisionId !== id) return false;
    if (this.#operations(runId).inspect(id)?.outcome !== "approved") return false;
    if (pending && this.#journal.resume(this.#owner, runId, id).status !== "applied") {
      throw new Error("Approval not recorded");
    }
    const call = this.#history.call(runId);
    const current = this.#operations(runId, new AbortController().signal);
    if (!call || this.#history.devices(runId).answer !== this.#device || current.propose(id, call).outcome !== "approved") {
      this.#block(runId, "Computer approval is no longer valid", "authorization." + runId);
      return false;
    }
    const { computer } = this.#options;
    if (computer.hub.online(computer.id)) return true;
    const waiting = this.#journal.append(this.#owner, runId, "runner", "Waiting for computer " + computer.id);
    if (!("event" in waiting)) throw new Error("Runner wait not recorded");
    return false;
  }

  request(runId: string) {
    this.#authorize();
    const { intent } = this.#run(runId);
    if (intent.files) this.#destination(intent);
    return intent;
  }

  terminalCharge(fact: JournalEvent) {
    this.#authorize();
    const [saved] = this.#journal.readAfter(this.#owner, bot, fact.id - 1, 1);
    if (!isDeepStrictEqual(saved, fact) || !["stopped", "done", "failed"].includes(fact.kind)) {
      throw new Error("Invalid terminal event");
    }
    const charge = this.#charge(fact);
    return this.#askHistory?.parentCharge(fact.runId, charge) ?? charge;
  }

  #charge(fact: JournalEvent) {
    const { runId, conversationId } = fact;
    return deliveryCharge(this.#core, fact, () => {
      const assignment = { ...this.#assignment(runId), bot: conversationId, conversation: conversationId };
      const model = this.#models.inspect(assignment)?.choice?.model ?? null;
      const spend = this.#budget.report(this.#owner, runId);
      if (spend.runMicros > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Charge out of range");
      const unresolved = spend.pending.some((charge) => charge.runId === runId);
      return { model, micros: Number(spend.runMicros), unresolved };
    });
  }

  decision(runId: string, card: Question) {
    this.#authorize();
    this.#run(runId);
    const existing = this.#core.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'operation_writes'").get();
    if (!existing) throw new Error("Missing operation history");
    const operation = new OperationStore(this.#core).get(operationId(runId));
    if (!operation) throw new Error("Missing operation");
    const { intent } = operation;
    if (intent.runId !== runId || intent.principal !== this.#owner || intent.conversationId !== bot ||
        intent.botId !== bot || !isDeepStrictEqual(card, operation.card)) {
      throw new Error("Invalid operation history");
    }
    return this.#history.devices(runId).answer ? operation.decision : null;
  }

  subscribe(listener: (runId: string, delta: string) => void) {
    this.#authorize();
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  inspect(runId: string) {
    this.#authorize();
    const { pending, state } = this.#run(runId);
    const operation = this.#operations(runId).inspect(operationId(runId));
    const card = pending?.decisionId === operationId(runId) && operation?.outcome === "waiting"
      ? QuestionSchema.parse(JSON.parse(pending.text)) : undefined;
    const model = this.#models.inspect(this.#assignment(runId));
    const spend = this.#budget.report(this.#owner, runId);
    const attempts = this.#history.attempts(runId).map((id) => this.#budget.inspect(this.#owner, id));
    return { pending, state, operation, card, model, spend, attempts, devices: this.#history.devices(runId) };
  }

  readAllowed(runId: string, filePath: string) {
    this.#authorize();
    const operations = this.#operations(runId, new AbortController().signal);
    return operations.checkRead({ name: "Read", input: { file_path: filePath } });
  }

  #supports(choice: Choice) {
    const destination = destinations.find(item => item.provider === choice.provider && item.model === choice.model);
    if (!destination) return false;
    if (this.#options.runtime.responses) return destination === responsesDestination;
    return destination !== responsesDestination;
  }

  offer(runId: string, choice: Choice) {
    this.#authorize();
    const { state, model } = this.inspect(runId);
    if (model?.choice || (state !== "accepted" && state !== "waiting")) throw new Error("Turn already pinned");
    if (!this.#supports(choice)) throw new Error("Unsupported destination");
    return this.#models.propose(this.#assignment(runId), choice, this.#options.policy.now().getTime() + 600_000);
  }

  approve(proposal: Proposal) {
    this.#authorize();
    if (!this.#supports(proposal.choice)) return false;
    const runId = proposal.assignment.turn;
    if (!isDeepStrictEqual(proposal.assignment, this.#assignment(runId))) return false;
    const { state, pending, intent } = this.#run(runId);
    if (imageIntent(intent)) {
      if (!isDeepStrictEqual(proposal.choice, imageChoice) || !imageRuntimes.has(this.#options.runtime)) return false;
      this.#destination(intent, proposal.choice);
    }
    if (intent.input === "voice" && !this.#matchesDictation(intent, proposal.choice)) return false;
    if (state !== "accepted" && pending?.text !== "missing-selection") return false;
    return this.#models.ownerDecision(proposal, "accept");
  }

  answer(runId: string, id: string, outcome: QuestionOutcome) {
    this.#authorize();
    if (id !== operationId(runId) || this.#run(runId).pending?.decisionId !== id) return false;
    const operations = this.#operations(runId);
    const call = this.#history.call(runId);
    if (!call || operations.inspect(id)?.outcome !== "waiting") return false;
    const authority = this.#operations(runId, new AbortController().signal);
    const decision = authority.answer(id, call, outcome);
    const stored = operations.inspect(id);
    if (!stored || stored.outcome === "waiting" || stored.outcome !== decision.outcome) return false;
    this.#history.audit(runId, "answer", this.#device);
    return true;
  }

  exclude(runId: string, id: string) {
    this.#authorize();
    const { pending } = this.#run(runId);
    if (pending?.decisionId !== id || !id.startsWith("exclude." + runId + ".answer.")) return false;
    return this.#journal.resume(this.#owner, runId, id).status === "applied";
  }

  retry(runId: string, id: string) {
    const { pending, model, operation } = this.inspect(runId);
    if (imageIntent(this.#run(runId).intent) || this.#history.selectedDevice(runId, "search") || this.#history.selectedDevice(runId, "page") ||
        this.#history.selectedDevice(runId, "find") || this.#history.selectedDevice(runId, "ask")) return false;
    if (operation && ["waiting", "approved", "uncertain"].includes(operation.outcome)) return false;
    if (pending?.text !== "refusal" || pending.decisionId !== id) return false;
    if (model?.status !== "blocked" || model.id !== id || model.reason !== "refusal") return false;
    return this.#journal.resume(this.#owner, runId, id).status === "applied";
  }

  async reconcile(runId: string) {
    this.#authorize();
    if (this.#active || this.#tasks.size) throw new Error("Turn busy");
    return this.#track(this.#operations(runId).reconcile(operationId(runId)));
  }

  #block(runId: string, reason: string, id = "review." + runId) {
    if (this.#run(runId).state === "running") this.#journal.wait(this.#owner, runId, id, reason);
  }

  #record(runId: string, result: OperationResult) {
    if (result.outcome === "uncertain") return this.#block(runId, "Write uncertain", "receipt." + runId);
    const saved = this.#journal.append(this.#owner, runId, "tool", JSON.stringify(result));
    if (!("event" in saved)) throw new Error("Tool record missing");
    this.#history.verified(this.#owner, saved.event, result);
  }

  #read(runId: string, choice: Choice, signal: AbortSignal) {
    const { directory, note, runtime, attachment } = this.#options;
    const { intent, steering } = this.#run(runId);
    if (intent.input === "voice" || imageIntent(intent)) return;
    const page = this.#pageFor(intent.clientId);
    const pageDevice = this.#history.selectedDevice(runId, "page");
    const find = this.#findFor(intent.clientId);
    const findDevice = this.#history.selectedDevice(runId, "find");
    const identity = this.#findIdentity(intent.clientId);
    const asked = this.#askedFor(intent.clientId);
    const askedDevice = this.#history.selectedDevice(runId, "ask");
    if (asked || askedDevice !== undefined) {
      if (!asked || askedDevice !== this.#device || !runtime.syntheticPi || runtime.responses || steering ||
          intent.botId !== bot || intent.input !== "text" || intent.files ||
          page || pageDevice || find || findDevice || identity || this.#searchFor(intent.clientId) || note?.current() ||
          !choice.disclose.includes("text") || !choice.disclose.includes("tool") || this.#operations(runId).inspect(operationId(runId))) {
        throw new Error("Ask unavailable");
      }
      const assignment = this.#assignment(runId);
      return new SelectedAsk(asked, {
        assignment, directory: join(directory, "engines"), deviceId: this.#device, signal,
        askHistory: this.#askHistory,
        wait: this.#pairedAsk && ((question, apply) => this.#waitForAsk(question, apply)),
        history: this.#history, budget: this.#budget, models: this.#models, runCapMicros: this.#options.runCapMicros,
        now: () => this.#options.policy.now().getTime(), credentialCheck: () => this.#credentialCheck(),
        used: id => !!this.#commands.prepare("SELECT 1 FROM journal_commands WHERE runId = ?").get(id),
        active: () => this.#active?.controller.signal === signal && !signal.aborted && this.#authorized() &&
          (this.#run(runId).state === "running" || (this.#pendingAsk?.runId === runId &&
            this.#run(runId).pending?.decisionId === "ask." + this.#pendingAsk.id)) &&
          isDeepStrictEqual(this.#run(runId).intent, intent) &&
          this.#history.devices(runId).submit === this.#device && this.#history.selectedDevice(runId, "ask") === this.#device &&
          isDeepStrictEqual(this.#models.inspect(assignment)?.choice, choice),
      }, intent.text);
    }
    if (page || pageDevice !== undefined || find || findDevice !== undefined || identity) {
      const assignment = this.#assignment(runId);
      const action = find ? "find" : "page";
      if (!runtime.syntheticPi || runtime.responses || steering ||
          this.#searchFor(intent.clientId) || note?.current() || this.#operations(runId).inspect(operationId(runId))) {
        throw new Error("Selection unavailable");
      }
      const context = {
        assignment, intent, choice, deviceId: this.#device, signal,
        now: () => this.#options.policy.now().getTime(),
        credential: (value: string) => value.includes(this.#device) || value.includes(runId) || this.containsCredential(value),
        active: () => {
          this.#destination(intent, choice);
          return this.#active?.controller.signal === signal && this.#authorized() && this.#run(runId).state === "running" &&
            this.#history.devices(runId).submit === this.#device && this.#history.selectedDevice(runId, action) === this.#device &&
            isDeepStrictEqual(this.#models.inspect(assignment)?.choice, choice);
        },
      };
      if (find || findDevice !== undefined || identity) {
        if (!find || !identity || findDevice !== this.#device || page || pageDevice !== undefined) throw new Error("Find unavailable");
        const operations = this.#operations(runId, signal);
        return new SelectedFind(this.#core, {
          ...context, host: find, workspace: join(directory, "workspace"), identity,
          allowed: file_path => operations.checkRead({ name: "Read", input: { file_path } }),
        });
      }
      if (!page || pageDevice !== this.#device) throw new Error("Page unavailable");
      return new SelectedPage(this.#core, { ...context, host: page });
    }
    if (!intent.files && !this.#history.readTurns().has(runId) && note?.current() === undefined) return;
    const operations = this.#operations(runId, signal);
    if (runtime.responses || operations.inspect(operationId(runId))) throw new Error("Read unavailable");
    let selected;
    if (intent.files && attachment && this.attachmentsEnabled) {
      selected = selectAttachment(attachment, intent, this.#device, choice, this.#destination(intent, choice));
      if (!selected) throw new Error("Attachment unavailable");
      if (this.#credited !== runId && !selected.lookup()) throw new Error("Upload unavailable");
      this.#credited = undefined;
    }
    if (intent.files ? !selected : !note) throw new Error("Read unavailable");
    return new SelectedNote(this.#core, {
      source: note, attachment: selected, runId, choice, workspace: join(directory, "workspace"), deviceId: this.#device,
      credential: value => this.containsCredential(value),
      allowed: file => this.#active?.controller.signal === signal && this.#history.devices(runId).submit === this.#device &&
        operations.checkRead({ name: "Read", input: { file_path: file } }) &&
        this.#authorized() && !signal.aborted && this.#run(runId).state === "running",
    });
  }

  #host(runId: string, choice: Choice, signal: AbortSignal, read?: SelectedNote | SelectedPage | SelectedFind | SelectedAsk): TurnHost {
    const note = read instanceof SelectedNote ? read : undefined;
    const selected = read instanceof SelectedNote ? undefined : read;
    const { directory, runCapMicros } = this.#options;
    const assignment = this.#assignment(runId);
    const operations = this.#operations(runId, signal);
    const facts = this.#operations(runId);
    const id = operationId(runId);
    const progress = this.#journal.readAfter(this.#owner, bot, 0, Number.MAX_SAFE_INTEGER);
    const retries = progress.filter((event) =>
      event.runId === runId && event.kind === "resumed" && event.decisionId !== id &&
      !event.decisionId.startsWith("ask.") && event.decisionId !== "receipt." + runId);
    const requestId = runId + "." + retries.length;
    let steering: Steering | undefined;
    const { intent, steering: extra } = this.#run(runId);
    let busy: TextSession | undefined;
    if (this.#busy && !signal.aborted) {
      const profile = this.#busy;
      const run = this.#checkText(runId);
      if (read || extra || retries.length || progress.at(-1)?.kind !== "claimed" || this.#history.attempts(runId).length) {
        throw new Error("Unexpected text history");
      }
      const createSession = textRuntimes.get(this.#options.runtime);
      if (!createSession) throw new Error("Text runtime unavailable");
      busy = createSession({
        runId, requestId, clientId: intent.clientId, text: intent.text, position: run.position,
        provider: choice.provider, model: choice.model,
        publish: (text, answer) => {
          this.#authorize();
          this.#textReceipt(runId, text, answer);
          if (signal.aborted || this.#journal.reply(this.#owner, runId, text, answer).status !== "applied") {
            throw new Error("Initial answer not committed");
          }
          profile.refresh();
        },
      });
      profile.live = busy;
    }
    if (extra && !signal.aborted) {
      const call = this.#steeringCall(runId, extra.after, choice);
      if (read || retries.length || !call || !this.#plain(extra)) throw new Error("Steering evidence unavailable");
      this.#destination(extra, choice, { runId, position: extra.after });
      steering = { requestId: "steer." + runId + "." + extra.id, text: extra.text, input: call.input };
    }
    const current = () => this.#active?.controller.signal === signal && !signal.aborted &&
      this.#authorized() && this.#run(runId).state === "running" && (!read || read.authorized());
    const source = this.#searchFor(intent.clientId);
    const searchDevice = this.#history.selectedDevice(runId, "search");
    let image: SelectedImage | undefined;
    const imageDevice = this.#history.selectedDevice(runId, "image");
    if (!signal.aborted && (imageIntent(intent) || imageDevice !== undefined)) {
      const host = this.#imageFor(intent.clientId);
      if (!host || imageDevice !== this.#device || !imageRuntimes.has(this.#options.runtime) || !this.#options.runtime.responses ||
          !this.attachmentsEnabled || source || searchDevice || read || steering || retries.length || facts.inspect(id) ||
          this.#pageFor(intent.clientId) || this.#findFor(intent.clientId) || this.#history.attempts(runId).length) {
        throw new Error("Image unavailable");
      }
      image = selectImage(host, assignment, intent, this.#device, choice, () => this.#options.policy.now().getTime(), () => {
        if (!current() || this.containsCredential(JSON.stringify(host.approved))) return false;
        this.#destination(intent, choice);
        return this.#history.devices(runId).submit === this.#device && this.#history.selectedDevice(runId, "image") === this.#device &&
          isDeepStrictEqual(this.#models.inspect(assignment)?.choice, choice) && isDeepStrictEqual(this.#run(runId).intent, intent);
      });
    }
    let search: SelectedSearch | undefined;
    if (!signal.aborted && (source || searchDevice !== undefined)) {
      if (!source || searchDevice !== this.#device || !this.#options.runtime.responses || read || steering ||
          this.#options.note || this.#options.attachment || retries.length || facts.inspect(id)) {
        throw new Error("Search unavailable");
      }
      search = selectSearch(source, assignment, intent, this.#device, choice, () => {
        if (!current() || this.containsCredential(JSON.stringify(source.approved))) return false;
        this.#destination(intent, choice);
        return this.#history.devices(runId).submit === this.#device && this.#history.selectedDevice(runId, "search") === this.#device &&
          isDeepStrictEqual(this.#models.inspect(assignment)?.choice, choice);
      });
    }
    const dictated = intent.input === "voice";
    const active = () => current() && (!search || search.authorized()) && (!image || image.authorized()) &&
      (!dictated || this.#currentDictation(runId, intent, choice)) &&
      (!busy || this.#currentText(runId, intent));
    const block = (reason: string, decision?: string) => this.#block(runId, reason, decision);
    const turn = {
      history: this.#history, models: this.#models, budget: this.#budget, note, search, selected, image,
      assignment, choice, requestId, runCapMicros, active, block, steering, busy, dictated, events: () => this.events(0),
      credentialCheck: () => this.#credentialCheck(),
      operation: (run: string) => this.#operations(run).inspect(operationId(run)),
    };
    const execute: TurnHost["page"] = async (input, actor, ref) => {
      if (!selected || actor !== "main" || !active()) return false;
      if (selected.kind === "ask") {
        return ref === "ask." + requestId && this.#track(selected.execute(input, ref));
      }
      return ref === "read." + requestId && selected.execute(input, ref);
    };
    return {
      requestId, directory: join(directory, "engines"), destination: { provider: choice.provider, model: choice.model },
      closing: this.#active?.closing.promise,
      signal, steering, busy, search, image, wake: facts.inspect(id)?.outcome !== "waiting" && !!this.#history.devices(runId).answer,
      reading: !!note || (signal.aborted && this.#history.readTurns().has(runId)),
      selector: note?.selector,
      read: (input, actor, ref) => actor === "main" && !!note && ref === "read." + requestId &&
        active() && note.execute(input, ref),
      page: selected?.kind === "page" ? execute : undefined,
      ask: selected?.kind === "ask" ? execute : undefined,
      find: selected?.kind === "glob" || selected?.kind === "grep" ? { kind: selected.kind, execute } : undefined,
      selectedCurrent: busy ? active : selected && (() => {
        if (!active()) return false;
        if (selected.kind === "ask") {
          if (this.#history.attempts(runId).length === 2) return !!selected.result();
          return true;
        }
        return selected.kind === "page" || selected.current();
      }),
      dispatch: (target, call) => dispatch(turn, target, call),
      stream: (piece) => {
        if (read || search || image || !active()) return;
        for (const listener of this.#listeners) {
          try { listener(runId, piece); } catch { this.#listeners.delete(listener); }
        }
      },
      write: async (input, actor) => {
        const refused = { operationId: id, outcome: "refused", bytes: 0 } as const;
        if (busy || dictated || read || search || image || actor !== "main" || !active()) return refused;
        const call = this.#history.call(runId);
        if (!call || !isDeepStrictEqual(call.input, input)) return refused;
        const retained = facts.inspect(id);
        if (!retained || retained.outcome === "waiting") {
          const result = operations.propose(id, call);
          if (result.card) {
            this.#journal.wait(this.#owner, runId, id, JSON.stringify(result.card));
            return { operationId: id, outcome: "waiting", bytes: 0 };
          }
          if (!retained || result.outcome === "refused") {
            if (retained) facts.stop(id);
            block("Write refused");
            return refused;
          }
        }
        const result = await operations.execute(id, call);
        if (active()) {
          if (facts.inspect(id)?.outcome !== result.outcome) {
            block("Authorization unavailable");
            return refused;
          }
          this.#record(runId, result);
        }
        return result;
      },
    };
  }

  async #advance(runId: string, signal: AbortSignal): Promise<State> {
    const assignment = this.#assignment(runId);
    const id = operationId(runId);
    const { state, pending, intent, steering } = this.#run(runId);
    if (state === "done" || state === "failed" || state === "stopped") return state;
    if (this.#busy && state !== "accepted") {
      if (state === "running") this.#block(runId, "Interrupted text assignment");
      return "waiting";
    }
    const image = imageIntent(intent);
    if (image && !this.#models.inspect(assignment)?.choice) throw new Error("Image destination not pinned");
    if (intent.input === "voice") {
      const pinned = this.#models.inspect(assignment)?.choice;
      if (!pinned || steering || !this.#currentDictation(runId, intent, pinned)) throw new Error("Dictation unavailable");
    }
    if (state === "accepted") this.#journal.claim(this.#owner, runId);
    const events = this.events(0);
    const claimed = events.find((event) => event.runId === runId && event.kind === "claimed");
    if (!claimed) throw new Error("Turn not claimed");
    const find = this.#history.selectedDevice(runId, "find") || this.#findIdentity(intent.clientId);
    if (!image && !find && !this.#history.selectedDevice(runId, "page") && !this.#history.selectedDevice(runId, "ask")) {
      this.#history.request(this.#owner, claimed, intent.text);
    }
    const model = this.#models.pin(assignment);
    if (model.choice && !this.#supports(model.choice)) {
      this.#block(runId, "Unsupported destination");
      return "waiting";
    }
    const operation = this.#operations(runId).inspect(id);
    if (pending) {
      const selected = pending.text === "missing-selection" && model.choice;
      const decided = pending.decisionId === id && operation && operation.outcome !== "waiting";
      const reconciled = pending.decisionId === "receipt." + runId && (operation?.outcome === "written" || operation?.outcome === "failed");
      if (!selected && !decided && !reconciled) return "waiting";
      this.#journal.resume(this.#owner, runId, pending.decisionId);
    }
    if (operation?.outcome === "approved" && !this.#history.devices(runId).answer) {
      this.#block(runId, "Approval evidence missing");
      return "waiting";
    }
    if (steering && operation?.outcome === "approved" && !this.resumeWrite(runId)) return this.#run(runId).state;
    const spend = this.#budget.report(this.#owner, runId);
    const attempts = this.#history.attempts(runId);
    const missing = attempts.some((attemptId, index) => {
      const charge = this.#budget.inspect(this.#owner, attemptId);
      return !charge || charge.runId !== runId || charge.model !== model.choice?.model || charge.status !== "settled" ||
        (!!find && charge.purpose !== (index === 0 ? "initial" : "result"));
    });
    const uncertain = spend.pending.some(charge => charge.runId === runId || charge.status === "unresolved");
    if (uncertain || spend.needsRecovery || missing) {
      this.#block(runId, "Unknown charge");
      return "waiting";
    }
    if (model.status !== "ready") {
      const approved = this.events(0).some((event) =>
        event.runId === runId && event.kind === "resumed" && event.decisionId === model.id);
      if (!approved || !this.#models.resume(assignment, model.id)) {
        this.#block(runId, model.status === "blocked" ? model.reason : "Interrupted model", model.id);
        return "waiting";
      }
    }
    if (!model.choice) throw new Error("Missing selection");
    if (operation && !["waiting", "approved"].includes(operation.outcome)) {
      this.#record(runId, operation);
      if (operation.outcome === "uncertain") return "waiting";
    }
    const read = this.#read(runId, model.choice, signal);
    const host = this.#host(runId, model.choice, signal, read);
    if (read instanceof SelectedFind) read.restore(host.requestId, attempts);
    const result = await this.#options.runtime.drive(host);
    const current = this.#run(runId).state;
    if (current !== "running") return current;
    const receipt = this.#history.result(host.requestId);
    if (!signal.aborted && this.#authorized() && result.kind === "answer" && result.text === receipt?.text &&
        (!read || read.reviewed(result.text)) && (!host.search || host.search.authorized()) &&
        (!image || host.image?.authorized()) &&
        (intent.input !== "voice" || this.#currentDictation(runId, intent, model.choice))) {
      if (host.busy) {
        if (!result.answer) throw new Error("Missing text receipt");
        this.#textReceipt(runId, result.text, result.answer);
      }
      const answer = host.busy?.follow ? result.answer : undefined;
      if (this.#journal.settle(this.#owner, runId, "done", result.text, answer).status !== "applied") {
        throw new Error("Turn not settled");
      }
    } else {
      this.#block(runId, "Interrupted turn");
    }
    return this.#run(runId).state;
  }

  drive(runId: string): Promise<State> {
    this.#authorize();
    if (this.#active?.runId === runId) return this.#active.work;
    if (this.#active || this.#tasks.size) throw new Error("Turn busy");
    const { state } = this.#run(runId);
    if (state === "accepted" || state === "running" || state === "waiting") {
      const pinned = this.#models.inspect(this.#assignment(runId))?.choice;
      if (pinned && !this.#supports(pinned)) throw new Error("Unsupported destination");
    }
    const controller = new AbortController();
    const work = Promise.resolve().then(() => this.#advance(runId, controller.signal)).catch(() => {
      this.#block(runId, "Interrupted turn");
      return this.#run(runId).state;
    }).then(async (state) => {
      if (this.#run(runId).state !== "stopped") return state;
      await this.#abort(runId);
      return "stopped" as const;
    }).finally(() => {
      if (this.#busy) this.#busy.live = undefined;
      this.#active = undefined;
    });
    this.#active = { runId, controller, closing: Promise.withResolvers<void>(), work };
    return work;
  }

  async stop(runId: string) {
    this.#authorize();
    if (!this.#journal.get(this.#owner, bot, runId)) return false;
    if (this.#journal.stop(this.#owner, runId).status !== "applied") return false;
    if (this.#pairedAsk && this.#core.isTransaction) await Promise.resolve();
    if (this.#pairedAsk && this.#history.selectedDevice(runId, "ask")) this.#interruptAsk(runId);
    this.#operations(runId).stop(operationId(runId));
    if (this.#active?.runId === runId) {
      const asking = this.#history.selectedDevice(runId, "ask") !== undefined;
      if (asking || this.#busy) this.#active.closing.resolve();
      this.#active.controller.abort();
      await this.#active.work;
      if (asking) await Promise.allSettled(this.#tasks);
    } else {
      await this.#track(this.#abort(runId));
    }
    return true;
  }

  async #abort(runId: string) {
    this.#operations(runId).stop(operationId(runId));
    const model = this.#models.inspect(this.#assignment(runId));
    if (model?.choice) await this.#options.runtime.abort(this.#host(runId, model.choice, AbortSignal.abort()));
  }

  close(): Promise<void> {
    this.#closing ??= Promise.resolve().then(() => this.#shutdown());
    return this.#closing;
  }

  async #shutdown() {
    if (this.#pendingAsk) {
      const { runId } = this.#pendingAsk;
      this.#journal.stop(this.#owner, runId);
      this.#interruptAsk(runId);
    }
    this.#active?.closing.resolve();
    this.#active?.controller.abort();
    try {
      await Promise.allSettled([...this.#tasks, this.#active?.work, this.#initiative?.close(), this.#direct?.close()]);
    } finally {
      this.#release();
    }
  }
}
