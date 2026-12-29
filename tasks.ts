import type { Context } from "aws-lambda";
import { UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { marshall } from "@aws-sdk/util-dynamodb";
import { TaskData, makeString } from "@silvana-one/prover";
import { Tasks } from "./src/table/tasks.js";
import {
  getSystemDataByKey,
  KeyValue,
  saveSystemDataByKey,
} from "./src/table/kv.js";
import { Jobs } from "./src/table/jobs.js";
import { createExecuteJob } from "./src/api/execute.js";
import { processIncomingPayments } from "./src/mina/payments.js";
import { charge, getBalance } from "./src/table/balance.js";
import { isSupportedChain } from "./src/api/chain.js";
import {
  computeChargeAuthToken,
  DEAD_WORKER_JOB_ERROR,
  InternalJobData,
  WORKER_DEAD_JOB_TIMEOUT_MS,
} from "./src/api/job-auth.js";

const TASKS_TABLE = process.env.TASKS_TABLE!;

// Sweep stale started jobs whose container timed out or exited without reporting completion
export async function sweepStaleActiveJobs(now: number = Date.now()): Promise<void> {
  const kvTableName = process.env.KV_TABLE;
  const jobsTableName = process.env.JOBS_TABLE;
  if (!kvTableName || !jobsTableName) return;

  const kvTable = new KeyValue(kvTableName);
  const jobsTable = new Jobs(jobsTableName);
  const activeRows = await kvTable.queryData(
    "repoId = :sys AND begins_with(keyId, :prefix)",
    { ":sys": "system", ":prefix": "activeJob:" }
  );
  for (const row of activeRows) {
    try {
      const entry = JSON.parse(row.valueJSON) as {
        id?: string;
        jobId?: string;
        timeStarted?: number;
        timeoutMs?: number;
        penaltyMs?: number;
        isRecursive?: boolean;
      };
      const timeoutMs =
        typeof entry.timeoutMs === "number" && entry.timeoutMs > 0
          ? entry.timeoutMs
          : WORKER_DEAD_JOB_TIMEOUT_MS;
      if (
        !entry.id ||
        !entry.jobId ||
        typeof entry.timeStarted !== "number"
      ) {
        await kvTable.remove({ repoId: "system", keyId: row.keyId });
        continue;
      }
      if (now - entry.timeStarted <= timeoutMs) continue;

      const job = (await jobsTable.get({
        id: entry.id,
        jobId: entry.jobId,
      })) as InternalJobData | undefined;
      if (job && job.chargedAt === undefined) {
        const penaltyMs =
          typeof entry.penaltyMs === "number" && entry.penaltyMs > 0
            ? Math.ceil(entry.penaltyMs)
            : 900_000;
        const isRecursive = entry.isRecursive === true;
        if (job.jobStatus === "started") {
          let claimed = false;
          try {
            await jobsTable.client.send(
              new UpdateItemCommand({
                TableName: jobsTableName,
                Key: marshall({ id: entry.id, jobId: entry.jobId }),
                UpdateExpression: "SET #SF = :now",
                ConditionExpression:
                  "attribute_exists(id) AND attribute_exists(jobId) AND #S = :started AND attribute_not_exists(#SF) AND attribute_not_exists(chargedAt)",
                ExpressionAttributeNames: {
                  "#S": "jobStatus",
                  "#SF": "staleFinalizedAt",
                },
                ExpressionAttributeValues: marshall({
                  ":started": "started",
                  ":now": now,
                }),
              })
            );
            claimed = true;
          } catch (condErr: any) {
            if (condErr?.name !== "ConditionalCheckFailedException") {
              throw condErr;
            }
          }
          if (claimed) {
            const billMs = job.agentEnvLoaded === true ? penaltyMs : 0;
            console.warn("tasks: finalizing stale/abruptly terminated job", {
              id: entry.id,
              jobId: entry.jobId,
              billMs,
              isRecursive,
            });
            await jobsTable.updateStatus({
              id: entry.id,
              jobId: entry.jobId,
              status: "failed",
              result: DEAD_WORKER_JOB_ERROR,
              billedDuration: billMs,
              maxAttempts: 1,
            });
            if (billMs > 0) {
              await charge({
                id: entry.id,
                billedDuration: billMs,
                jobId: entry.jobId,
                chargeAuthToken: computeChargeAuthToken({
                  id: entry.id,
                  jobId: entry.jobId,
                  billedDuration: billMs,
                  isRecursive,
                }),
                isRecursive,
              });
            }
          }
        } else if (job.jobStatus === "failed" && job.agentEnvLoaded === true) {
          // CRITICAL-5: Catch any failed active job where untrusted code ran but charge was skipped
          const billMs =
            typeof job.billedDuration === "number" &&
            Number.isFinite(job.billedDuration) &&
            job.billedDuration > 0
              ? Math.ceil(job.billedDuration)
              : penaltyMs;
          if (
            typeof job.billedDuration !== "number" ||
            job.billedDuration <= 0
          ) {
            await jobsTable.updateStatus({
              id: entry.id,
              jobId: entry.jobId,
              status: "failed",
              result: job.result ?? "error: failed after loading agent env",
              billedDuration: billMs,
              maxAttempts: 1,
            });
          }
          await charge({
            id: entry.id,
            billedDuration: billMs,
            jobId: entry.jobId,
            chargeAuthToken: computeChargeAuthToken({
              id: entry.id,
              jobId: entry.jobId,
              billedDuration: billMs,
              isRecursive,
            }),
            isRecursive,
          });
        }
      }
      await kvTable.remove({ repoId: "system", keyId: row.keyId });
    } catch (err) {
      console.error("sweepStaleActiveJobs entry error:", {
        keyId: row.keyId,
        err,
      });
    }
  }
}

export const check = async (_event?: any, _context?: Context) => {
  try {
    const time = Date.now();
    const handlerId = makeString(20);
    const invocation = await getSystemDataByKey("tasks.invocation");
    if (invocation !== undefined) {
      const { timeStarted: prevTimeStarted, handlerId: prevHandlerId } =
        JSON.parse(invocation);

      if (Date.now() - prevTimeStarted < 1000 * 60) {
        console.error(
          "task handler is already running, detected double invocation, exiting",
          { prevTimeStarted, prevHandlerId, time }
        );
        return 200;
      }
    }

    await saveSystemDataByKey(
      "tasks.invocation",
      JSON.stringify({ timeStarted: time, handlerId })
    );

    const invocation2 = await getSystemDataByKey("tasks.invocation");
    if (invocation2 !== undefined) {
      const { timeStarted: recordedTimeStarted, handlerId: handlerId2 } =
        JSON.parse(invocation2);

      if (handlerId !== handlerId2 || recordedTimeStarted !== time) {
        console.error(
          "task handler is already running, detected double invocation (handlerId or time mismatch), exiting",
          { recordedTimeStarted, time, handlerId, handlerId2 }
        );
        return 200;
      }
    }

    // Run payment ingestion and stale-job billing sweep AFTER acquiring the invocation lock
    await processIncomingPayments();
    await sweepStaleActiveJobs();

    const table = new Tasks(TASKS_TABLE);
    const data: TaskData[] = await table.scan();
    const count: number = data?.length ?? 0;

    if (count > 0) {
      console.log("count", count);
      const now = Date.now();
      for (let i = 0; i < count; i++) {
        const taskItem = data[i];
        const startTime = taskItem.startTime;
        if (startTime !== undefined && startTime > now) continue;
        console.log("item", i, ":", {
          id: taskItem.id,
          taskId: taskItem.taskId,
          developer: taskItem.developer,
          repo: taskItem.repo,
          task: taskItem.task,
          chain: taskItem.chain,
          attempts: taskItem.attempts,
        });

        if (taskItem.timeCreated + 4 * 60 * 60 * 1000 < now) {
          if (taskItem.task !== "txTask")
            console.error("Removing stuck task", {
              id: taskItem.id,
              taskId: taskItem.taskId,
            });
          await table.remove({ id: taskItem.id, taskId: taskItem.taskId });
        } else if (taskItem.attempts > (taskItem.maxAttempts ?? 5)) {
          if (taskItem.task !== "txTask")
            console.error("Removing task exceeding max attempts", {
              id: taskItem.id,
              taskId: taskItem.taskId,
            });
          await table.remove({ id: taskItem.id, taskId: taskItem.taskId });
        } else if (!isSupportedChain(taskItem.chain)) {
          console.error("Skipping task for unsupported chain", {
            id: taskItem.id,
            taskId: taskItem.taskId,
            chain: taskItem.chain,
          });
          await table.remove({ id: taskItem.id, taskId: taskItem.taskId });
        } else {
          const balance = await getBalance(taskItem.id);
          if (balance <= 0) {
            console.error("Skipping task due to low balance", {
              id: taskItem.id,
              taskId: taskItem.taskId,
              balance,
            });
            continue;
          }
          await table.increaseAttempts(taskItem);
          console.log(
            "Executing task",
            taskItem.task,
            taskItem.taskId,
            "for",
            taskItem.id,
            "at",
            now
          );
          await createExecuteJob({
            command: "task",
            data: {
              id: taskItem.id,
              developer: taskItem.developer,
              repo: taskItem.repo,
              task: taskItem.task,
              taskId: taskItem.taskId,
              userId: taskItem.userId,
              args: taskItem.args,
              metadata: taskItem.metadata,
              chain: taskItem.chain,
              transactions: [],
            },
          });
        }
      }
    }

    return 200;
  } catch (error: any) {
    console.error("catch", error?.toString?.() ?? String(error));
    return 200;
  }
};
