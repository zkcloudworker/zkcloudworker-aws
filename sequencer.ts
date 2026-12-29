import type { Context } from "aws-lambda";
import { DeleteItemCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { marshall } from "@aws-sdk/util-dynamodb";
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  computeRecursiveStepsBilledMs,
  Sequencer,
} from "./src/api/sequencer.js";
import { LogStream, makeString, TaskData } from "@silvana-one/prover";
import { Jobs } from "./src/table/jobs.js";
import { Steps } from "./src/table/steps.js";
import { Proofs } from "./src/table/proofs.js";
import { Tasks } from "./src/table/tasks.js";
import { Transactions } from "./src/table/transactions.js";
import { Deployers } from "./src/table/deployers.js";
import { Workers } from "./src/table/workers.js";
import { KeyValue, saveSystemDataByKey } from "./src/table/kv.js";
import { charge, getBalance } from "./src/table/balance.js";
import {
  computeBrokerToken,
  computeChargeAuthToken,
  computeEnvCapabilityToken,
  computeNatsAuthToken,
  InternalJobData,
  serializeSafeJson,
  stripInternalJobFields,
  verifyAndExtractEnvTokenNonce,
  verifyBrokerToken,
  verifyJobAuthorization,
  verifySequencerInternalToken,
  WORKER_DEAD_JOB_TIMEOUT_MS,
} from "./src/api/job-auth.js";
import { MAX_WORKER_HANDOVERS } from "./src/api/worker.js";
import { callLambda } from "./src/lambda/lambda.js";
import { loadWorkerEnvForControlPlane } from "./src/storage/worker-env.js";
import { S3File } from "./src/storage/s3.js";
import { encrypt, decrypt } from "./src/storage/encrypt.js";
import { CloudWorker } from "./src/api/cloud.js";
import { createExecuteJob } from "./src/api/execute.js";
import { createRecursiveProofJob } from "./src/api/recursive.js";
import { getDeployer } from "./src/mina/deployers.js";
import { GASTANKS } from "./src/mina/gastanks.js";
import {
  initializeDynamoRateLimiter,
  rateLimit,
} from "./src/api/rate-limit.js";
import { chainName, isSupportedChain } from "./src/api/chain.js";
import { publishTransactionMetadata } from "./src/publish/transaction.js";
import { MAX_STEP_ATTEMPTS } from "./src/model/stepsData.js";
import {
  assertSafeJobPayloadKey,
  assertValidDeveloper,
  assertValidRepo,
  isValidDeveloper,
  isValidMinaPublicKey,
  isValidRepo,
  isValidSafeId,
  normalizeSafeRelativeS3Key,
} from "./src/storage/files.js";

const presignS3Client = new S3Client({
  requestChecksumCalculation: "WHEN_REQUIRED",
});

const MAX_BROKER_JOB_AGE_MS = 60 * 60 * 1000; // 60 minutes
const MAX_CHILD_JOBS_PER_PARENT = 16;
const MAX_SPAWN_DEPTH = 2;
const MAX_TASKS_PER_JOB = 16;
export const MAX_TASK_ATTEMPTS_LIMIT = 100;
const MAX_DEPLOYERS_PER_JOB = 2;
const MAX_START_PAYLOAD_S3_BYTES = 5 * 1024 * 1024;
const MAX_START_RESPONSE_BYTES = 5_500_000;
const GASTANK_PUBLIC_KEYS = new Set(GASTANKS.map((g) => g.publicKey));

async function clearActiveJobMarker(jobId: string): Promise<void> {
  if (!process.env.KV_TABLE) return;
  try {
    const kvTable = new KeyValue(process.env.KV_TABLE);
    await kvTable.remove({ repoId: "system", keyId: `activeJob:${jobId}` });
  } catch (err) {
    console.error("clearActiveJobMarker error:", { jobId, err });
  }
}

async function verifyActiveBrokerJob(params: {
  id: string;
  jobId: string;
  stepId?: string;
  developer: string;
  repo: string;
  chain: string;
  brokerToken: unknown;
  jobsTable: Jobs;
}): Promise<InternalJobData | undefined> {
  const { id, jobId, stepId, developer, repo, chain, brokerToken, jobsTable } =
    params;
  // CRITICAL-4 + CRITICAL-5: Every CloudWorker broker action MUST present a valid scope="cloud" brokerToken
  if (
    !verifyBrokerToken({
      scope: "cloud",
      token: brokerToken,
      id,
      jobId,
      stepId: stepId ?? "",
      developer,
      repo,
      chain,
    })
  ) {
    return undefined;
  }
  const job = await verifyJobAuthorization({ id, jobId, jobsTable });
  if (
    !job ||
    job.developer !== developer ||
    job.repo !== repo ||
    job.chain !== chain ||
    job.jobStatus !== "started" ||
    job.chargedAt !== undefined ||
    job.timeFinished !== undefined ||
    job.timeFailed !== undefined ||
    typeof job.timeCreated !== "number" ||
    Date.now() - job.timeCreated > MAX_BROKER_JOB_AGE_MS
  ) {
    return undefined;
  }
  return job;
}

const run = async (event: any, context: Context) => {
  try {
    const task = event?.task;
    console.log("sequencer run", {
      task,
      id: event?.id,
      jobId: event?.jobId ?? event?.parentJobId,
    });

    const jobsTableName = process.env.JOBS_TABLE!;
    const jobsTable = new Jobs(jobsTableName);

    // Brokered worker lifecycle (requires scope="worker-lifecycle" token bound to handoverCount)
    if (task === "workerLifecycle") {
      const {
        action,
        command,
        id,
        jobId,
        developer,
        repo,
        chain,
        lifecycleToken,
        logStream,
        ok,
        result,
        error,
        shouldCharge,
      } = event ?? {};
      const rawHandoverCount = event?.handoverCount;
      const handoverCount =
        rawHandoverCount === undefined ? 0 : rawHandoverCount;
      if (
        typeof id !== "string" ||
        !isValidSafeId(jobId) ||
        !isValidDeveloper(developer) ||
        !isValidRepo(repo) ||
        !isSupportedChain(chain) ||
        typeof handoverCount !== "number" ||
        !Number.isInteger(handoverCount) ||
        handoverCount < 0 ||
        handoverCount > MAX_WORKER_HANDOVERS ||
        !verifyBrokerToken({
          scope: "worker-lifecycle",
          token: lifecycleToken,
          id,
          jobId,
          stepId: "",
          handoverCount,
          developer,
          repo,
          chain,
        })
      ) {
        return { ok: false, error: "error: unauthorized workerLifecycle" };
      }

      const job = await verifyJobAuthorization({ id, jobId, jobsTable });
      if (!job || job.developer !== developer || job.repo !== repo || job.chain !== chain) {
        return { ok: false, error: "error: job not found" };
      }

      if (action === "handover") {
        if (command !== "execute" && command !== "task") {
          return { ok: false, error: "error: unsupported handover command" };
        }
        if (handoverCount >= MAX_WORKER_HANDOVERS) {
          return {
            ok: false,
            error: "error: maximum worker handovers reached",
          };
        }
        if (job.jobStatus !== "created") {
          return { ok: false, error: "job is not in created status" };
        }
        if (Date.now() - job.timeCreated > MAX_BROKER_JOB_AGE_MS) {
          return { ok: false, error: "job is too old" };
        }
        const cloudChain = chainName(chain);
        if (!cloudChain) {
          return { ok: false, error: "error: unsupported chain" };
        }
        const nextHandoverCount = handoverCount + 1;
        try {
          await jobsTable.client.send(
            new UpdateItemCommand({
              TableName: jobsTableName,
              Key: marshall({ id, jobId }),
              UpdateExpression: "SET #HC = :next",
              ConditionExpression:
                handoverCount === 0
                  ? "attribute_exists(id) AND attribute_exists(jobId) AND #S = :created AND attribute_not_exists(#WS) AND attribute_not_exists(timeStarted) AND attribute_not_exists(chargedAt) AND (attribute_not_exists(#HC) OR #HC = :expected)"
                  : "attribute_exists(id) AND attribute_exists(jobId) AND #S = :created AND attribute_not_exists(#WS) AND attribute_not_exists(timeStarted) AND attribute_not_exists(chargedAt) AND #HC = :expected",
              ExpressionAttributeNames: {
                "#S": "jobStatus",
                "#WS": "workerStartedAt",
                "#HC": "handoverCount",
              },
              ExpressionAttributeValues: marshall({
                ":created": "created",
                ":expected": handoverCount,
                ":next": nextHandoverCount,
              }),
            })
          );
        } catch (condErr: any) {
          if (condErr?.name === "ConditionalCheckFailedException") {
            return {
              ok: false,
              error: "job already started, handed over, or terminal",
            };
          }
          throw condErr;
        }

        const nextEnvToken = computeEnvCapabilityToken({
          id,
          jobId,
          developer,
          repo,
        });
        const nextLifecycleToken = computeBrokerToken({
          scope: "worker-lifecycle",
          id,
          jobId,
          stepId: "",
          handoverCount: nextHandoverCount,
          developer,
          repo,
          chain,
        });
        const nextBrokerToken = computeBrokerToken({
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
          serializeSafeJson({
            command,
            id,
            jobId,
            developer,
            repo,
            args: job.args,
            chain,
            handoverCount: nextHandoverCount,
            envToken: nextEnvToken,
            lifecycleToken: nextLifecycleToken,
            brokerToken: nextBrokerToken,
          })
        );
        if (!invoked) {
          // Roll back handoverCount so the calling container can fall back and run the job
          try {
            await jobsTable.client.send(
              new UpdateItemCommand({
                TableName: jobsTableName,
                Key: marshall({ id, jobId }),
                UpdateExpression: "SET #HC = :prev",
                ConditionExpression:
                  "attribute_exists(id) AND attribute_exists(jobId) AND #S = :created AND #HC = :next",
                ExpressionAttributeNames: {
                  "#S": "jobStatus",
                  "#HC": "handoverCount",
                },
                ExpressionAttributeValues: marshall({
                  ":created": "created",
                  ":prev": handoverCount,
                  ":next": nextHandoverCount,
                }),
              })
            );
          } catch (rollbackErr) {
            console.error("workerLifecycle handover rollback error:", {
              id,
              jobId,
              rollbackErr,
            });
          }
          return {
            ok: false,
            error: "error: failed to re-invoke worker Lambda",
          };
        }
        return {
          ok: true,
          handedOver: true,
          nextHandoverCount,
        };
      }

      if (action === "start") {
        if (job.jobStatus === "failed") {
          return { ok: false, skip: true, error: "job is failed" };
        }
        if (job.jobStatus === "finished" || job.jobStatus === "used") {
          return { ok: false, skip: true, error: "job is finished or used" };
        }
        if (Date.now() - job.timeCreated > MAX_BROKER_JOB_AGE_MS) {
          return { ok: false, skip: true, error: "job is too old" };
        }
        // Atomically claim created -> started once and require handoverCount parity
        const startTs = Date.now();
        try {
          await jobsTable.client.send(
            new UpdateItemCommand({
              TableName: jobsTableName,
              Key: marshall({ id, jobId }),
              UpdateExpression: "SET #WS = :now",
              ConditionExpression:
                handoverCount === 0
                  ? "attribute_exists(id) AND attribute_exists(jobId) AND #S = :created AND attribute_not_exists(#WS) AND attribute_not_exists(timeStarted) AND attribute_not_exists(chargedAt) AND (attribute_not_exists(#HC) OR #HC = :hc)"
                  : "attribute_exists(id) AND attribute_exists(jobId) AND #S = :created AND attribute_not_exists(#WS) AND attribute_not_exists(timeStarted) AND attribute_not_exists(chargedAt) AND #HC = :hc",
              ExpressionAttributeNames: {
                "#S": "jobStatus",
                "#WS": "workerStartedAt",
                "#HC": "handoverCount",
              },
              ExpressionAttributeValues: marshall({
                ":created": "created",
                ":now": startTs,
                ":hc": handoverCount,
              }),
            })
          );
        } catch (condErr: any) {
          if (condErr?.name === "ConditionalCheckFailedException") {
            return {
              ok: false,
              skip: true,
              error: "job already started, handed over, or terminal",
            };
          }
          throw condErr;
        }
        const streams: LogStream[] = logStream ? [logStream] : [];
        await jobsTable.updateStatus({
          id,
          jobId,
          status: "started",
          logStreams: streams,
        });
        await saveSystemDataByKey(
          `activeJob:${jobId}`,
          JSON.stringify({
            id,
            jobId,
            developer,
            repo,
            timeStarted: startTs,
            timeoutMs: WORKER_DEAD_JOB_TIMEOUT_MS,
            penaltyMs: 900_000,
            isRecursive: false,
          })
        );
        // R9 HIGH-2 + Q9: Read & size-check execute payload S3 object before removing so oversized
        // payloads fail cleanly without deleting the S3 object first.
        let transactions: string[] = [];
        let fileToRemove: S3File | undefined;
        if (job.filename !== undefined) {
          try {
            const safeKey = assertSafeJobPayloadKey(developer, job.filename);
            const file = new S3File(process.env.BUCKET!, safeKey);
            const payloadObj = await file.get();
            if (payloadObj?.Body === undefined) {
              throw new Error(`Error reading file ${safeKey} from S3`);
            }
            const streamToString = await payloadObj.Body.transformToString(
              "utf8"
            );
            if (streamToString === undefined) {
              throw new Error("Error: streamToString is undefined");
            }
            if (
              Buffer.byteLength(streamToString, "utf8") >
              MAX_START_PAYLOAD_S3_BYTES
            ) {
              throw new Error(
                "error: job transactions payload exceeds Lambda 6 MB response limit"
              );
            }
            const json = JSON.parse(streamToString.toString());
            transactions = Array.isArray(json.transactions)
              ? json.transactions
              : [];
            fileToRemove = file;
          } catch (payloadErr: any) {
            console.error("workerLifecycle start: failed to read S3 payload", {
              id,
              jobId,
              payloadErr,
            });
            const errMsg =
              typeof payloadErr?.message === "string" &&
              payloadErr.message.startsWith("error: job transactions payload")
                ? payloadErr.message
                : "error: failed to load job transactions";
            await jobsTable.updateStatus({
              id,
              jobId,
              status: "failed",
              result: errMsg,
              billedDuration: 0,
              maxAttempts: 1,
            });
            await clearActiveJobMarker(jobId);
            return {
              ok: false,
              error: errMsg,
            };
          }
        }
        const responseObj = {
          ok: true,
          job: stripInternalJobFields(job),
          transactions,
        };
        if (
          Buffer.byteLength(JSON.stringify(responseObj), "utf8") >
          MAX_START_RESPONSE_BYTES
        ) {
          const errMsg =
            "error: job transactions payload exceeds Lambda 6 MB response limit";
          console.error("workerLifecycle start: response exceeds limit", {
            id,
            jobId,
          });
          await jobsTable.updateStatus({
            id,
            jobId,
            status: "failed",
            result: errMsg,
            billedDuration: 0,
            maxAttempts: 1,
          });
          await clearActiveJobMarker(jobId);
          return {
            ok: false,
            error: errMsg,
          };
        }
        if (fileToRemove !== undefined) {
          await fileToRemove.remove();
        }
        return responseObj;
      }

      if (action === "finish") {
        if (job.jobStatus !== "started" || job.chargedAt !== undefined) {
          await clearActiveJobMarker(jobId);
          return { ok: false, error: "error: job is not active" };
        }
        const baseTs =
          typeof job.workerStartedAt === "number" &&
          Number.isFinite(job.workerStartedAt)
            ? job.workerStartedAt
            : typeof job.timeStarted === "number" &&
              Number.isFinite(job.timeStarted)
            ? job.timeStarted
            : job.timeCreated;
        const elapsedMs = Math.min(900_000, Math.max(1, Date.now() - baseTs));
        // CRITICAL-4: Server-side billing invariant — once sequencer loaded agent env for this job,
        // untrusted agent code ran, so ALWAYS bill regardless of client-supplied shouldCharge.
        const doCharge = Boolean(shouldCharge) || job.agentEnvLoaded === true;
        const finalBilled = doCharge ? elapsedMs : 0;

        if (ok === true && typeof result === "string") {
          await jobsTable.updateStatus({
            id,
            jobId,
            status: "finished",
            result,
            billedDuration: finalBilled,
            maxAttempts: 1,
          });
        } else {
          await jobsTable.updateStatus({
            id,
            jobId,
            status: "failed",
            result:
              typeof error === "string" && error.length > 0
                ? error
                : "execute error",
            billedDuration: finalBilled,
            maxAttempts: 1,
          });
        }
        await clearActiveJobMarker(jobId);

        if (doCharge && finalBilled > 0) {
          await charge({
            id,
            billedDuration: finalBilled,
            jobId,
            chargeAuthToken: computeChargeAuthToken({
              id,
              jobId,
              billedDuration: finalBilled,
              isRecursive: false,
            }),
            isRecursive: false,
          });
        }
        return { ok: true };
      }
      return { ok: false, error: "error: unsupported workerLifecycle action" };
    }

    // CRITICAL-4 + CRITICAL-5: Brokered step lifecycle bound strictly to scope="step-lifecycle" & stepId
    if (task === "stepLifecycle") {
      const {
        action,
        id,
        jobId,
        stepId,
        developer,
        repo,
        chain,
        lifecycleToken,
        logStreams,
        ok,
        result,
        error,
      } = event ?? {};
      if (
        typeof id !== "string" ||
        !isValidSafeId(jobId) ||
        typeof stepId !== "string" ||
        stepId.length === 0 ||
        !isValidDeveloper(developer) ||
        !isValidRepo(repo) ||
        !isSupportedChain(chain) ||
        !verifyBrokerToken({
          scope: "step-lifecycle",
          token: lifecycleToken,
          id,
          jobId,
          stepId,
          developer,
          repo,
          chain,
        })
      ) {
        return { ok: false, error: "error: unauthorized stepLifecycle" };
      }

      const stepsTable = new Steps(process.env.STEPS_TABLE!);
      const stepRecord = await stepsTable.get({ jobId, stepId });
      if (
        !stepRecord ||
        stepRecord.id !== id ||
        stepRecord.developer !== developer ||
        stepRecord.repo !== repo
      ) {
        return { ok: false, error: "error: step not found" };
      }
      const safeLogStreams: LogStream[] = Array.isArray(logStreams)
        ? logStreams
        : [];

      if (action === "start") {
        // CRITICAL-4(a): Refuse starting sibling steps if the parent job is no longer active or already failed
        const parentJob = await verifyJobAuthorization({
          id,
          jobId,
          jobsTable,
        });
        if (
          !parentJob ||
          parentJob.jobStatus !== "started" ||
          parentJob.chargedAt !== undefined ||
          parentJob.stepFailedAt !== undefined
        ) {
          return { ok: false, error: "job is not active" };
        }
        // Prevent replaying stepLifecycle start to reset timeStarted
        if (stepRecord.stepStatus !== "created") {
          return { ok: false, error: "step already started or terminal" };
        }
        if (stepRecord.attempts > MAX_STEP_ATTEMPTS) {
          await stepsTable.updateStatus({
            jobId,
            stepId,
            status: "failed",
            logStreams: safeLogStreams,
          });
          return { ok: false, maxAttemptsReached: true };
        }
        const updatedStep = await stepsTable.updateStatus({
          jobId,
          stepId,
          status: "started",
          attempts: stepRecord.attempts + 1,
          logStreams: safeLogStreams,
          requiredStatus: "created",
        });
        if (!updatedStep || updatedStep.stepStatus !== "started") {
          return { ok: false, error: "step start transition rejected" };
        }
        return { ok: true };
      }

      if (action === "finish") {
        // MEDIUM-2: Require step to be actively "started" on BOTH success and failure transitions
        if (stepRecord.stepStatus !== "started") {
          return { ok: false, error: "step is not active" };
        }
        if (ok === true && typeof result === "string") {
          const finishedStep = await stepsTable.updateStatus({
            jobId,
            stepId,
            status: "finished",
            result,
            requiredStatus: "started",
          });
          if (!finishedStep || finishedStep.stepStatus !== "finished") {
            return { ok: false, error: "step finish transition rejected" };
          }
          const proofsTable = new Proofs(process.env.PROOFS_TABLE!);
          await proofsTable.create({ jobId, stepId });
          return { ok: true };
        }
        // LOW-1 + MEDIUM-2: Ignore caller-supplied logStreams and enforce started -> failed transition
        const failedStep = await stepsTable.updateStatus({
          jobId,
          stepId,
          status: "failed",
          requiredStatus: "started",
        });
        if (!failedStep || failedStep.stepStatus !== "failed") {
          return { ok: false, error: "step failure transition rejected" };
        }

        // CRITICAL-4(a) + CRITICAL-5: Bill accumulated/elapsed compute + full MAX_STEP_BILL_MS for in-flight
        // sibling steps when agent code ran (agentEnvLoaded === true); keep 0-cost refusal when pre-flight failed.
        const job = await verifyJobAuthorization({ id, jobId, jobsTable });
        if (job && job.jobStatus === "started" && job.chargedAt === undefined) {
          // Guard with atomic lock so concurrent failing steps finalize and bill at most once
          let claimedFail = false;
          try {
            await jobsTable.client.send(
              new UpdateItemCommand({
                TableName: jobsTableName,
                Key: marshall({ id, jobId }),
                UpdateExpression: "SET #SF = :now",
                ConditionExpression:
                  "attribute_exists(id) AND attribute_exists(jobId) AND #S = :started AND attribute_not_exists(#SF) AND attribute_not_exists(chargedAt)",
                ExpressionAttributeNames: {
                  "#S": "jobStatus",
                  "#SF": "stepFailedAt",
                },
                ExpressionAttributeValues: marshall({
                  ":started": "started",
                  ":now": Date.now(),
                }),
              })
            );
            claimedFail = true;
          } catch (condErr: any) {
            if (condErr?.name !== "ConditionalCheckFailedException") {
              throw condErr;
            }
          }
          if (claimedFail) {
            const billedDuration =
              job.agentEnvLoaded === true
                ? await computeRecursiveStepsBilledMs({
                    jobId,
                    stepsTable,
                    fallbackTxNumber: job.txNumber,
                    forFailureOrTimeout: true,
                  })
                : 0;
            await jobsTable.updateStatus({
              id,
              jobId,
              status: "failed",
              result:
                typeof error === "string" && error.length > 0
                  ? error
                  : "step error",
              billedDuration,
              maxAttempts: 1,
            });
            await clearActiveJobMarker(jobId);
            if (billedDuration > 0) {
              await charge({
                id,
                billedDuration,
                jobId,
                chargeAuthToken: computeChargeAuthToken({
                  id,
                  jobId,
                  billedDuration,
                  isRecursive: true,
                }),
                isRecursive: true,
              });
            }
          }
        } else {
          await clearActiveJobMarker(jobId);
        }
        return { ok: true };
      }
      return { ok: false, error: "error: unsupported stepLifecycle action" };
    }

    // C3: Brokered deploy/verify billing (authenticated with scope="deploy" & stepId="deploy")
    if (task === "billDeployJob") {
      const { id, jobId, developer, repo, chain, billedDuration, brokerToken } =
        event ?? {};
      if (
        typeof id !== "string" ||
        !isValidSafeId(jobId) ||
        !isValidDeveloper(developer) ||
        !isValidRepo(repo) ||
        !isSupportedChain(chain) ||
        typeof billedDuration !== "number" ||
        !Number.isFinite(billedDuration) ||
        billedDuration <= 0 ||
        !verifyBrokerToken({
          scope: "deploy",
          token: brokerToken,
          id,
          jobId,
          stepId: "deploy",
          developer,
          repo,
          chain,
        })
      ) {
        return { ok: false, error: "error: unauthorized billDeployJob" };
      }
      const rounded = Math.min(900_000, Math.max(1, Math.ceil(billedDuration)));
      await charge({
        id,
        billedDuration: rounded,
        jobId,
        chargeAuthToken: computeChargeAuthToken({
          id,
          jobId,
          billedDuration: rounded,
          isRecursive: false,
        }),
        isRecursive: false,
      });
      return { ok: true };
    }

    if (task === "getWorkerEnv") {
      const { id, jobId, developer, repo, envToken } = event ?? {};
      if (
        typeof id !== "string" ||
        !isValidSafeId(jobId) ||
        !isValidDeveloper(developer) ||
        !isValidRepo(repo)
      ) {
        return { ok: false, error: "error: unauthorized settings request" };
      }

      const tokenCheck = verifyAndExtractEnvTokenNonce({
        token: envToken,
        id,
        jobId,
        developer,
        repo,
      });
      if (!tokenCheck.valid) {
        console.error(
          "sequencer getWorkerEnv: invalid or expired capability token",
          { id, jobId, developer, repo }
        );
        return { ok: false, error: "error: unauthorized settings request" };
      }

      const activeJob = await verifyJobAuthorization({ id, jobId, jobsTable });
      if (
        !activeJob ||
        activeJob.developer !== developer ||
        activeJob.repo !== repo ||
        activeJob.jobStatus !== "started" ||
        activeJob.chargedAt !== undefined ||
        activeJob.timeFinished !== undefined ||
        activeJob.timeFailed !== undefined ||
        typeof activeJob.timeCreated !== "number" ||
        Date.now() - activeJob.timeCreated > MAX_BROKER_JOB_AGE_MS
      ) {
        console.error("sequencer getWorkerEnv: inactive or mismatched job", {
          id,
          jobId,
          developer,
          repo,
        });
        return {
          ok: false,
          error: `error: job ${jobId} is not active for ${developer}/${repo}`,
        };
      }

      // M3: Atomically consume the single-use envToken nonce so DLQ/replayed tokens can never be redeemed twice
      try {
        await jobsTable.client.send(
          new UpdateItemCommand({
            TableName: jobsTableName,
            Key: marshall({ id, jobId }),
            UpdateExpression: "ADD #USED :nonceSet",
            ConditionExpression:
              "attribute_exists(id) AND attribute_exists(jobId) AND #S = :started AND attribute_not_exists(chargedAt) AND (attribute_not_exists(#USED) OR NOT contains(#USED, :nonce))",
            ExpressionAttributeNames: {
              "#S": "jobStatus",
              "#USED": "usedEnvNonces",
            },
            ExpressionAttributeValues: {
              ":started": { S: "started" },
              ":nonce": { S: tokenCheck.nonce },
              ":nonceSet": { SS: [tokenCheck.nonce] },
            },
          })
        );
      } catch (condErr: any) {
        if (condErr?.name === "ConditionalCheckFailedException") {
          console.error("sequencer getWorkerEnv: replayed envToken nonce", {
            id,
            jobId,
            developer,
            repo,
          });
          return {
            ok: false,
            error: "error: settings capability token already used",
          };
        }
        throw condErr;
      }

      const envResult = await loadWorkerEnvForControlPlane({ developer, repo });
      // CRITICAL-4 + H4: Record agentEnvLoaded = true on JOBS_TABLE ONLY when env load succeeds
      // (so P2/P6 pre-flight refusals stay 0-cost, while any post-env untrusted execution is ALWAYS billed)
      if (envResult.ok) {
        await jobsTable.client.send(
          new UpdateItemCommand({
            TableName: jobsTableName,
            Key: marshall({ id, jobId }),
            UpdateExpression: "SET #EL = :true",
            ExpressionAttributeNames: { "#EL": "agentEnvLoaded" },
            ExpressionAttributeValues: marshall({ ":true": true }),
          })
        );
        if (process.env.WORKERS_TABLE) {
          try {
            const workersTable = new Workers(process.env.WORKERS_TABLE);
            await workersTable.timeUsed({ developer, repo });
          } catch (timeUsedErr) {
            console.error("sequencer getWorkerEnv: timeUsed update failed", {
              developer,
              repo,
              timeUsedErr,
            });
          }
        }
      }
      return envResult;
    }

    // HIGH-4: Brokered worker/step NATS publishing (workers have ZERO direct nats Lambda invoke IAM)
    if (task === "publishCloudTxsNats") {
      const {
        id,
        jobId,
        stepId,
        developer,
        repo,
        chain,
        txs,
        brokerToken,
      } = event ?? {};
      if (
        typeof id !== "string" ||
        !isValidSafeId(jobId) ||
        !isValidDeveloper(developer) ||
        !isValidRepo(repo) ||
        !isSupportedChain(chain) ||
        !Array.isArray(txs) ||
        txs.length > 1000
      ) {
        return { ok: false, error: "error: invalid publishCloudTxsNats params" };
      }
      const activeJob = await verifyActiveBrokerJob({
        id,
        jobId,
        stepId: typeof stepId === "string" ? stepId : "",
        developer,
        repo,
        chain,
        brokerToken,
        jobsTable,
      });
      if (!activeJob) {
        return { ok: false, error: "error: unauthorized publishCloudTxsNats" };
      }
      const natsAuthToken = computeNatsAuthToken({
        id,
        developer,
        repo,
        jobId,
      });
      await callLambda(
        "nats",
        JSON.stringify({
          txs,
          developer,
          repo,
          id,
          jobId,
          natsAuthToken,
        })
      );
      return { ok: true };
    }

    // CRITICAL-5: Brokered CloudWorker.jobResult() scoped strictly to authenticated caller id
    if (task === "getJobResult") {
      const {
        id,
        jobId,
        stepId,
        developer,
        repo,
        chain,
        targetJobId,
        brokerToken,
      } = event ?? {};
      if (
        typeof id !== "string" ||
        !isValidSafeId(jobId) ||
        !isValidSafeId(targetJobId) ||
        !isValidDeveloper(developer) ||
        !isValidRepo(repo) ||
        !isSupportedChain(chain)
      ) {
        return { ok: false };
      }
      const activeJob = await verifyActiveBrokerJob({
        id,
        jobId,
        stepId: typeof stepId === "string" ? stepId : "",
        developer,
        repo,
        chain,
        brokerToken,
        jobsTable,
      });
      if (!activeJob) return { ok: false };
      const seq = new Sequencer({
        jobsTable: jobsTableName,
        stepsTable: process.env.STEPS_TABLE!,
        proofsTable: process.env.PROOFS_TABLE!,
        id,
        jobId: targetJobId,
      });
      const targetJob = await seq.getJobStatus(false);
      return { ok: true, job: targetJob };
    }

    // HIGH-1: Brokered publishTransactionMetadata so workers have ZERO VERIFICATION_BUCKET write access
    if (task === "publishTxMetadata") {
      const {
        id,
        jobId,
        stepId,
        developer,
        repo,
        chain,
        txId,
        metadata,
        brokerToken,
      } = event ?? {};
      if (
        typeof id !== "string" ||
        !isValidSafeId(jobId) ||
        !isValidSafeId(txId) ||
        !isValidDeveloper(developer) ||
        !isValidRepo(repo) ||
        !isSupportedChain(chain) ||
        !metadata ||
        typeof metadata !== "object"
      ) {
        return { ok: false, error: "error: invalid publishTxMetadata params" };
      }
      const activeJob = await verifyActiveBrokerJob({
        id,
        jobId,
        stepId: typeof stepId === "string" ? stepId : "",
        developer,
        repo,
        chain,
        brokerToken,
        jobsTable,
      });
      if (!activeJob) {
        return { ok: false, error: "error: unauthorized publishTxMetadata" };
      }
      await publishTransactionMetadata({
        chain,
        txId,
        metadata,
        developer,
        repo,
        id,
        jobId,
      });
      return { ok: true };
    }

    // R9 HIGH-2: Brokered tenant-scoped KV_TABLE access (workers/steps have ZERO direct KV_TABLE IAM)
    if (task === "cloudKv") {
      const {
        action,
        id,
        jobId,
        stepId,
        developer,
        repo,
        chain,
        key,
        data,
        brokerToken,
      } = event ?? {};
      if (
        typeof id !== "string" ||
        !isValidSafeId(jobId) ||
        !isValidDeveloper(developer) ||
        !isValidRepo(repo) ||
        !isSupportedChain(chain) ||
        typeof key !== "string" ||
        key.length === 0 ||
        key.length > 1024
      ) {
        return { ok: false, error: "error: invalid cloudKv params" };
      }
      const activeJob = await verifyActiveBrokerJob({
        id,
        jobId,
        stepId: typeof stepId === "string" ? stepId : "",
        developer,
        repo,
        chain,
        brokerToken,
        jobsTable,
      });
      if (!activeJob) {
        return { ok: false, error: "error: unauthorized cloudKv" };
      }
      const kvTable = new KeyValue(process.env.KV_TABLE!);
      const repoId = `${id}:${developer}:${repo}`;
      if (action === "get") {
        const res = await kvTable.get({ repoId, keyId: key }, true);
        return { ok: true, value: res?.valueJSON };
      }
      if (action === "save") {
        if (typeof data === "string") {
          await kvTable.create({ repoId, keyId: key, valueJSON: data });
          return { ok: true };
        }
        if (data === undefined || data === null) {
          await kvTable.remove({ repoId, keyId: key }, true);
          return { ok: true };
        }
        return { ok: false, error: "error: invalid cloudKv data" };
      }
      return { ok: false, error: "error: unsupported cloudKv action" };
    }

    // R9 HIGH-2: Brokered tenant-scoped TRANSACTIONS_TABLE + NATS access (workers/steps have ZERO direct TRANSACTIONS_TABLE IAM)
    if (task === "cloudTransactions") {
      const {
        action,
        id,
        jobId,
        stepId,
        developer,
        repo,
        chain,
        transactions,
        txId,
        brokerToken,
      } = event ?? {};
      if (
        typeof id !== "string" ||
        !isValidSafeId(jobId) ||
        !isValidDeveloper(developer) ||
        !isValidRepo(repo) ||
        !isSupportedChain(chain)
      ) {
        return { ok: false, error: "error: invalid cloudTransactions params" };
      }
      const activeJob = await verifyActiveBrokerJob({
        id,
        jobId,
        stepId: typeof stepId === "string" ? stepId : "",
        developer,
        repo,
        chain,
        brokerToken,
        jobsTable,
      });
      if (!activeJob) {
        return { ok: false, error: "error: unauthorized cloudTransactions" };
      }
      const repoId = `${id}:${developer}:${repo}`;
      if (action === "send") {
        if (!Array.isArray(transactions) || transactions.length > 1000) {
          return { ok: false, error: "error: invalid transactions array" };
        }
        const txs = await CloudWorker.addTransactions({
          id,
          developer,
          repo,
          transactions,
          jobId,
        });
        return { ok: true, txs };
      }
      const transactionsTable = new Transactions(
        process.env.TRANSACTIONS_TABLE!
      );
      if (action === "delete") {
        if (typeof txId !== "string" || txId.length === 0 || txId.length > 256) {
          return { ok: false, error: "error: invalid txId" };
        }
        await transactionsTable.remove({ repoId, txId }, true);
        return { ok: true };
      }
      if (action === "get") {
        const results = await transactionsTable.queryData(
          "repoId = :id",
          {
            ":id": repoId,
          },
          "",
          undefined,
          true
        );
        const sorted = Array.isArray(results) ? [...results] : [];
        sorted.sort((a, b) => a.timeReceived - b.timeReceived);
        const txs = sorted.map((r) => ({
          txId: r.txId,
          transaction: r.transaction,
          timeReceived: r.timeReceived,
          status: r.status,
        }));
        return { ok: true, txs };
      }
      return { ok: false, error: "error: unsupported cloudTransactions action" };
    }

    // R9 HIGH-2: Brokered tenant-scoped S3 presigned URLs for saveFile/loadFile (workers/steps have ZERO direct BUCKET IAM)
    if (task === "cloudFiles") {
      const {
        action,
        id,
        jobId,
        stepId,
        developer,
        repo,
        chain,
        filename,
        brokerToken,
      } = event ?? {};
      if (
        typeof id !== "string" ||
        !isValidSafeId(jobId) ||
        !isValidDeveloper(developer) ||
        !isValidRepo(repo) ||
        !isSupportedChain(chain) ||
        typeof filename !== "string" ||
        filename.length === 0 ||
        Buffer.byteLength(filename, "utf8") > 1024
      ) {
        return { ok: false, error: "error: invalid cloudFiles params" };
      }
      const activeJob = await verifyActiveBrokerJob({
        id,
        jobId,
        stepId: typeof stepId === "string" ? stepId : "",
        developer,
        repo,
        chain,
        brokerToken,
        jobsTable,
      });
      if (!activeJob) {
        return { ok: false, error: "error: unauthorized cloudFiles" };
      }
      let s3Key: string;
      try {
        const safeDeveloper = assertValidDeveloper(developer);
        const safeRepo = assertValidRepo(repo);
        const safeFilename = normalizeSafeRelativeS3Key(filename);
        s3Key = `${safeDeveloper}/${safeRepo}/${safeFilename}`;
        if (Buffer.byteLength(s3Key, "utf8") > 1024) {
          throw new Error("S3 key exceeds 1024 UTF-8 bytes");
        }
      } catch {
        return { ok: false, error: "error: invalid filename" };
      }
      const bucket = process.env.BUCKET!;
      if (action === "putUrl") {
        const url = await getSignedUrl(
          presignS3Client,
          new PutObjectCommand({ Bucket: bucket, Key: s3Key }),
          { expiresIn: 60 }
        );
        return { ok: true, url };
      }
      if (action === "getUrl") {
        const meta = await new S3File(bucket, s3Key).metadataStrict();
        if (!meta) {
          return { ok: true, exists: false };
        }
        const url = await getSignedUrl(
          presignS3Client,
          new GetObjectCommand({ Bucket: bucket, Key: s3Key }),
          { expiresIn: 60 }
        );
        return { ok: true, exists: true, url };
      }
      return { ok: false, error: "error: unsupported cloudFiles action" };
    }

    // R9 HIGH-2: Brokered tenant-bound KMS encrypt/decrypt (workers/steps have ZERO direct KMS IAM)
    if (task === "cloudCrypto") {
      const {
        action,
        id,
        jobId,
        stepId,
        developer,
        repo,
        chain,
        data,
        context: cryptoContext,
        keyId,
        brokerToken,
      } = event ?? {};
      if (
        typeof id !== "string" ||
        !isValidSafeId(jobId) ||
        !isValidDeveloper(developer) ||
        !isValidRepo(repo) ||
        !isSupportedChain(chain) ||
        typeof cryptoContext !== "string" ||
        cryptoContext.trim().length === 0 ||
        cryptoContext.length > 256 ||
        cryptoContext.trim().toLowerCase() === "worker-env" ||
        typeof data !== "string" ||
        data.length > 2 * 1024 * 1024 ||
        (keyId !== undefined &&
          keyId !== "" &&
          keyId !== process.env.AWS_KMS_ENCRYPTION_KEY_ID)
      ) {
        return { ok: false, error: "error: invalid cloudCrypto params" };
      }
      const activeJob = await verifyActiveBrokerJob({
        id,
        jobId,
        stepId: typeof stepId === "string" ? stepId : "",
        developer,
        repo,
        chain,
        brokerToken,
        jobsTable,
      });
      if (!activeJob) {
        return { ok: false, error: "error: unauthorized cloudCrypto" };
      }
      if (action === "encrypt") {
        const value = await encrypt({
          data,
          context: cryptoContext,
          developer,
          repo,
          id,
        });
        return { ok: true, value };
      }
      if (action === "decrypt") {
        const value = await decrypt({
          data,
          context: cryptoContext,
          developer,
          repo,
          id,
        });
        return { ok: true, value };
      }
      return { ok: false, error: "error: unsupported cloudCrypto action" };
    }

    if (task === "spawnChildJob") {
      const {
        kind,
        id,
        parentJobId,
        stepId,
        developer,
        repo,
        transactions,
        jobTask,
        args,
        metadata,
        userId,
        chain,
        webhook,
        brokerToken,
      } = event ?? {};
      if (
        typeof id !== "string" ||
        !isValidSafeId(parentJobId) ||
        !isValidDeveloper(developer) ||
        !isValidRepo(repo) ||
        !isSupportedChain(chain)
      ) {
        return { success: false, error: "error: invalid child job params" };
      }
      const parentJob = await verifyActiveBrokerJob({
        id,
        jobId: parentJobId,
        stepId: typeof stepId === "string" ? stepId : "",
        developer,
        repo,
        chain,
        brokerToken,
        jobsTable,
      });
      if (!parentJob) {
        return {
          success: false,
          error: "error: unauthorized parent job",
        };
      }
      // CRITICAL-5: Cap recursive child spawn depth to prevent 16^N fork bombs
      const parentDepth =
        typeof parentJob.spawnDepth === "number" &&
        Number.isFinite(parentJob.spawnDepth)
          ? parentJob.spawnDepth
          : 0;
      if (parentDepth >= MAX_SPAWN_DEPTH) {
        return {
          success: false,
          error: "error: maximum child job nesting depth exceeded",
        };
      }

      const balance = await getBalance(id);
      if (balance <= 0) {
        return {
          success: false,
          error: "Low balance for this JWT key, please topup",
        };
      }

      // M1: Bound child jobs per parentJobId atomically (protected attribute outside worker IAM)
      try {
        await jobsTable.client.send(
          new UpdateItemCommand({
            TableName: jobsTableName,
            Key: marshall({ id, jobId: parentJobId }),
            UpdateExpression: "SET #CC = if_not_exists(#CC, :zero) + :one",
            ConditionExpression:
              "attribute_exists(id) AND attribute_exists(jobId) AND (attribute_not_exists(#CC) OR #CC < :max)",
            ExpressionAttributeNames: { "#CC": "childJobsCount" },
            ExpressionAttributeValues: marshall({
              ":zero": 0,
              ":one": 1,
              ":max": MAX_CHILD_JOBS_PER_PARENT,
            }),
          })
        );
      } catch (condErr: any) {
        if (condErr?.name === "ConditionalCheckFailedException") {
          return {
            success: false,
            error: "error: maximum child jobs per parent job exceeded",
          };
        }
        throw condErr;
      }

      if (kind === "recursiveProof") {
        return await createRecursiveProofJob({
          id,
          developer,
          repo,
          transactions: Array.isArray(transactions) ? transactions : [],
          task: typeof jobTask === "string" ? jobTask : "recursiveProof",
          args: typeof args === "string" ? args : undefined,
          metadata: typeof metadata === "string" ? metadata : undefined,
          userId: typeof userId === "string" ? userId : undefined,
          chain,
          webhook: typeof webhook === "string" ? webhook : undefined,
          parentJobId,
          spawnDepth: parentDepth + 1,
        });
      }
      if (kind === "execute") {
        return await createExecuteJob({
          command: "execute",
          data: {
            id,
            developer,
            repo,
            transactions: Array.isArray(transactions) ? transactions : [],
            task: typeof jobTask === "string" ? jobTask : "execute",
            args: typeof args === "string" ? args : undefined,
            metadata: typeof metadata === "string" ? metadata : undefined,
            userId: typeof userId === "string" ? userId : undefined,
            chain,
            parentJobId,
            spawnDepth: parentDepth + 1,
          },
        });
      }
      return { success: false, error: "error: unsupported child job kind" };
    }

    if (task === "manageTask") {
      const {
        action,
        id,
        jobId,
        stepId,
        developer,
        repo,
        chain,
        taskData,
        taskId,
        brokerToken,
      } = event ?? {};
      if (
        typeof id !== "string" ||
        !isValidSafeId(jobId) ||
        !isValidDeveloper(developer) ||
        !isValidRepo(repo) ||
        !isSupportedChain(chain)
      ) {
        return { success: false, error: "error: invalid manageTask params" };
      }
      const activeJob = await verifyActiveBrokerJob({
        id,
        jobId,
        stepId: typeof stepId === "string" ? stepId : "",
        developer,
        repo,
        chain,
        brokerToken,
        jobsTable,
      });
      if (!activeJob) {
        return { success: false, error: "error: unauthorized task request" };
      }
      const tasksTableName = process.env.TASKS_TABLE!;
      const tasksTable = new Tasks(tasksTableName);
      if (action === "add") {
        if (!taskData || typeof taskData.task !== "string") {
          return { success: false, error: "error: invalid task payload" };
        }
        // M1: Bound tasks created per job atomically
        try {
          await jobsTable.client.send(
            new UpdateItemCommand({
              TableName: jobsTableName,
              Key: marshall({ id, jobId }),
              UpdateExpression: "SET #TC = if_not_exists(#TC, :zero) + :one",
              ConditionExpression:
                "attribute_exists(id) AND attribute_exists(jobId) AND (attribute_not_exists(#TC) OR #TC < :max)",
              ExpressionAttributeNames: { "#TC": "managedTasksCount" },
              ExpressionAttributeValues: marshall({
                ":zero": 0,
                ":one": 1,
                ":max": MAX_TASKS_PER_JOB,
              }),
            })
          );
        } catch (condErr: any) {
          if (condErr?.name === "ConditionalCheckFailedException") {
            return {
              success: false,
              error: "error: maximum scheduled tasks per job exceeded",
            };
          }
          throw condErr;
        }

        const timeCreated = Date.now();
        let maxAttempts = 5;
        if (
          typeof taskData.maxAttempts === "number" &&
          Number.isFinite(taskData.maxAttempts)
        ) {
          const floored = Math.floor(taskData.maxAttempts);
          maxAttempts = Math.min(
            Math.max(1, floored),
            MAX_TASK_ATTEMPTS_LIMIT
          );
          if (maxAttempts !== taskData.maxAttempts) {
            console.warn("sequencer manageTask: clamped maxAttempts", {
              id,
              jobId,
              developer,
              repo,
              requested: taskData.maxAttempts,
              maxAttempts,
            });
          }
        }
        const newTask: TaskData = {
          id,
          taskId: timeCreated.toString() + "." + makeString(32),
          timeCreated,
          developer,
          repo,
          task: taskData.task,
          userId:
            typeof taskData.userId === "string" ? taskData.userId : undefined,
          args: typeof taskData.args === "string" ? taskData.args : undefined,
          metadata:
            typeof taskData.metadata === "string"
              ? taskData.metadata
              : undefined,
          maxAttempts,
          attempts: 0,
          chain,
        };
        await tasksTable.create(newTask);
        return { success: true, taskId: newTask.taskId };
      }
      if (
        action === "delete" &&
        typeof taskId === "string" &&
        taskId.length > 0
      ) {
        // M1 + Q4: Enforce developer/repo ownership on task deletion while allowing idempotent delete
        // of already-expired/already-deleted tasks (e.g. nft-agent deleting oldTxId from KV).
        try {
          await tasksTable.client.send(
            new DeleteItemCommand({
              TableName: tasksTableName,
              Key: marshall({ id, taskId }),
              ConditionExpression:
                "attribute_not_exists(taskId) OR (developer = :d AND repo = :r)",
              ExpressionAttributeValues: marshall({
                ":d": developer,
                ":r": repo,
              }),
            })
          );
          return { success: true };
        } catch (condErr: any) {
          if (condErr?.name === "ConditionalCheckFailedException") {
            return { success: false, error: "error: unauthorized task delete" };
          }
          throw condErr;
        }
      }
      return { success: false, error: "error: invalid manageTask action" };
    }

    if (task === "deployer") {
      const {
        action,
        id,
        jobId,
        stepId,
        developer,
        repo,
        chain,
        publicKey,
        txsHashes,
        brokerToken,
      } = event ?? {};
      // H2 + CRITICAL-5: Restrict devnet faucet deployers strictly to authenticated mina:devnet jobs
      if (
        typeof id !== "string" ||
        !isValidSafeId(jobId) ||
        !isValidDeveloper(developer) ||
        !isValidRepo(repo) ||
        chain !== "mina:devnet"
      ) {
        return { ok: false };
      }
      const activeJob = await verifyActiveBrokerJob({
        id,
        jobId,
        stepId: typeof stepId === "string" ? stepId : "",
        developer,
        repo,
        chain: "mina:devnet",
        brokerToken,
        jobsTable,
      });
      if (!activeJob) {
        return { ok: false };
      }
      if (action === "get") {
        await initializeDynamoRateLimiter({
          name: "deployer",
          points: 10,
          duration: 60 * 60,
        });
        if (await rateLimit({ name: "deployer", key: id })) {
          console.error("sequencer deployer: rate limit exceeded", {
            id,
            jobId,
          });
          return { ok: false };
        }
        // H2: Enforce max leases per job atomically before drawing a faucet key
        try {
          await jobsTable.client.send(
            new UpdateItemCommand({
              TableName: jobsTableName,
              Key: marshall({ id, jobId }),
              UpdateExpression: "SET #DC = if_not_exists(#DC, :zero) + :one",
              ConditionExpression:
                "attribute_exists(id) AND attribute_exists(jobId) AND (attribute_not_exists(#DC) OR #DC < :max)",
              ExpressionAttributeNames: { "#DC": "deployerLeaseCount" },
              ExpressionAttributeValues: marshall({
                ":zero": 0,
                ":one": 1,
                ":max": MAX_DEPLOYERS_PER_JOB,
              }),
            })
          );
        } catch (condErr: any) {
          if (condErr?.name === "ConditionalCheckFailedException") {
            console.error("sequencer deployer: max leases per job reached", {
              id,
              jobId,
            });
            return { ok: false };
          }
          throw condErr;
        }

        const deployer = await getDeployer(4 * 10 ** 9, "mina:devnet");
        if (deployer?.publicKey) {
          await jobsTable.client.send(
            new UpdateItemCommand({
              TableName: jobsTableName,
              Key: marshall({ id, jobId }),
              UpdateExpression: "ADD #LD :pkSet",
              ExpressionAttributeNames: { "#LD": "leasedDeployers" },
              ExpressionAttributeValues: {
                ":pkSet": { SS: [deployer.publicKey] },
              },
            })
          );
        }
        return { ok: true, deployer };
      }
      if (action === "release" && isValidMinaPublicKey(publicKey)) {
        // H2: Allow releasing ONLY known GASTANKS keys leased by this exact active job
        if (!GASTANK_PUBLIC_KEYS.has(publicKey)) {
          console.error("sequencer deployer release: unknown gas tank key", {
            id,
            jobId,
            publicKey,
          });
          return { ok: false };
        }
        const leased = activeJob.leasedDeployers;
        const leasedSet =
          leased instanceof Set
            ? leased
            : Array.isArray(leased)
            ? new Set(leased)
            : new Set<string>();
        if (!leasedSet.has(publicKey)) {
          console.error("sequencer deployer release: key not leased by job", {
            id,
            jobId,
            publicKey,
          });
          return { ok: false };
        }
        const cloudChain = chainName("mina:devnet");
        if (!cloudChain) return { ok: false };
        const safeTxs = Array.isArray(txsHashes)
          ? txsHashes
              .filter((t): t is string => isValidSafeId(t))
              .slice(0, 10)
          : [];
        const deployersTable = new Deployers(process.env.DEPLOYERS_TABLE!);
        await deployersTable.create({
          publicKey,
          chain: cloudChain,
          timeUsed: Date.now(),
          txs: safeTxs,
        });
        return { ok: true };
      }
      return { ok: false };
    }

    if (
      (task === "start" || task === "run") &&
      typeof event?.id === "string" &&
      isValidSafeId(event?.jobId)
    ) {
      // HIGH-2: Require trusted JWT_PRIVATEKEY-signed sequencerAuthToken so untrusted workers cannot DoS sequencer
      if (
        !verifySequencerInternalToken({
          token: event?.sequencerAuthToken,
          task,
          id: event.id,
          jobId: event.jobId,
        })
      ) {
        console.error("sequencer: unauthorized internal start/run event", {
          task,
          id: event.id,
          jobId: event.jobId,
        });
        return {
          statusCode: 200,
          body: "error: unauthorized sequencer event",
        };
      }
      const logStream: LogStream = {
        logGroupName: context.logGroupName,
        logStreamName: context.logStreamName,
        awsRequestId: context.awsRequestId,
      };

      const sequencer = new Sequencer({
        jobsTable: jobsTableName,
        stepsTable: process.env.STEPS_TABLE!,
        proofsTable: process.env.PROOFS_TABLE!,
        id: event.id,
        jobId: event.jobId,
        logStream: logStream,
      });
      if (task === "start") await sequencer.startJob();
      else await sequencer.run();
    } else console.error("unknown task or missing event.id / event.jobId", task);

    return {
      statusCode: 200,
      body: "ok",
    };
  } catch (error: any) {
    console.error("catch", error?.toString?.() ?? String(error));
    return {
      statusCode: 200,
      body: "sequencer run error",
    };
  }
};

export { run };
