import { readCalls } from "./calls.ts";
import { readGrants, readOperation } from "./effects.ts";
import { readCommand, readDevices, readProject } from "./history.ts";
import { checkCore, frozenSelection, readDatabase } from "./selection.ts";

export function inspectHome(directory: string, manifest: unknown) {
  try {
    const selection = frozenSelection(directory, manifest);
    const command = readDatabase(directory, "commands.sqlite", readCommand);
    const result = readDatabase(directory, "core.sqlite", db => {
      checkCore(db);
      const devices = readDevices(db, command.assignment.turn);
      const project = readProject(db, command);
      const operation = readOperation(db, command, devices, project.lastVerified);
      const access = readGrants(selection.grants, command, operation);
      const costs = readCalls(db, command, operation);
      return { ...command, ...project, ...costs, devices, operation, ...access };
    });
    selection.verify();
    return result;
  } catch {
    throw new Error("Invalid frozen assignment");
  }
}
