import {
  createOmegaInteractiveWorkerSessionFromMailboxSnapshot,
  FileOmegaWorkerRecoverySessionStore,
  recoverOmegaWorkerSessionsFromArtifacts,
  type OmegaInteractiveWorkerSession,
} from "@future-agi/omega-core";
import type { DeliveryStore } from "../store/deliveries.js";
import type { Clock } from "../util/clock.js";
import type { CrewMailbox } from "./mailbox.js";

/**
 * Delivers the messages of interrupted steps again, once. The instance lock already proves that the old
 * process is gone, so nothing has to look idle for a while first.
 */
export async function recoverMailbox(
  mailbox: CrewMailbox,
  deliveries: DeliveryStore,
  recoveryFile: string,
  clock: Pick<Clock, "now">,
): Promise<number> {
  const sessions: OmegaInteractiveWorkerSession[] = [];
  let latest = clock.now().getTime();
  for (const open of deliveries.openOnes()) {
    await mailbox.send(open);
    const snapshot = await mailbox.snapshot(open.thread);
    latest = Math.max(latest, Date.parse(open.createdAt) + 1);
    sessions.push(
      createOmegaInteractiveWorkerSessionFromMailboxSnapshot(snapshot, {
        status: "active",
        // Omega compares the idle time with "more than", so a capture time of now would count as still alive.
        capturedAt: snapshot.session.createdAt,
      }),
    );
  }
  const recovered = await mailbox.locked(() =>
    recoverOmegaWorkerSessionsFromArtifacts({
      artifacts: { list: async () => sessions.map((artifact) => ({ artifact })) },
      mailbox: mailbox.omega,
      sessions: new FileOmegaWorkerRecoverySessionStore(recoveryFile),
      planOptions: { staleAfterMs: 0, at: new Date(latest).toISOString() },
    }),
  );
  return recovered?.execution.counts.redelivered ?? 0;
}
