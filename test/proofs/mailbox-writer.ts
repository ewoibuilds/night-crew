import { FileAgentMailboxStore } from "@future-agi/omega-core";
import { disableTelemetry } from "../../src/config/telemetry.js";

export const SESSION_ID = "probe-session";

export async function openSession(store: FileAgentMailboxStore): Promise<void> {
  await store.saveSession({
    id: SESSION_ID,
    objective: "Prove the mailbox survives a kill",
    participants: [
      { endpoint: { kind: "agent", id: "supervisor" }, role: "main" },
      { endpoint: { kind: "agent", id: "fixer" }, role: "worker" },
    ],
  });
}

export function send(store: FileAgentMailboxStore, id: string, content: string): Promise<unknown> {
  return store.appendDelivery({
    id,
    sessionId: SESSION_ID,
    message: {
      from: { kind: "agent", id: "supervisor" },
      to: { kind: "agent", id: "fixer" },
      intent: "delegation",
      content,
    },
  });
}

const [, , file] = process.argv;
if (file !== undefined && process.argv[1]?.endsWith("mailbox-writer.js") === true) {
  disableTelemetry();
  const store = new FileAgentMailboxStore(file);
  // Large messages keep the store inside its locked write for most of the time.
  const content = "x".repeat(200_000);
  for (let index = 0; ; index += 1) await send(store, `${process.pid}-${index}`, content);
}
