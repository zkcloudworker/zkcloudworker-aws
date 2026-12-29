import crypto from "node:crypto";
import { UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { marshall } from "@aws-sdk/util-dynamodb";
import {
  Memory,
  JobData,
  JobStatus,
  LogStream,
  makeString,
} from "@silvana-one/prover";
import { CanonicalBlockchain } from "@silvana-one/api";
import { ExecuteCloudWorker } from "./cloud.js";
import {
  isContainerTainted,
  isWorkerExist,
  getWorker,
  withCleanEsmGlobalRequire,
} from "./worker.js";
import { Jobs } from "../table/jobs.js";
import { KeyValue, saveSystemDataByKey } from "../table/kv.js";
import { callLambda, callLambdaSync } from "../lambda/lambda.js";
import { S3File } from "../storage/s3.js";
import { charge } from "../table/balance.js";
import { chainName, isSupportedChain, SupportedChain } from "./chain.js";
import {
  rateLimit,
  initializeRateLimiter,
  initializeDynamoRateLimiter,
} from "./rate-limit.js";
import { stringHash } from "./hash.js";
import {
  assertSafeJobPayloadKey,
  isValidDeveloper,
  isValidRepo,
} from "../storage/files.js";
import {
  computeBrokerToken,
  computeChargeAuthToken,
  computeEnvCapabilityToken,
  DEAD_WORKER_JOB_ERROR,
  InternalJobData,
  WORKER_DEAD_JOB_TIMEOUT_MS,
} from "./job-auth.js";

initializeRateLimiter({
  name: "repoSync",
  points: 1000,
  duration: 60 * 60,
});

const REPO_POINTS = 500;
// Q9: Keep job transactions safely beneath AWS Lambda's 6 MB RequestResponse payload limit
export const MAX_JOB_TRANSACTIONS_BYTES = 4 * 1024 * 1024; // 4 MiB

export type ExecuteSyncOutcome =
  | {
      ok: true;
      result: string;
      restartRequested: boolean;
      mustRecycleContainer: boolean;
    }
  | {
      ok: false;
      error: string;
      shouldCharge: boolean;
      shouldRestart: boolean;
    };

export async function createExecuteJob(params: {
  command: string;
  data: {
    id: string;
    developer: string;
    taskId?: string;
    transactions: string[];
    repo: string;
    task: string;
    args?: string;
    userId?: string;
    metadata?: string;
    chain: SupportedChain;
    mode?: string;
    parentJobId?: string;
    spawnDepth?: number;
  };
}): Promise<{
  success: boolean;
  jobId?: string;
  result?: string;
  error?: string;
}> {
  const { command, data } = params;
  const {
    id,
    developer,
    repo,
    task,
    args,
    metadata,
    userId,
    chain,
    taskId,
    mode,
    parentJobId,
    spawnDepth,
  } = data;
  const transactions = data.transactions ?? [];
  try {
    if (
      id === undefined ||
      typeof id !== "string" ||
      !Array.isArray(transactions) ||
      !transactions.every((tx) => typeof tx === "string") ||
      !isValidDeveloper(developer) ||
      !isValidRepo(repo) ||
      !isSupportedChain(chain) ||
      (taskId === undefined && command === "task") ||
      (command !== "deploy" &&
        command !== "verify" &&
        (await isWorkerExist({
          developer,
          repo,
        })) === false)
    ) {
      console.error("Wrong execute command", {
        command,
        developer,
        repo,
        chain,
      });

      return {
        success: false,
        jobId: undefined,
        error: "error: wrong execute command",
      };
    }

    const serializedTransactions =
      transactions.length > 0 ? JSON.stringify({ transactions }) : undefined;
    if (
      serializedTransactions !== undefined &&
      Buffer.byteLength(serializedTransactions, "utf8") >
        MAX_JOB_TRANSACTIONS_BYTES
    ) {
      console.error("createExecuteJob: transactions payload exceeds 4 MB", {
        developer,
        repo,
        chain,
        txCount: transactions.length,
        bytes: Buffer.byteLength(serializedTransactions, "utf8"),
      });
      return {
        success: false,
        jobId: undefined,
        error: "error: job transactions payload exceeds maximum size of 4 MB",
      };
    }

    const cloudChain = chainName(chain);
    if (cloudChain === undefined) {
      console.error("error: execute: createJob: chain is not supported", chain);
      return {
        success: false,
        jobId: undefined,
        error: `error: chain ${chain} is not supported`,
      };
    }

    if (mode === "sync") {
      if (
        await rateLimit({
          name: "repoSync",
          key: developer + "/" + repo,
        })
      ) {
        console.log("repoSync rate limit", developer + "/" + repo);
        return {
          success: false,
          error: "error: execute sync: repo rate limit",
        };
      }
      const timeCreated = Date.now();
      const jobId: string =
        "sksync" +
        stringHash(
          JSON.stringify({
            id,
            developer,
            repo,
            chain,
            timeCreated,
            salt: makeString(32),
          })
        );
      const JobsTable = new Jobs(process.env.JOBS_TABLE!);
      const createdJobId = await JobsTable.createJob({
        id,
        developer,
        repo,
        task,
        taskId,
        userId,
        args,
        txNumber: transactions.length,
        timeCreated,
        metadata,
        chain: chain as CanonicalBlockchain,
        logStreams: [],
        jobId,
        status: "started" as JobStatus,
        parentJobId,
        spawnDepth,
      });
      if (!createdJobId) {
        return {
          success: false,
          error: "error: execute: executeSync createJob failed",
        };
      }
      // MEDIUM-1: Track sync jobs in activeJob:* so if API Gateway/Lambda times out before
      // callLambdaSync returns, tasks.ts sweeps and bills the job reliably.
      if (process.env.KV_TABLE) {
        await saveSystemDataByKey(
          `activeJob:${jobId}`,
          JSON.stringify({
            id,
            jobId,
            developer,
            repo,
            timeStarted: timeCreated,
            timeoutMs: 120_000,
            penaltyMs: 29_000,
            isRecursive: false,
          })
        );
      }
      const clearSyncActiveMarker = async () => {
        if (!process.env.KV_TABLE) return;
        try {
          const kvTable = new KeyValue(process.env.KV_TABLE);
          await kvTable.remove({ repoId: "system", keyId: `activeJob:${jobId}` });
        } catch (err) {
          console.error("executeSync: failed to clear activeJob marker", {
            jobId,
            err,
          });
        }
      };
      const envToken = computeEnvCapabilityToken({
        id,
        jobId,
        developer,
        repo,
      });
      const brokerToken = computeBrokerToken({
        scope: "cloud",
        id,
        jobId,
        stepId: "",
        developer,
        repo,
        chain,
      });
      // MEDIUM-1: Keep callLambdaSync well inside API Lambda's 29s limit regardless of pre-call latency
      const syncTimeoutMs = Math.max(
        5_000,
        Math.min(20_000, 22_000 - (Date.now() - timeCreated))
      );
      const syncResponse = await callLambdaSync<{
        success?: boolean;
        result?: string;
        error?: string;
        shouldCharge?: boolean;
        logStream?: LogStream;
      }>(
        "worker-" + cloudChain,
        JSON.stringify({
          command: "executeSync",
          id,
          jobId,
          developer,
          repo,
          task,
          taskId,
          userId,
          args,
          metadata,
          chain,
          transactions,
          timeCreated,
          envToken,
          brokerToken,
        }),
        syncTimeoutMs
      );
      // C3 + CRITICAL-5: Trusted control plane persists status and charges executeSync directly
      const billedDuration = Math.max(1, Date.now() - timeCreated);
      const logStreams = syncResponse?.logStream ? [syncResponse.logStream] : [];
      if (syncResponse?.success && syncResponse.result !== undefined) {
        await JobsTable.updateStatus({
          id,
          jobId,
          status: "used",
          result: syncResponse.result,
          billedDuration,
          maxAttempts: 1,
          logStreams,
        });
        await charge({
          id,
          billedDuration,
          jobId,
          chargeAuthToken: computeChargeAuthToken({
            id,
            jobId,
            billedDuration,
            isRecursive: false,
          }),
          isRecursive: false,
        });
        await clearSyncActiveMarker();
        return { success: true, result: syncResponse.result };
      }
      const errMsg = syncResponse?.error ?? "error: execute: executeSync";
      // CRITICAL-4: Server-side billing invariant — if sequencer already loaded agent env for this sync job,
      // untrusted code ran, so ALWAYS bill even if the response claimed shouldCharge: false.
      let shouldCharge = syncResponse?.shouldCharge !== false;
      if (!shouldCharge) {
        const latestJob = (await JobsTable.get({ id, jobId })) as
          | InternalJobData
          | undefined;
        if (latestJob?.agentEnvLoaded === true) {
          shouldCharge = true;
        }
      }
      await JobsTable.updateStatus({
        id,
        jobId,
        status: "failed",
        result: errMsg,
        billedDuration: shouldCharge ? billedDuration : 0,
        maxAttempts: 1,
        logStreams,
      });
      if (shouldCharge) {
        await charge({
          id,
          billedDuration,
          jobId,
          chargeAuthToken: computeChargeAuthToken({
            id,
            jobId,
            billedDuration,
            isRecursive: false,
          }),
          isRecursive: false,
        });
      }
      await clearSyncActiveMarker();
      return {
        success: false,
        error: errMsg,
      };
    } else {
      await initializeDynamoRateLimiter({
        name: "repo",
        points: REPO_POINTS,
        duration: 60 * 60,
      });
      if (
        await rateLimit({
          name: "repo",
          key: developer + "/" + repo,
        })
      ) {
        console.log("repo rate limit", developer + "/" + repo);
        return {
          success: false,
          error: "error: execute: repo rate limit",
        };
      }
      let filename: string | undefined = undefined;
      if (serializedTransactions !== undefined) {
        filename = `${developer}/execute.${Date.now()}.${crypto.randomUUID()}.json`;
        const file = new S3File(process.env.BUCKET!, filename);
        await file.put(serializedTransactions, "application/json");
      }
      const JobsTable = new Jobs(process.env.JOBS_TABLE!);
      const jobId = await JobsTable.createJob({
        id,
        developer,
        repo,
        filename,
        task,
        taskId,
        args,
        txNumber: 1,
        metadata,
        chain: chain as CanonicalBlockchain,
        logStreams: [],
        parentJobId,
        spawnDepth,
      });
      if (jobId !== undefined) {
        if (command === "deploy" || command === "verify") {
          const deployBrokerToken = computeBrokerToken({
            scope: "deploy",
            id,
            jobId,
            stepId: "deploy",
            developer,
            repo,
            chain,
          });
          const invoked = await callLambda(
            "deploy",
            JSON.stringify({
              command,
              id,
              jobId,
              developer,
              repo,
              args,
              chain,
              brokerToken: deployBrokerToken,
            })
          );
          if (!invoked) {
            await JobsTable.updateStatus({
              id,
              jobId,
              status: "failed",
              result: "error: failed to invoke deploy Lambda",
              billedDuration: 0,
            });
            return {
              success: false,
              jobId,
              error: "error: failed to invoke deploy Lambda",
            };
          }
          return { success: true, jobId, error: undefined };
        }
        // P4 + CRITICAL-4 + CRITICAL-5: Mint separate single-use envToken, worker-lifecycle token, and cloud broker token
        const envToken = computeEnvCapabilityToken({
          id,
          jobId,
          developer,
          repo,
        });
        const lifecycleToken = computeBrokerToken({
          scope: "worker-lifecycle",
          id,
          jobId,
          stepId: "",
          handoverCount: 0,
          developer,
          repo,
          chain,
        });
        const brokerToken = computeBrokerToken({
          scope: "cloud",
          id,
          jobId,
          stepId: "",
          developer,
          repo,
          chain,
        });
        const invoked = await callLambda(
          "worker-" + cloudChain,
          JSON.stringify({
            command,
            id,
            jobId,
            developer,
            repo,
            args,
            chain,
            handoverCount: 0,
            envToken,
            lifecycleToken,
            brokerToken,
          })
        );
        if (!invoked) {
          await JobsTable.updateStatus({
            id,
            jobId,
            status: "failed",
            result: "error: failed to invoke worker Lambda",
            billedDuration: 0,
          });
          return {
            success: false,
            jobId,
            error: "error: failed to invoke worker Lambda",
          };
        }
        return { success: true, jobId, error: undefined };
      } else {
        console.error("error: execute: createJob: jobId is undefined");
        return {
          success: false,
          jobId: undefined,
          error: "error: execute: createJob: jobId is undefined",
        };
      }
    }
  } catch (error: any) {
    console.error("error: execute: catch", error);
    return {
      success: false,
      jobId: undefined,
      error: "error: execute: catch " + (error?.message ?? ""),
    };
  }
}

export async function executeSync(params: {
  command: string;
  developer: string;
  repo: string;
  job: JobData;
  transactions: string[];
  envToken?: string;
  brokerToken?: string;
}): Promise<ExecuteSyncOutcome> {
  const { command, developer, repo, job, transactions, envToken, brokerToken } =
    params;
  Memory.info(`start`);
  console.time("zkCloudWorker Execute Sync");

  let restoreEnv: (() => void) | undefined;
  let cloud: ExecuteCloudWorker | undefined;
  let mustRecycleContainer = false;
  const computeShouldRestart = (): boolean =>
    Boolean(
      mustRecycleContainer ||
        isContainerTainted() ||
        cloud?.restartRequested ||
        developer !== "DFST"
    );
  try {
    cloud = new ExecuteCloudWorker(job, brokerToken);
    const workerRes = await getWorker({
      developer,
      repo,
      cloud,
      id: job.id,
      jobId: job.jobId,
      envToken,
    });
    restoreEnv = workerRes.restoreEnv;
    mustRecycleContainer = Boolean(workerRes.mustRecycleContainer);
    const { worker, error, refused } = workerRes;

    if (worker === undefined) {
      const errMsg = error ?? "error: worker not found";
      console.error("executeSync: worker unavailable:", errMsg);
      console.timeEnd("zkCloudWorker Execute Sync");
      return {
        ok: false,
        error: errMsg,
        shouldCharge: false,
        shouldRestart: !refused && computeShouldRestart(),
      };
    }

    const result = await withCleanEsmGlobalRequire(async () =>
      command === "execute" || command === "executeSync"
        ? await worker.execute(transactions)
        : await worker.task()
    );

    Memory.info(`finished`);
    console.timeEnd("zkCloudWorker Execute Sync");
    if (result === undefined) {
      return {
        ok: false,
        error: "execute error",
        shouldCharge: true,
        shouldRestart: computeShouldRestart(),
      };
    }
    if (typeof result !== "string") {
      console.error("executeSync: Result is not a string");
      return {
        ok: false,
        error: "execute error: result is not a string",
        shouldCharge: true,
        shouldRestart: computeShouldRestart(),
      };
    }
    return {
      ok: true,
      result,
      restartRequested: cloud.restartRequested,
      mustRecycleContainer: Boolean(
        mustRecycleContainer || isContainerTainted() || cloud.restartRequested
      ),
    };
  } catch (error: any) {
    console.error("executeSync: catch:", error);
    console.timeEnd("zkCloudWorker Execute Sync");
    return {
      ok: false,
      error:
        error?.message && typeof error.message === "string"
          ? `execute error: ${error.message}`
          : "execute error",
      shouldCharge: true,
      shouldRestart: computeShouldRestart(),
    };
  } finally {
    try {
      restoreEnv?.();
    } catch {}
  }
}

export async function execute(params: {
  command: string;
  developer: string;
  repo: string;
  id: string;
  jobId: string;
  job: JobData;
  transactions?: string[];
  envToken?: string;
  brokerToken?: string;
}): Promise<{
  ok: boolean;
  result?: string;
  error?: string;
  shouldCharge: boolean;
  shouldRestart: boolean;
}> {
  const { developer, repo, id, jobId, command, job, envToken, brokerToken } =
    params;
  console.time("zkCloudWorker Execute");
  console.log(`zkCloudWorker Execute start:`, {
    command,
    developer,
    repo,
    id,
    jobId,
    task: job.task,
    chain: job.chain,
  });
  try {
    let transactions: string[] = Array.isArray(params.transactions)
      ? params.transactions
      : [];
    if (params.transactions === undefined && job.filename !== undefined) {
      const safeKey = assertSafeJobPayloadKey(developer, job.filename);
      const file = new S3File(process.env.BUCKET!, safeKey);
      const data = await file.get();
      if (data?.Body === undefined)
        throw new Error(`Error reading file ${safeKey} from S3`);
      const streamToString = await data.Body?.transformToString("utf8");
      if (streamToString === undefined) {
        throw new Error("Error: streamToString is undefined");
      }
      const json = JSON.parse(streamToString.toString());
      transactions = Array.isArray(json.transactions) ? json.transactions : [];
      console.log("execute: number of transactions:", transactions.length);
      await file.remove();
    }

    const outcome = await executeSync({
      command,
      developer,
      repo,
      job,
      transactions,
      envToken,
      brokerToken,
    });

    // H3 + HIGH-1(b): Recycle container after non-DFST runs or o1js agent switches
    const forceCrossOwnerRecycle = developer !== "DFST";
    if (outcome.ok) {
      console.timeEnd("zkCloudWorker Execute");
      return {
        ok: true,
        result: outcome.result,
        shouldCharge: true,
        shouldRestart:
          outcome.restartRequested ||
          outcome.mustRecycleContainer ||
          forceCrossOwnerRecycle,
      };
    } else {
      Memory.info(`failed`);
      console.timeEnd("zkCloudWorker Execute");
      return {
        ok: false,
        error: outcome.error,
        shouldCharge: outcome.shouldCharge,
        shouldRestart:
          outcome.shouldRestart ||
          (outcome.shouldCharge && forceCrossOwnerRecycle),
      };
    }
  } catch (error: any) {
    console.error("zkCloudWorker Execute: catch:", error);
    console.timeEnd("zkCloudWorker Execute");
    return {
      ok: false,
      error: "execute error",
      shouldCharge: true,
      shouldRestart: Boolean(isContainerTainted() || developer !== "DFST"),
    };
  }
}

// Finalize a stale ordinary worker job once it exceeds the 15.5-minute worker limit
// (shared by API jobResult polling so waiting callers do not wait for the 5-minute tasks cron).
export async function finalizeStaleStartedWorkerJob(params: {
  id: string;
  jobId: string;
  now?: number;
  timeoutMs?: number;
}): Promise<boolean> {
  const jobsTableName = process.env.JOBS_TABLE;
  if (!jobsTableName) return false;
  const now = params.now ?? Date.now();
  const timeoutMs = params.timeoutMs ?? WORKER_DEAD_JOB_TIMEOUT_MS;
  const jobsTable = new Jobs(jobsTableName);

  const job = (await jobsTable.get({
    id: params.id,
    jobId: params.jobId,
  })) as InternalJobData | undefined;
  if (
    !job ||
    job.jobStatus !== "started" ||
    job.chargedAt !== undefined ||
    job.staleFinalizedAt !== undefined ||
    job.sequencerStartedAt !== undefined ||
    typeof job.workerStartedAt !== "number" ||
    !Number.isFinite(job.workerStartedAt)
  ) {
    return false;
  }
  if (now - job.workerStartedAt <= timeoutMs) {
    return false;
  }

  try {
    await jobsTable.client.send(
      new UpdateItemCommand({
        TableName: jobsTableName,
        Key: marshall({ id: params.id, jobId: params.jobId }),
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
  } catch (condErr: any) {
    if (condErr?.name === "ConditionalCheckFailedException") {
      return false;
    }
    throw condErr;
  }

  const billMs = job.agentEnvLoaded === true ? 900_000 : 0;
  console.warn("finalizeStaleStartedWorkerJob: finalizing timed-out worker job", {
    id: params.id,
    jobId: params.jobId,
    elapsedMs: now - job.workerStartedAt,
    billMs,
  });
  await jobsTable.updateStatus({
    id: params.id,
    jobId: params.jobId,
    status: "failed",
    result: DEAD_WORKER_JOB_ERROR,
    billedDuration: billMs,
    maxAttempts: 1,
  });
  if (process.env.KV_TABLE) {
    try {
      const kvTable = new KeyValue(process.env.KV_TABLE);
      await kvTable.remove({
        repoId: "system",
        keyId: `activeJob:${params.jobId}`,
      });
    } catch (err) {
      console.error("finalizeStaleStartedWorkerJob: clear activeJob error", {
        jobId: params.jobId,
        err,
      });
    }
  }
  if (billMs > 0) {
    await charge({
      id: params.id,
      billedDuration: billMs,
      jobId: params.jobId,
      chargeAuthToken: computeChargeAuthToken({
        id: params.id,
        jobId: params.jobId,
        billedDuration: billMs,
        isRecursive: false,
      }),
      isRecursive: false,
    });
  }
  return true;
}
