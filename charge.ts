import type { Context } from "aws-lambda";
import { UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { marshall } from "@aws-sdk/util-dynamodb";
import { chargeInternal } from "./src/table/balance.js";
import { publishChargeAlgolia } from "./src/publish/algolia.js";
import { Jobs } from "./src/table/jobs.js";
import {
  verifyChargeAuthToken,
  verifyJobAuthorization,
} from "./src/api/job-auth.js";
import {
  initializeDynamoRateLimiter,
  penalizeRateLimit,
} from "./src/api/rate-limit.js";

const MS_PER_MINA = 200_000;
const MAX_SINGLE_JOB_DURATION_MS = 900_000; // 15 minutes (Lambda max timeout)
const MAX_RECURSIVE_JOB_DURATION_MS = 64 * 300_000; // 64 steps * 5 min
const REPO_POINTS = 500;
const TERMINAL_JOB_STATUSES = new Set(["finished", "used", "failed"]);

export const run = async (event: any, _context: Context) => {
  const {
    id,
    billedDuration,
    jobId,
    chargeAuthToken,
    isRecursive,
  }: {
    id: unknown;
    billedDuration: unknown;
    jobId: unknown;
    chargeAuthToken?: unknown;
    isRecursive?: unknown;
  } = event ?? {};
  console.log("charge", { id, billedDuration, jobId, isRecursive: Boolean(isRecursive) });

  if (
    typeof id !== "string" ||
    id.length === 0 ||
    typeof jobId !== "string" ||
    jobId.length === 0 ||
    typeof billedDuration !== "number" ||
    !Number.isFinite(billedDuration) ||
    billedDuration <= 0
  ) {
    console.error("Invalid parameters for charge function", {
      id,
      billedDuration,
      jobId,
    });
    return 200;
  }

  try {
    // CRITICAL-4: Require trusted JWT_PRIVATEKEY-signed chargeAuthToken (only trusted control-plane Lambdas can charge)
    const recursiveFlag = isRecursive === true;
    if (
      !verifyChargeAuthToken({
        token: chargeAuthToken,
        id,
        jobId,
        billedDuration,
        isRecursive: recursiveFlag,
      })
    ) {
      console.error("charge: invalid or missing chargeAuthToken", {
        id,
        jobId,
      });
      return 200;
    }

    const jobsTableName = process.env.JOBS_TABLE;
    if (!jobsTableName) {
      console.error("charge: JOBS_TABLE is not set");
      return 200;
    }
    const jobsTable = new Jobs(jobsTableName);
    const job = await verifyJobAuthorization({ id, jobId, jobsTable });
    if (!job) {
      console.error("charge: unauthorized or missing job", { id, jobId });
      return 200;
    }

    if (!TERMINAL_JOB_STATUSES.has(job.jobStatus)) {
      console.error("charge: refusing to bill non-terminal job", {
        id,
        jobId,
        jobStatus: job.jobStatus,
      });
      return 200;
    }

    // P2 + CRITICAL-4: Never charge refused / 0-cost failed jobs
    if (
      job.jobStatus === "failed" &&
      (typeof job.billedDuration !== "number" || job.billedDuration <= 0)
    ) {
      console.log("charge: skipping 0-cost failed/refused job", { id, jobId });
      return 200;
    }

    const requestedMs = Math.max(1, Math.ceil(billedDuration));
    let effectiveDuration: number;
    if (recursiveFlag) {
      effectiveDuration = Math.min(requestedMs, MAX_RECURSIVE_JOB_DURATION_MS);
    } else {
      // Bound single-job billing strictly to terminal timestamp & stored job.billedDuration
      const terminalTs =
        job.timeFinished ?? job.timeFailed ?? job.timeUsed ?? Date.now();
      const boundedElapsed =
        typeof job.timeCreated === "number" && Number.isFinite(job.timeCreated)
          ? Math.max(1, terminalTs - job.timeCreated)
          : MAX_SINGLE_JOB_DURATION_MS;
      const jobRecordedCap =
        typeof job.billedDuration === "number" &&
        Number.isFinite(job.billedDuration) &&
        job.billedDuration > 0
          ? Math.ceil(job.billedDuration)
          : requestedMs;
      effectiveDuration = Math.min(
        requestedMs,
        boundedElapsed,
        jobRecordedCap,
        MAX_SINGLE_JOB_DURATION_MS
      );
    }

    // CRITICAL-4: Restore strict single-charge finality (attribute_not_exists(chargedAt))
    try {
      await jobsTable.client.send(
        new UpdateItemCommand({
          TableName: jobsTableName,
          Key: marshall({ id, jobId }),
          UpdateExpression: "SET #CA = :ca, #CD = :cd",
          ConditionExpression:
            "attribute_exists(id) AND attribute_exists(jobId) AND attribute_not_exists(chargedAt)",
          ExpressionAttributeNames: {
            "#CA": "chargedAt",
            "#CD": "chargedDuration",
          },
          ExpressionAttributeValues: marshall({
            ":ca": Date.now(),
            ":cd": effectiveDuration,
          }),
        })
      );
    } catch (condErr: any) {
      if (condErr?.name === "ConditionalCheckFailedException") {
        console.log("charge: job already charged, skipping duplicate", {
          id,
          jobId,
        });
        return 200;
      }
      throw condErr;
    }

    const amount = effectiveDuration / MS_PER_MINA;
    try {
      await chargeInternal({ id, amount });
    } catch (chargeErr) {
      // Roll back the idempotency lock so transient BALANCE_TABLE failures do not permanently drop billing
      try {
        await jobsTable.client.send(
          new UpdateItemCommand({
            TableName: jobsTableName,
            Key: marshall({ id, jobId }),
            UpdateExpression: "REMOVE #CA, #CD",
            ExpressionAttributeNames: {
              "#CA": "chargedAt",
              "#CD": "chargedDuration",
            },
          })
        );
      } catch (rollbackErr) {
        console.error("charge: failed to roll back chargedAt lock", {
          id,
          jobId,
          rollbackErr,
        });
      }
      throw chargeErr;
    }

    // MEDIUM-1: Apply >150s heavy-job rate-limit penalty in trusted charge Lambda instead of untrusted workers
    if (
      !recursiveFlag &&
      effectiveDuration > 150_000 &&
      job.developer &&
      job.repo &&
      process.env.RATE_LIMIT_TABLE
    ) {
      try {
        await initializeDynamoRateLimiter({
          name: "repo",
          points: REPO_POINTS,
          duration: 60 * 60,
        });
        await penalizeRateLimit({
          name: "repo",
          key: job.developer + "/" + job.repo,
          points: effectiveDuration > 300_000 ? 50 : 10,
        });
      } catch (rlErr) {
        console.error("charge: penalizeRateLimit error:", rlErr);
      }
    }

    await publishChargeAlgolia({
      id,
      billedDuration: effectiveDuration,
      jobId,
      amount,
    });
    return 200;
  } catch (error: any) {
    console.error("charge catch", error?.toString?.() ?? String(error));
    return 200;
  }
};
