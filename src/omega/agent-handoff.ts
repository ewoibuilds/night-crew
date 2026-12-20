import { AGENT_HANDOFF, type HandoffReason } from "../domain/agent-handoffs.js";
import type { Journal } from "../runlog/journal.js";
import type { Delivery } from "../store/deliveries.js";

/**
 * Saves the `agent.handoff` line of a delivery that passes the job to another role. Call it inside the transaction
 * that creates the delivery, so the line is kept with it and a resume, which finds the delivery made, writes none.
 */
export function saveHandoff(
  journal: Pick<Journal, "save">,
  delivery: Delivery,
  reason: HandoffReason,
  job?: { readonly key: string; readonly attemptId: string | null },
  extra: Readonly<Record<string, number>> = {},
): void {
  if (delivery.sender === delivery.receiver) return;
  journal.save({
    ...(job === undefined ? {} : { jobId: job.key }),
    agent: delivery.sender,
    event: AGENT_HANDOFF,
    result: reason,
    data: {
      ...extra,
      from: delivery.sender,
      to: delivery.receiver,
      reason,
      step: delivery.step,
      delivery: delivery.id,
      attempt_id: job?.attemptId ?? null,
    },
  });
}
