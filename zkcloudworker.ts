import type { Context } from "aws-lambda";
import { verifyJWT } from "./src/api/jwt.js";
import { Sequencer } from "./src/api/sequencer.js";
import { Jobs } from "./src/table/jobs.js";
import {
  execute,
  executeSync,
  createExecuteJob,
  finalizeStaleStartedWorkerJob,
} from "./src/api/execute.js";
import {
  canRunExecuteSyncInProcess,
  checkWarmO1jsContainerHandover,
  getContainerJobsRunCount,
  getLoadedO1jsAgentKey,
  incrementContainerJobsRunCount,
  MAX_WORKER_HANDOVERS,
} from "./src/api/worker.js";
import { createRecursiveProofJob } from "./src/api/recursive.js";
import { CloudWorker } from "./src/api/cloud.js";
import { getPresignedUrl } from "./src/storage/presigned.js";
import {
  isValidDeveloper,
  isValidRepo,
  isValidSafeId,
  isValidVersion,
} from "./src/storage/files.js";
import {
  deleteEncryptedWorkerEnv,
  storeEncryptedWorkerEnv,
} from "./src/storage/worker-env.js";
import {
  isDeveloperNamespaceOwnedByOther,
  Workers,
} from "./src/table/workers.js";
import { JobData, LogStream } from "@silvana-one/prover";
import { normalizeChain, SupportedChain } from "./src/api/chain.js";
import { getBalance } from "./src/table/balance.js";
import { rateLimit, initializeRateLimiter } from "./src/api/rate-limit.js";
import { publishTransactionMetadata } from "./src/publish/transaction.js";
import { publishJobStatusAlgolia } from "./src/publish/algolia.js";
import {
  serializeSafeJson,
  stripInternalJobFields,
  timingSafeStringEqual,
} from "./src/api/job-auth.js";
import { runVerifyCompileOnWorker } from "./src/api/verify.js";
import { callLambdaSync } from "./src/lambda/lambda.js";
import {
  buildWorkerPermissionArgs,
  runIsolatedChildCall,
} from "./src/lambda/permission.js";
import { createHardKillWatchdog, HardKillWatchdog } from "./src/lambda/watchdog.js";

// CRITICAL-5: Capture native exit/kill bindings at module init so untrusted agents cannot hijack process.exit/process.reallyExit
const savedReallyExit: ((code?: number) => never) | undefined =
  typeof (process as any).reallyExit === "function"
    ? (process as any).reallyExit.bind(process)
    : undefined;
const savedProcessExit = process.exit.bind(process);
const savedProcessKill = process.kill.bind(process);
const savedPid = process.pid;
const savedMemoryRss = process.memoryUsage.rss.bind(process.memoryUsage);

// Track container taint / deferred verifyCompile exit across invocations
let syncTaintedContainer = false;
let pendingVerifyContainerExit = false;

function logContainerStateAtJobStart(handovers: number): void {
  const loadedAgent = getLoadedO1jsAgentKey() ?? "none";
  const rssMB = Math.round(savedMemoryRss() / (1024 * 1024));
  const jobsRun = getContainerJobsRunCount();
  console.log(
    `worker container state at job start: loadedAgent=${loadedAgent} rssMB=${rssMB} jobsRun=${jobsRun} handovers=${handovers}`
  );
}

const EXECUTE_SYNC_CHILD_TIMEOUT_MS = 21_000;

export function buildSyncChildPermissionArgs(params: {
  developer: string;
  repo: string;
  realTempDir: string;
  realChildTmpDir: string;
  realRunnerPath: string;
  workerModuleUrl: string;
}): string[] {
  return buildWorkerPermissionArgs({
    developer: params.developer,
    repo: params.repo,
    realTempDir: params.realTempDir,
    realChildTmpDir: params.realChildTmpDir,
    realRunnerPath: params.realRunnerPath,
    entryModuleUrl: params.workerModuleUrl,
  });
}

export async function runExecuteSyncForChild(payload: {
  developer: string;
  repo: string;
  job: JobData;
  transactions: string[];
  envToken?: string;
  brokerToken?: string;
}): Promise<{
  success: boolean;
  result?: string;
  error?: string;
  shouldCharge: boolean;
}> {
  const outcome = await executeSync({
    command: "executeSync",
    developer: payload.developer,
    repo: payload.repo,
    job: payload.job,
    transactions: Array.isArray(payload.transactions)
      ? payload.transactions
      : [],
    envToken: payload.envToken,
    brokerToken: payload.brokerToken,
  });
  if (outcome.ok) {
    return {
      success: true,
      result: outcome.result,
      shouldCharge: true,
    };
  }
  return {
    success: false,
    error: outcome.error,
    shouldCharge: outcome.shouldCharge,
  };
}

// R9 CRITICAL-2: Child-process entry point for async non-DFST worker jobs under Node 26 --permission
export async function runAsyncExecuteForChild(payload: {
  command: string;
  developer: string;
  repo: string;
  id: string;
  jobId: string;
  job: JobData;
  transactions: string[];
  envToken?: string;
  brokerToken?: string;
}): Promise<{
  ok: boolean;
  result?: string;
  error?: string;
  shouldCharge: boolean;
  shouldRestart: boolean;
}> {
  return await execute({
    command: payload.command,
    developer: payload.developer,
    repo: payload.repo,
    id: payload.id,
    jobId: payload.jobId,
    job: payload.job,
    transactions: Array.isArray(payload.transactions)
      ? payload.transactions
      : [],
    envToken: payload.envToken,
    brokerToken: payload.brokerToken,
  });
}

async function runExecuteSyncInChildProcess(params: {
  developer: string;
  repo: string;
  job: JobData;
  transactions: string[];
  envToken?: string;
  brokerToken?: string;
  logStream: LogStream;
}): Promise<{
  success: boolean;
  result?: string;
  error?: string;
  shouldCharge: boolean;
  logStream: LogStream;
}> {
  const childRes = await runIsolatedChildCall<
    {
      developer: string;
      repo: string;
      job: JobData;
      transactions: string[];
      envToken?: string;
      brokerToken?: string;
    },
    {
      success?: boolean;
      result?: string;
      error?: string;
      shouldCharge?: boolean;
    }
  >({
    developer: params.developer,
    repo: params.repo,
    entryModuleUrl: import.meta.url,
    exportFnName: "runExecuteSyncForChild",
    payload: {
      developer: params.developer,
      repo: params.repo,
      job: params.job,
      transactions: params.transactions,
      envToken: params.envToken,
      brokerToken: params.brokerToken,
    },
    timeoutMs: EXECUTE_SYNC_CHILD_TIMEOUT_MS,
  });
  if (!childRes.ok) {
    return {
      success: false,
      error: childRes.timedOut
        ? "error: executeSync timed out"
        : "error: executeSync child process failed",
      shouldCharge: true,
      logStream: params.logStream,
    };
  }
  const parsed = childRes.value;
  return {
    success: Boolean(parsed?.success),
    result: typeof parsed?.result === "string" ? parsed.result : undefined,
    error: typeof parsed?.error === "string" ? parsed.error : undefined,
    shouldCharge: parsed?.shouldCharge !== false,
    logStream: params.logStream,
  };
}

function terminateContainerHard(): never {
  try {
    if (savedReallyExit) savedReallyExit(1);
    savedProcessExit(1);
  } finally {
    savedProcessKill(savedPid, "SIGKILL");
  }
  throw new Error("unreachable");
}

const MAX_JOB_AGE: number = 1000 * 60 * 60; // 60 minutes
const nameContract = {
  // TODO: remove later
  contractAddress: "B62qoYeVkaeVimrjBNdBEKpQTDR1gVN2ooaarwXaJmuQ9t8MYu9mDNS",
};

initializeRateLimiter({
  name: "api",
  points: 120,
  duration: 60,
});
initializeRateLimiter({
  name: "getBlocksInfo",
  points: 1,
  duration: 300,
});
initializeRateLimiter({
  name: "execute",
  points: 500,
  duration: 60 * 60, // 1 hour
});

const ZKCLOUDWORKER_AUTH = process.env.ZKCLOUDWORKER_AUTH;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Credentials": true,
};

const api = async (event: any, _context: Context) => {
  const ip = event?.requestContext?.identity?.sourceIp ?? "no-ip";
  if (
    await rateLimit({
      name: "api",
      key: ip,
    })
  ) {
    console.log("rate limit", ip);
    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: "error: rate limit exceeded",
    };
  }
  try {
    if (!ZKCLOUDWORKER_AUTH || ZKCLOUDWORKER_AUTH.trim() === "") {
      console.error("api: ZKCLOUDWORKER_AUTH is not configured");
      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: "error",
      };
    }
    const body = JSON.parse(event.body);
    if (
      body &&
      timingSafeStringEqual(body.auth, ZKCLOUDWORKER_AUTH) &&
      body.command &&
      body.data &&
      body.jwtToken &&
      body.chain
    ) {
      const { command, data } = body;
      if (
        body.chain === undefined ||
        body.chain === null ||
        body.chain === ""
      ) {
        console.error("chain is required", { ip, command });
        return {
          statusCode: 200,
          headers: CORS_HEADERS,
          body: "error: chain is required",
        };
      }
      if (typeof body.chain !== "string") {
        console.error("chain must be a string");
        return {
          statusCode: 200,
          headers: CORS_HEADERS,
          body: "error: chain must be a string",
        };
      }
      const chain: SupportedChain | undefined = normalizeChain(body.chain);
      if (chain === undefined) {
        console.error("chain must be a valid chain");
        return {
          statusCode: 200,
          headers: CORS_HEADERS,
          body: "error: chain must be a valid chain",
        };
      }

      if (data?.developer === "@staketab" && data?.task === "getBlocksInfo") {
        console.log("getBlocksInfo rate limit", ip);
        return {
          statusCode: 200,
          headers: CORS_HEADERS,
          body: JSON.stringify(
            {
              success: false,
              error:
                "error: getBlocksInfo rate limit exceeded - 1 request per 5 minutes",
            },
            null,
            2
          ),
        };
      }

      const id: string | undefined = await verifyJWT(body.jwtToken);
      if (id === undefined) {
        console.error("Wrong jwtToken", { ip, command, chain });
        return {
          statusCode: 200,
          headers: CORS_HEADERS,
          body: "error: Wrong jwtToken",
        };
      }
      const balance = await getBalance(id);
      if (balance <= 0) {
        console.error("Low balance", { ip, id, balance, command, chain });
        return {
          statusCode: 200,
          headers: CORS_HEADERS,
          body: "Low balance for this JWT key, please topup",
        };
      }
      console.log("api", {
        ip,
        id,
        balance,
        command: body?.command,
        developer: body?.data?.developer,
        repo: body?.data?.repo,
        mode: body?.data?.mode,
        chain: body?.chain,
      });

      switch (command) {
        case "generateJWT":
          console.error("generateJWT is disabled", { id });
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: "Please contact support@zkcloudworker.com",
          };

        case "getBalance": {
          const currentBalance = await getBalance(id);
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: currentBalance.toString(),
          };
        }

        case "queryBilling": {
          const jobsTable = new Jobs(process.env.JOBS_TABLE!);
          const billingResult = await jobsTable.queryBilling(id);
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body:
              billingResult === undefined
                ? "error"
                : JSON.stringify(billingResult, null, 2) ?? "error",
          };
        }

        case "metadata": {
          const {
            txId,
            metadata,
            jobId,
            developer,
            repo,
            result,
            timeFinished,
            timeCreated,
            description,
          } = data;
          const resolvedTxId = txId ?? jobId;
          if (
            metadata === undefined ||
            metadata === null ||
            metadata === "" ||
            !isValidSafeId(jobId) ||
            !isValidSafeId(resolvedTxId) ||
            !isValidDeveloper(developer) ||
            !isValidRepo(repo) ||
            typeof timeFinished !== "number" ||
            typeof timeCreated !== "number"
          ) {
            console.error("metadata - wrong params", {
              txId: resolvedTxId,
              jobId,
              developer,
              repo,
            });
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: "error: metadata - wrong or missing params",
            };
          }
          const jobsTable = new Jobs(process.env.JOBS_TABLE!);
          const ownedJob = await jobsTable.get({ id, jobId });
          if (
            !ownedJob ||
            ownedJob.developer !== developer ||
            ownedJob.repo !== repo ||
            normalizeChain(ownedJob.chain) !== chain
          ) {
            console.error("metadata - unauthorized job", {
              id,
              jobId,
              developer,
              repo,
            });
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: "error: metadata - unauthorized job",
            };
          }
          const safeOwnedJob = stripInternalJobFields(ownedJob);
          await publishJobStatusAlgolia({
            job: {
              ...safeOwnedJob,
              metadata:
                typeof description === "string"
                  ? description
                  : safeOwnedJob.metadata,
            },
            event: {
              jobId: safeOwnedJob.jobId,
              eventTime: safeOwnedJob.timeFinished ?? Date.now(),
              jobStatus: safeOwnedJob.jobStatus,
              result: safeOwnedJob.result,
            },
          });
          await publishTransactionMetadata({
            chain,
            txId: resolvedTxId,
            metadata,
            developer,
            repo,
            id,
            jobId,
          });
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: JSON.stringify({ success: true }, null, 2),
          };
        }

        case "deploy": {
          if (
            await rateLimit({
              name: "execute",
              key: ip,
              points: 100,
            })
          ) {
            console.error("deploy rate limit", ip, data.developer, data.repo);
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: "error: deploy rate limit exceeded",
            };
          }
          const { developer, repo, args } = data;
          if (!isValidDeveloper(developer) || !isValidRepo(repo)) {
            console.error("deploy: invalid developer or repo", {
              developer,
              repo,
            });
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: "error: invalid developer or repo",
            };
          }
          let parsedArgs: any;
          try {
            parsedArgs = typeof args === "string" ? JSON.parse(args) : undefined;
          } catch {
            parsedArgs = undefined;
          }
          const version = parsedArgs?.version;
          if (!isValidVersion(version)) {
            console.error("deploy: invalid version", { developer, repo });
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: "error: invalid version",
            };
          }
          const workersTable = new Workers(process.env.WORKERS_TABLE!);
          if (
            await isDeveloperNamespaceOwnedByOther({
              developer,
              id,
              workersTable,
            })
          ) {
            console.error(
              "deploy: developer namespace belongs to another owner",
              {
                developer,
                repo,
                id,
              }
            );
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: JSON.stringify(
                {
                  success: false,
                  error: "Developer namespace belongs to another owner",
                },
                null,
                2
              ),
            };
          }
          const existingWorker = await workersTable.get({ developer, repo });
          if (
            existingWorker !== undefined &&
            (existingWorker.protected === true || existingWorker.id !== id)
          ) {
            console.error("deploy: worker is protected or owned by another user", {
              developer,
              repo,
              id,
            });
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: JSON.stringify(
                {
                  success: false,
                  error: "Worker already exists and is protected",
                },
                null,
                2
              ),
            };
          }
          // P3: Refuse re-deploying the active version
          if (
            existingWorker !== undefined &&
            existingWorker.version === version
          ) {
            const msg = `error: version ${version} is already deployed; raise the version in package.json`;
            console.error("deploy:", msg, { developer, repo, id });
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: JSON.stringify(
                {
                  success: false,
                  error: msg,
                },
                null,
                2
              ),
            };
          }

          let droppedEnvKeys: string[] = [];
          if (typeof parsedArgs.env === "string" && parsedArgs.env.length > 0) {
            try {
              const envRes = await storeEncryptedWorkerEnv({
                developer,
                repo,
                version,
                id,
                rsaEncryptedEnv: parsedArgs.env,
              });
              droppedEnvKeys = envRes.droppedKeys;
            } catch (envErr: any) {
              console.error(
                "deploy: failed to process encrypted .env:",
                envErr?.message ?? envErr
              );
              return {
                statusCode: 200,
                headers: CORS_HEADERS,
                body: JSON.stringify(
                  {
                    success: false,
                    error: "error: failed to decrypt or store .env",
                  },
                  null,
                  2
                ),
              };
            }
          } else {
            // M4: Remove any stale encrypted .env left from a prior failed deploy of this version
            await deleteEncryptedWorkerEnv({ developer, repo, version });
          }

          const { env: _strippedEnv, ...sanitizedArgsObj } = parsedArgs;
          if (droppedEnvKeys.length > 0) {
            sanitizedArgsObj.droppedEnvKeys = droppedEnvKeys;
          }
          const sanitizedArgs = JSON.stringify(sanitizedArgsObj);

          const result = await createExecuteJob({
            command: "deploy",
            data: {
              developer,
              repo,
              args: sanitizedArgs,
              task: "deploy",
              chain,
              id,
              transactions: [],
              metadata: "deploy " + developer + "/" + repo,
            },
          });
          // P1: Report any dropped .env keys directly in the deploy API response
          const deployResponse =
            droppedEnvKeys.length > 0
              ? { ...result, droppedEnvKeys }
              : result;
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: JSON.stringify(deployResponse, null, 2),
          };
        }

        case "verify": {
          if (
            await rateLimit({
              name: "execute",
              key: ip,
              points: 100,
            })
          ) {
            console.error("verify rate limit", ip, data.developer, data.repo);
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: "error: verify rate limit exceeded",
            };
          }
          const { developer, repo, args } = data;
          if (!isValidDeveloper(developer) || !isValidRepo(repo)) {
            console.error("verify: invalid developer or repo", {
              developer,
              repo,
            });
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: "error: invalid developer or repo",
            };
          }
          let parsedVerifyArgs: any;
          try {
            parsedVerifyArgs =
              typeof args === "string" ? JSON.parse(args) : undefined;
          } catch {
            parsedVerifyArgs = undefined;
          }
          if (!isValidVersion(parsedVerifyArgs?.version)) {
            console.error("verify: invalid version", { developer, repo });
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: "error: invalid version",
            };
          }
          const workersTable = new Workers(process.env.WORKERS_TABLE!);
          if (
            await isDeveloperNamespaceOwnedByOther({
              developer,
              id,
              workersTable,
            })
          ) {
            console.error(
              "verify: developer namespace belongs to another owner",
              {
                developer,
                repo,
                id,
              }
            );
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: JSON.stringify(
                {
                  success: false,
                  error: "Developer namespace belongs to another owner",
                },
                null,
                2
              ),
            };
          }
          const existingWorker = await workersTable.get({ developer, repo });
          if (
            existingWorker !== undefined &&
            (existingWorker.protected === true || existingWorker.id !== id)
          ) {
            console.error("verify: worker is protected or owned by another user", {
              developer,
              repo,
              id,
            });
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: JSON.stringify(
                {
                  success: false,
                  error: "Worker already exists and is protected",
                },
                null,
                2
              ),
            };
          }
          const { env: _strippedVerifyEnv, ...sanitizedVerifyArgs } =
            parsedVerifyArgs;
          const result = await createExecuteJob({
            command: "verify",
            data: {
              developer,
              repo,
              args: JSON.stringify(sanitizedVerifyArgs),
              task: "verify",
              chain,
              id,
              transactions: [],
            },
          });
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: JSON.stringify(result, null, 2),
          };
        }

        case "recursiveProof": {
          if (
            await rateLimit({
              name: "execute",
              key: ip,
              points: 10,
            })
          ) {
            console.error(
              "recursiveProof rate limit",
              ip,
              data.developer,
              data.repo
            );
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: "error: recursiveProof rate limit exceeded",
            };
          }
          const result = await createRecursiveProofJob({
            id,
            developer: data.developer,
            repo: data.repo,
            transactions: data.transactions,
            task: data.task,
            args: data.args,
            metadata: data.metadata,
            userId: data.userId,
            webhook: data.webhook,
            chain,
          });
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: JSON.stringify(result, null, 2),
          };
        }

        case "execute": {
          if (
            await rateLimit({
              name: "execute",
              key: ip,
              points:
                data.repo === "mint-worker" && data.developer === "DFST"
                  ? 5
                  : 10,
            })
          ) {
            console.error("execute rate limit", ip, data.developer, data.repo);
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: "error: execute rate limit exceeded",
            };
          }
          if (data.developer === "@staketab") {
            let contractAddress: unknown;
            try {
              contractAddress =
                typeof data.args === "string"
                  ? JSON.parse(data.args)?.contractAddress
                  : undefined;
            } catch {
              contractAddress = undefined;
            }
            if (contractAddress !== nameContract.contractAddress) {
              return {
                statusCode: 200,
                headers: CORS_HEADERS,
                body: JSON.stringify(
                  {
                    success: false,
                    error:
                      "Invalid contract address, should be " +
                      nameContract.contractAddress,
                  },
                  null,
                  2
                ),
              };
            }
          }

          const isSyncAllowed =
            (data.developer === "@staketab" && data.repo === "nameservice") ||
            (data.developer === "DFST" && data.repo === "dex-agent");
          if (data.mode === "sync" && !isSyncAllowed) {
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: JSON.stringify(
                {
                  success: false,
                  error: "Invalid mode, should be async",
                },
                null,
                2
              ),
            };
          }

          const result = await createExecuteJob({
            command: "execute",
            data: {
              id,
              developer: data.developer,
              repo: data.repo,
              task: data.task,
              taskId: data.taskId,
              transactions: data.transactions,
              args: data.args,
              userId: data.userId,
              metadata: data.metadata,
              mode: data.mode,
              chain,
            },
          });
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: JSON.stringify(result, null, 2),
          };
        }

        case "sendTransactions": {
          const { developer, repo, transactions } = data;
          if (
            !isValidDeveloper(developer) ||
            !isValidRepo(repo) ||
            !Array.isArray(transactions) ||
            transactions.length > 1000
          ) {
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: JSON.stringify(
                { success: false, error: "error: invalid sendTransactions params" },
                null,
                2
              ),
            };
          }
          const workersTable = new Workers(process.env.WORKERS_TABLE!);
          const existingWorker = await workersTable.get({ developer, repo });
          if (!existingWorker) {
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: JSON.stringify({ success: false }, null, 2),
            };
          }
          const result = await CloudWorker.addTransactions({
            id,
            developer,
            repo,
            transactions,
          });
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: JSON.stringify(
              result === undefined ? { success: false } : result,
              null,
              2
            ),
          };
        }

        case "jobResult": {
          const { jobId, includeLogs } = data;
          if (!isValidSafeId(jobId)) {
            console.error("No or invalid jobId");
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: "error: No jobId",
            };
          }
          try {
            await finalizeStaleStartedWorkerJob({ id, jobId });
          } catch (finalizeErr: any) {
            console.error("jobResult: finalizeStaleStartedWorkerJob error", {
              id,
              jobId,
              error: finalizeErr?.message ?? String(finalizeErr),
            });
          }
          const sequencer = new Sequencer({
            jobsTable: process.env.JOBS_TABLE!,
            stepsTable: process.env.STEPS_TABLE!,
            proofsTable: process.env.PROOFS_TABLE!,
            id,
            jobId,
          });
          const jobResult = await sequencer.getJobStatus(includeLogs ?? false);
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: JSON.stringify(jobResult, null, 2) ?? "error",
          };
        }

        case "presignedUrl": {
          const { developer, repo, args: version } = data;
          if (
            developer === undefined ||
            repo === undefined ||
            version === undefined
          ) {
            console.error("No developer or repo or version");
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: "error: No developer or repo or version",
            };
          }
          if (
            !isValidDeveloper(developer) ||
            !isValidRepo(repo) ||
            !isValidVersion(version)
          ) {
            console.error("presignedUrl: invalid developer, repo, or version", {
              developer,
              repo,
              version,
            });
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: "error: invalid developer, repo, or version",
            };
          }
          const workersTable = new Workers(process.env.WORKERS_TABLE!);
          if (
            await isDeveloperNamespaceOwnedByOther({
              developer,
              id,
              workersTable,
            })
          ) {
            console.error(
              "presignedUrl: developer namespace belongs to another owner",
              { developer, repo, id }
            );
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: "error: Developer namespace belongs to another owner",
            };
          }
          const existingWorker = await workersTable.get({ developer, repo });
          if (
            existingWorker !== undefined &&
            (existingWorker.protected === true || existingWorker.id !== id)
          ) {
            console.error(
              "presignedUrl: worker is protected or owned by another user",
              { developer, repo, id }
            );
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: "error: Worker already exists and is protected",
            };
          }
          const url = await getPresignedUrl({ developer, repo, version });
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: JSON.stringify({ url }, null, 2) ?? "error",
          };
        }

        default:
          console.error("Wrong command", { command });
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: "error: wrong command",
          };
      }
    }

    console.log("api: ok", { ip, command: body?.command, chain: body?.chain });

    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: "ok",
    };
  } catch (error: any) {
    console.error("api catch", error?.toString?.() ?? String(error));
    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body: "error",
    };
  }
};

const worker = async (event: any, context: Context) => {
  if (pendingVerifyContainerExit) {
    // Only a repeated verifyCompile may end the container: its caller sends it again.
    // Any other event would be lost, because worker events are never repeated.
    if (event?.command === "verifyCompile") {
      console.warn(
        "[INTENTIONAL_CONTAINER_RECYCLE] Completing deferred container exit after verifyCompile busy response",
        { awsRequestId: context?.awsRequestId }
      );
      terminateContainerHard();
    }
    pendingVerifyContainerExit = false;
  }
  const envToken =
    event && typeof event.envToken === "string" && event.envToken.length > 0
      ? event.envToken
      : undefined;
  const lifecycleToken =
    event &&
    typeof event.lifecycleToken === "string" &&
    event.lifecycleToken.length > 0
      ? event.lifecycleToken
      : undefined;
  const brokerToken =
    event &&
    typeof event.brokerToken === "string" &&
    event.brokerToken.length > 0
      ? event.brokerToken
      : undefined;
  const rawHandoverCount = event?.handoverCount;
  const handoverCountValid =
    rawHandoverCount === undefined ||
    (typeof rawHandoverCount === "number" &&
      Number.isInteger(rawHandoverCount) &&
      rawHandoverCount >= 0 &&
      rawHandoverCount <= MAX_WORKER_HANDOVERS);
  const handoverCount =
    rawHandoverCount === undefined
      ? 0
      : typeof rawHandoverCount === "number"
      ? rawHandoverCount
      : -1;
  if (event && typeof event === "object") {
    if ("envToken" in event) delete event.envToken;
    if ("lifecycleToken" in event) delete event.lifecycleToken;
    if ("brokerToken" in event) delete event.brokerToken;
    if ("handoverCount" in event) delete event.handoverCount;
    if ("workerEnv" in event) delete event.workerEnv;
  }

  let shouldRestart = false;
  let lifecycleStarted = false;
  let jobOutcomeOk: boolean | undefined;
  let watchdog: HardKillWatchdog | undefined;
  const logStream: LogStream = {
    logGroupName: context.logGroupName,
    logStreamName: context.logStreamName,
    awsRequestId: context.awsRequestId,
  };
  const {
    command,
    id,
    jobId,
    developer,
    repo,
    chain,
    transactions,
    version,
    task,
    taskId,
    userId,
    args,
    metadata,
    timeCreated,
  } = event ?? {};
  try {
    console.log("worker", {
      command,
      id,
      jobId,
      developer,
      repo,
      chain,
    });

    if (command === "verifyCompile") {
      if (!developer || !repo || !version || !chain) {
        return { ok: false, error: "error: invalid verifyCompile payload" };
      }
      const loadedAgent = getLoadedO1jsAgentKey();
      if (loadedAgent !== undefined || syncTaintedContainer) {
        const busyAgent = loadedAgent ?? "sync-tainted";
        pendingVerifyContainerExit = true;
        console.warn(
          "[INTENTIONAL_CONTAINER_RECYCLE] Refusing verifyCompile in container holding loaded o1js agent; ending container after response",
          {
            awsRequestId: context?.awsRequestId,
            developer,
            repo,
            version,
            loadedAgent: busyAgent,
          }
        );
        return {
          ok: false,
          busy: true,
          loadedAgent: busyAgent,
          error: "error: worker container holds a loaded o1js agent",
        };
      }
      return await runVerifyCompileOnWorker({
        developer,
        repo,
        version,
        chain,
        expectedPkgDigest: event?.expectedPkgDigest,
      });
    }

    if (command === "executeSync") {
      if (!id || !jobId || !developer || !repo || !chain) {
        return {
          success: false,
          error: "error: invalid executeSync payload",
          shouldCharge: false,
          logStream,
        };
      }
      if (
        typeof timeCreated === "number" &&
        Date.now() - timeCreated > MAX_JOB_AGE
      ) {
        return {
          success: false,
          error: "error: job is not active",
          shouldCharge: false,
          logStream,
        };
      }
      const syncJob: JobData = {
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
        txNumber: Array.isArray(transactions) ? transactions.length : 0,
        timeCreated:
          typeof timeCreated === "number" ? timeCreated : Date.now(),
        jobStatus: "started",
        logStreams: [logStream],
      };

      logContainerStateAtJobStart(0);
      // HIGH-1 + LOW-2: Isolate non-DFST (e.g. @staketab/nameservice) and cross-agent executeSync
      // in a 27s child process so warm parent containers are never poisoned and ESM/o1js caches never collide.
      const runInProcess =
        !syncTaintedContainer &&
        (await canRunExecuteSyncInProcess({ developer, repo }));
      if (!runInProcess) {
        const syncChildOutcome = await runExecuteSyncInChildProcess({
          developer,
          repo,
          job: syncJob,
          transactions: Array.isArray(transactions) ? transactions : [],
          envToken,
          brokerToken,
          logStream,
        });
        incrementContainerJobsRunCount();
        return syncChildOutcome;
      }

      // LOW-2: Arm 27s OS-thread watchdog even on warm in-process DFST executeSync
      watchdog = createHardKillWatchdog();
      watchdog.arm(EXECUTE_SYNC_CHILD_TIMEOUT_MS);
      const outcome = await executeSync({
        command: "executeSync",
        developer,
        repo,
        job: syncJob,
        transactions: Array.isArray(transactions) ? transactions : [],
        envToken,
        brokerToken,
      });
      incrementContainerJobsRunCount();
      if (outcome.ok) {
        if (outcome.mustRecycleContainer) {
          syncTaintedContainer = true;
        }
        return {
          success: true,
          result: outcome.result,
          shouldCharge: true,
          logStream,
        };
      }
      if (outcome.shouldRestart) {
        syncTaintedContainer = true;
      }
      return {
        success: false,
        error: outcome.error,
        shouldCharge: outcome.shouldCharge,
        logStream,
      };
    }

    if (command && id && jobId && developer && repo && chain) {
      if (command === "deploy" || command === "verify") {
        console.error(
          `worker: command '${command}' is not permitted on worker Lambda (must use deploy Lambda)`
        );
        return { statusCode: 200, body: "error: unsupported worker command" };
      }
      if (!lifecycleToken || !brokerToken || !handoverCountValid) {
        console.error(
          "worker: missing lifecycleToken/brokerToken or invalid handoverCount"
        );
        return { statusCode: 200, body: "error: unauthorized worker event" };
      }

      // Before starting the job, hand it over to another container if this one already holds
      // a different o1js agent (or a different version/deployment of the same o1js agent).
      if (command === "execute" || command === "task") {
        const handoverCheck = await checkWarmO1jsContainerHandover({
          developer,
          repo,
          handoverCount,
          forceIfO1js: syncTaintedContainer,
        });
        if (handoverCheck.shouldHandOver) {
          console.log("worker: requesting pre-start handover to fresh container", {
            id,
            jobId,
            developer,
            repo,
            chain,
            handoverCount,
            loadedAgent: handoverCheck.loadedAgentKey,
            incomingAgent: handoverCheck.incomingAgentKey,
          });
          const handoverRes = await callLambdaSync<{
            ok?: boolean;
            handedOver?: boolean;
            nextHandoverCount?: number;
            error?: string;
          }>(
            "sequencer",
            serializeSafeJson({
              task: "workerLifecycle",
              action: "handover",
              command,
              id,
              jobId,
              developer,
              repo,
              chain,
              handoverCount,
              lifecycleToken,
            }),
            15_000
          );
          if (handoverRes?.ok === true && handoverRes.handedOver === true) {
            console.warn(
              "[INTENTIONAL_CONTAINER_RECYCLE] Handed over job to another container before start; any SQS DLQ entry for this awsRequestId is expected",
              {
                awsRequestId: context?.awsRequestId,
                jobId,
                developer,
                repo,
                handoverCount,
                nextHandoverCount: handoverRes.nextHandoverCount,
                loadedAgent: handoverCheck.loadedAgentKey,
                incomingAgent: handoverCheck.incomingAgentKey,
              }
            );
            terminateContainerHard();
          }
          console.warn(
            "worker: pre-start handover declined or unanswered; running job in current container",
            {
              id,
              jobId,
              developer,
              repo,
              handoverCount,
              reason: handoverRes?.error ?? "no response",
            }
          );
        }
      }

      // Start job via trusted sequencer broker (reads & removes any S3 job.filename payload)
      const startRes = await callLambdaSync<{
        ok?: boolean;
        skip?: boolean;
        job?: JobData;
        transactions?: string[];
        error?: string;
      }>(
        "sequencer",
        serializeSafeJson({
          task: "workerLifecycle",
          action: "start",
          id,
          jobId,
          developer,
          repo,
          chain,
          handoverCount,
          lifecycleToken,
          logStream,
        }),
        15_000
      );
      if (!startRes?.ok || !startRes.job) {
        console.log("worker: skipping inactive/unauthorized job", {
          id,
          jobId,
          reason: startRes?.error,
        });
        return false;
      }
      lifecycleStarted = true;
      logContainerStateAtJobStart(handoverCount);

      // CRITICAL-4(b): Spawn isolated V8 watchdog thread BEFORE importing/running any untrusted agent code
      watchdog = createHardKillWatchdog();

      const job = startRes.job;
      const jobTransactions = Array.isArray(startRes.transactions)
        ? startRes.transactions
        : [];

      switch (command) {
        case "execute":
        case "task": {
          let execRes: {
            ok: boolean;
            result?: string;
            error?: string;
            shouldCharge: boolean;
            shouldRestart: boolean;
          };
          // R9 CRITICAL-2: Isolate ALL non-DFST async worker jobs in a Node 26 --permission --allow-worker
          // child process (zero --allow-child-process, zero write access to /mnt/efs/worker/** or DFST cache).
          if (developer !== "DFST") {
            const remainingMs =
              typeof context?.getRemainingTimeInMillis === "function"
                ? context.getRemainingTimeInMillis()
                : 870_000;
            const childRes = await runIsolatedChildCall<
              {
                command: string;
                developer: string;
                repo: string;
                id: string;
                jobId: string;
                job: JobData;
                transactions: string[];
                envToken?: string;
                brokerToken?: string;
              },
              {
                ok?: boolean;
                result?: string;
                error?: string;
                shouldCharge?: boolean;
                shouldRestart?: boolean;
              }
            >({
              developer,
              repo,
              entryModuleUrl: import.meta.url,
              exportFnName: "runAsyncExecuteForChild",
              payload: {
                command,
                developer,
                repo,
                id,
                jobId,
                job,
                transactions: jobTransactions,
                envToken,
                brokerToken,
              },
              timeoutMs: Math.max(10_000, remainingMs - 35_000),
            });
            if (!childRes.ok) {
              execRes = {
                ok: false,
                error: childRes.timedOut
                  ? "execute error: job timed out"
                  : childRes.error,
                shouldCharge: true,
                shouldRestart: false,
              };
            } else {
              execRes = {
                ok: Boolean(childRes.value?.ok),
                result:
                  typeof childRes.value?.result === "string"
                    ? childRes.value.result
                    : undefined,
                error:
                  typeof childRes.value?.error === "string"
                    ? childRes.value.error
                    : undefined,
                shouldCharge: childRes.value?.shouldCharge !== false,
                shouldRestart: false,
              };
            }
            shouldRestart = syncTaintedContainer;
          } else {
            execRes = await execute({
              command,
              developer,
              repo,
              id,
              jobId,
              job,
              transactions: jobTransactions,
              envToken,
              brokerToken,
            });
            shouldRestart = execRes.shouldRestart || syncTaintedContainer;
          }
          incrementContainerJobsRunCount();
          jobOutcomeOk = execRes.ok;
          // Arm OS-thread watchdog before calling sequencer finish
          watchdog.arm(22_000);
          await callLambdaSync(
            "sequencer",
            serializeSafeJson({
              task: "workerLifecycle",
              action: "finish",
              id,
              jobId,
              developer,
              repo,
              chain,
              handoverCount,
              lifecycleToken,
              ok: execRes.ok,
              result: execRes.result,
              error: execRes.error,
              shouldCharge: execRes.shouldCharge,
            }),
            20_000
          );
          if (!execRes.ok) {
            console.error("worker: execute finished with failure");
          }
          break;
        }

        default: {
          console.error("worker: unknown command", { command });
          watchdog.arm(22_000);
          await callLambdaSync(
            "sequencer",
            serializeSafeJson({
              task: "workerLifecycle",
              action: "finish",
              id,
              jobId,
              developer,
              repo,
              chain,
              handoverCount,
              lifecycleToken,
              ok: false,
              error: "worker: unknown command",
              shouldCharge: false,
            }),
            15_000
          );
        }
      }
    } else console.error("worker: Wrong event format");

    return {
      statusCode: 200,
      body: "ok",
    };
  } catch (error: any) {
    console.error("worker: catch", error?.toString?.() ?? String(error));
    if (command === "executeSync") {
      syncTaintedContainer = true;
      return {
        success: false,
        error: "error: worker sync error",
        shouldCharge: true,
        logStream,
      };
    }
    if (
      lifecycleStarted &&
      id &&
      jobId &&
      developer &&
      repo &&
      chain &&
      lifecycleToken
    ) {
      watchdog?.arm(22_000);
      await callLambdaSync(
        "sequencer",
        serializeSafeJson({
          task: "workerLifecycle",
          action: "finish",
          id,
          jobId,
          developer,
          repo,
          chain,
          handoverCount,
          lifecycleToken,
          ok: false,
          error: "worker: catch error",
          shouldCharge: false,
        }),
        15_000
      );
    }
    shouldRestart = true;
    return {
      statusCode: 200,
      body: "error: worker run error",
    };
  } finally {
    if (
      shouldRestart &&
      command !== "executeSync" &&
      command !== "verifyCompile"
    ) {
      // P5 + CRITICAL-5 + Q6: Mark intentional post-completion recycle in logs before hard exit
      console.warn(
        "[INTENTIONAL_CONTAINER_RECYCLE] Recycling worker container after completed invocation; any SQS DLQ entry for this awsRequestId is expected",
        {
          awsRequestId: context?.awsRequestId,
          jobId,
          developer,
          repo,
          jobOutcomeOk,
        }
      );
      terminateContainerHard();
    } else {
      watchdog?.disarm();
    }
  }
};

export { worker, api, serializeSafeJson };
