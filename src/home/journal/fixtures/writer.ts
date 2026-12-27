import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

import { Journal } from "../index.ts";

const port = parentPort;
if (port) {
  const { file, action, runId } = workerData;
  const db = new DatabaseSync(file, { timeout: 5_000 });
  const journal = new Journal(db);

  function write() {
    switch (action) {
      case "admit":
        return journal.admit("owner", { type: "message.send", clientId: "c-1", text: "hello" });
      case "admit-follow":
        return journal.admit("owner", { type: "message.send", clientId: "follow", text: "more", botId: "bot" });
      case "follow":
      case "other":
        return journal.steer("owner", runId, 2, { type: "message.send", clientId: action, text: "more" });
      case "claim":
        return journal.claim("owner", runId);
      case "stop":
        return journal.stop("owner", runId);
      case "settle":
        return journal.settle("owner", runId, "done", "answer");
      default:
        throw new Error("Unexpected writer action");
    }
  }

  port.once("message", () => {
    const result = write();
    db.close();
    port.postMessage(result);
  });
  port.postMessage("ready");
} else {
  const db = new DatabaseSync(process.argv[2]!);
  const journal = new Journal(db);
  db.function("interrupt", () => process.exit(42));
  db.exec(`CREATE TEMP TRIGGER interrupt BEFORE INSERT ON journal_events
           BEGIN SELECT interrupt(); END`);
  journal.admit("owner", { type: "message.send", clientId: "lost", text: "interrupted" });
}
