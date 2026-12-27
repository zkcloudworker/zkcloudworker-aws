import crypto from "node:crypto";
import { Sequencer } from "./sequencer.js";
import { isWorkerExist } from "./worker.js";
import { S3File } from "../storage/s3.js";
import { isSupportedChain, SupportedChain } from "./chain.js";
import { isValidDeveloper, isValidRepo } from "../storage/files.js";
import { initializeDynamoRateLimiter, rateLimit } from "./rate-limit.js";
import { MAX_JOB_TRANSACTIONS_BYTES } from "./execute.js";

const MAX_RECURSIVE_TRANSACTIONS = 64;
// Q9: Keep each recursive step transaction safely under Lambda Event 256 KB & DynamoDB 400 KB limits
export const MAX_RECURSIVE_STEP_TX_BYTES = 200 * 1024; // 200 KiB
const REPO_POINTS = 500;

export async function createRecursiveProofJob(params: {
  id: string;
  developer: string;
  transactions: string[];
  repo: string;
  task: string;
  args?: string;
  metadata?: string;
  userId?: string;
  chain: SupportedChain;
  webhook?: string;
  parentJobId?: string;
  spawnDepth?: number;
}): Promise<{
  success: boolean;
  jobId: string | undefined;
  error: string | undefined;
}> {
  const {
    id,
    developer,
    transactions,
    repo,
    task,
    args,
    metadata,
    chain,
    webhook,
    userId,
    parentJobId,
    spawnDepth,
  } = params;
  if (
    id === undefined ||
    !Array.isArray(transactions) ||
    transactions.length === 0 ||
    transactions.length > MAX_RECURSIVE_TRANSACTIONS ||
    !transactions.every((tx) => typeof tx === "string") ||
    !isValidDeveloper(developer) ||
    !isValidRepo(repo) ||
    !isSupportedChain(chain) ||
    (await isWorkerExist({
      developer,
      repo,
    })) === false
  ) {
    console.error("Wrong recursiveProof command", {
      developer,
      repo,
      chain,
      task,
      txCount: Array.isArray(transactions) ? transactions.length : undefined,
    });

    return {
      success: false,
      jobId: undefined,
      error: "error: wrong recursiveProof command",
    };
  }

  for (const tx of transactions) {
    if (Buffer.byteLength(tx, "utf8") > MAX_RECURSIVE_STEP_TX_BYTES) {
      console.error("recursiveProof transaction exceeds 200 KB step limit", {
        developer,
        repo,
        chain,
        bytes: Buffer.byteLength(tx, "utf8"),
      });
      return {
        success: false,
        jobId: undefined,
        error:
          "error: recursiveProof transaction exceeds maximum step size of 200 KB",
      };
    }
  }
  const serializedTransactions = JSON.stringify({ transactions });
  if (
    Buffer.byteLength(serializedTransactions, "utf8") >
    MAX_JOB_TRANSACTIONS_BYTES
  ) {
    console.error("recursiveProof transactions payload exceeds 4 MB", {
      developer,
      repo,
      chain,
      bytes: Buffer.byteLength(serializedTransactions, "utf8"),
    });
    return {
      success: false,
      jobId: undefined,
      error:
        "error: recursiveProof transactions payload exceeds maximum size of 4 MB",
    };
  }

  // M1: Apply DynamoDB repo rate limiting to recursive proof creation
  await initializeDynamoRateLimiter({
    name: "repo",
    points: REPO_POINTS,
    duration: 60 * 60,
  });
  if (
    await rateLimit({
      name: "repo",
      key: developer + "/" + repo,
      points: Math.max(10, transactions.length),
    })
  ) {
    console.log("recursiveProof repo rate limit", developer + "/" + repo);
    return {
      success: false,
      jobId: undefined,
      error: "error: recursiveProof: repo rate limit",
    };
  }

  const filename = `${developer}/recursiveProof.${Date.now()}.${crypto.randomUUID()}.json`;
  const file = new S3File(process.env.BUCKET!, filename);
  await file.put(serializedTransactions, "application/json");
  const sequencer = new Sequencer({
    jobsTable: process.env.JOBS_TABLE!,
    stepsTable: process.env.STEPS_TABLE!,
    proofsTable: process.env.PROOFS_TABLE!,
    id,
  });
  const jobId = await sequencer.createJob({
    id,
    developer,
    repo,
    filename,
    task: task ?? "recursiveProof",
    args: args,
    txNumber: transactions.length,
    metadata: metadata ?? "",
    userId,
    chain,
    webhook,
    parentJobId,
    spawnDepth,
  });
  if (jobId === undefined) {
    return {
      success: false,
      jobId: undefined,
      error: "error: failed to create recursiveProof job",
    };
  }
  return { success: true, jobId, error: undefined };
}
