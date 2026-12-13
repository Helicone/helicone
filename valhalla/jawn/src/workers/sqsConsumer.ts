import { parentPort } from "worker_threads";
import {
  consumeHeliconeScores,
  consumeHeliconeScoresDlq,
  consumeRequestResponseLogs,
  consumeRequestResponseLogsDlq,
  consumeRequestResponseLogsLowPriority,
  requestStop,
} from "../lib/clients/sqsConsumers/sqsConsumers";

/** The main thread's stop (workers/consumerInterface.ts stopSQSConsumers). */
export type SqsWorkerStop = { type: "stop"; deadline: number };

function run(loop: () => Promise<void>): void {
  loop()
    .catch((error) => console.error("Sqs consumer thread failed:", error))
    .finally(() => parentPort?.postMessage({ type: "stopped" }));
}

let started = false;
parentPort?.on("message", (message: string | SqsWorkerStop) => {
  if (typeof message === "object" && message?.type === "stop") {
    // No new receive; the batch in hand finishes (sqsConsumers.ts).
    requestStop(message.deadline);
    if (!started) {
      parentPort?.postMessage({ type: "stopped" });
    }
    return;
  }
  if (started) {
    return;
  }
  started = true;
  if (message === "start") {
    console.log("Sqs consumer thread started!");
    run(consumeRequestResponseLogs);
  } else if (message === "start-low") {
    console.log("Sqs consumer thread started!");
    run(consumeRequestResponseLogsLowPriority);
  } else if (message === "start-dlq") {
    console.log("Sqs DLQ consumer thread started!");
    run(consumeRequestResponseLogsDlq);
  } else if (message === "start-scores") {
    if (!process.env.DISABLE_NON_REQUEST_CONSUMERS) {
      console.log("Sqs scores consumer thread started!");
      run(consumeHeliconeScores);
    } else {
      console.log("Scores consumer disabled via DISABLE_NON_REQUEST_CONSUMERS");
      started = false;
    }
  } else if (message === "start-scores-dlq") {
    if (!process.env.DISABLE_NON_REQUEST_CONSUMERS) {
      console.log("Sqs scores DLQ consumer thread started!");
      run(consumeHeliconeScoresDlq);
    } else {
      console.log("Scores DLQ consumer disabled via DISABLE_NON_REQUEST_CONSUMERS");
      started = false;
    }
  } else if (message === "start-backfill") {
    throw new Error("Not implemented");
  }
});
