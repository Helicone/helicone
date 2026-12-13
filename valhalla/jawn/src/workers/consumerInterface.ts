import { Worker } from "worker_threads";

export function startConsumers({
  normalCount,
  dlqCount,
  scoresCount,
  scoresDlqCount,
  backFillCount,
}: {
  normalCount: number;
  dlqCount: number;
  scoresCount: number;
  scoresDlqCount: number;
  backFillCount: number;
}) {
  for (let i = 0; i < normalCount; i++) {
    const worker = new Worker(`${__dirname}/kafkaConsumer.js`);
    worker.postMessage("start");
  }

  for (let i = 0; i < dlqCount; i++) {
    const workerDlq = new Worker(`${__dirname}/kafkaConsumer.js`);
    workerDlq.postMessage("start-dlq");
  }

  for (let i = 0; i < scoresCount; i++) {
    const workerScores = new Worker(`${__dirname}/kafkaConsumer.js`);
    workerScores.postMessage("start-scores");
  }

  for (let i = 0; i < scoresDlqCount; i++) {
    const workerScoresDlq = new Worker(`${__dirname}/kafkaConsumer.js`);
    workerScoresDlq.postMessage("start-scores-dlq");
  }

  for (let i = 0; i < backFillCount; i++) {
    const workerBackFill = new Worker(`${__dirname}/kafkaConsumer.js`);
    workerBackFill.postMessage("start-backfill");
  }
}

export interface SqsConsumersHandle {
  /**
   * Stop every SQS consumer thread: no new receive, the batches in hand finish,
   * one whose side effects could not finish by `deadline` (epoch ms) is handed
   * back. Resolves when every thread reported its loop ended, or at the deadline
   * (a batch still in hand then is not deleted, and comes back).
   */
  stop: (deadline: number) => Promise<void>;
}

function stopped(worker: Worker): Promise<void> {
  return new Promise((resolve) => {
    worker.on("message", (message: { type?: string }) => {
      if (message?.type === "stopped") resolve();
    });
    worker.once("exit", () => resolve());
    worker.once("error", () => resolve());
  });
}

export function startSQSConsumers({
  normalCount,
  dlqCount,
  scoresCount,
  scoresDlqCount,
  backFillCount,
  lowCount,
}: {
  normalCount: number;
  dlqCount: number;
  scoresCount: number;
  scoresDlqCount: number;
  backFillCount: number;
  lowCount: number;
}): SqsConsumersHandle {
  const workers: Worker[] = [];
  const track = (worker: Worker) => {
    workers.push(worker);
    return worker;
  };
  for (let i = 0; i < normalCount; i++) {
    const worker = track(new Worker(`${__dirname}/sqsConsumer.js`));
    worker.postMessage("start");
  }
  for (let i = 0; i < lowCount; i++) {
    const worker = track(new Worker(`${__dirname}/sqsConsumer.js`));
    worker.postMessage("start-low");
  }

  for (let i = 0; i < dlqCount; i++) {
    const workerDlq = track(new Worker(`${__dirname}/sqsConsumer.js`));
    workerDlq.postMessage("start-dlq");
  }

  for (let i = 0; i < scoresCount; i++) {
    const workerScores = track(new Worker(`${__dirname}/sqsConsumer.js`));
    workerScores.postMessage("start-scores");
  }

  for (let i = 0; i < scoresDlqCount; i++) {
    const workerScoresDlq = track(new Worker(`${__dirname}/sqsConsumer.js`));
    workerScoresDlq.postMessage("start-scores-dlq");
  }

  for (let i = 0; i < backFillCount; i++) {
    const workerBackFill = track(new Worker(`${__dirname}/sqsConsumer.js`));
    workerBackFill.postMessage("start-backfill");
  }
  const done = workers.map(stopped);
  return {
    stop: async (deadline: number) => {
      for (const worker of workers) {
        worker.postMessage({ type: "stop", deadline });
      }
      await Promise.race([
        Promise.all(done),
        new Promise((resolve) =>
          setTimeout(resolve, Math.max(0, deadline - Date.now())).unref()
        ),
      ]);
    },
  };
}
