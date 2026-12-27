import {
  Cloud,
  JobData,
  makeString,
  CloudTransaction,
  DeployerKeyPair,
  TransactionMetadata,
} from "@silvana-one/prover";
import { CanonicalBlockchain } from "@silvana-one/api";
import { StepsData } from "../model/stepsData.js";
import { Transactions } from "../table/transactions.js";
import { stringHash } from "./hash.js";
import { CloudTransactionNatsParams } from "../publish/nats.js";
import { callLambda, callLambdaSync } from "../lambda/lambda.js";
import { resolveWorkerCacheDir } from "../lambda/permission.js";
import {
  assertValidDeveloper,
  assertValidRepo,
  isValidSafeId,
} from "../storage/files.js";
import { computeNatsAuthToken, serializeSafeJson } from "./job-auth.js";

export const cacheDir = "/mnt/efs/cache";
const SEQUENCER_RETRY_DELAY_MS = 500;

// Capture network/timer/buffer intrinsics at module init before untrusted agent code runs
const savedFetch = globalThis.fetch.bind(globalThis);
const savedSetTimeout = globalThis.setTimeout.bind(globalThis);
const savedUint8Array = Uint8Array;
const savedBufferFrom = Buffer.from.bind(Buffer);

export class CloudWorker extends Cloud {
  webhook?: string;
  public restartRequested: boolean = false;
  private readonly canonicalChain: CanonicalBlockchain;
  // CRITICAL-5: True ES private field so untrusted agent JS cannot read or exfiltrate brokerToken
  readonly #brokerToken?: string;

  constructor(params: {
    id: string;
    jobId: string;
    stepId?: string;
    taskId?: string;
    cache?: string;
    developer: string;
    repo: string;
    task?: string;
    userId?: string;
    args?: string;
    metadata?: string;
    chain: CanonicalBlockchain;
    webhook?: string;
    brokerToken?: string;
  }) {
    const {
      id,
      jobId,
      stepId,
      taskId,
      cache,
      developer,
      repo,
      task,
      userId,
      args,
      metadata,
      chain,
      webhook,
      brokerToken,
    } = params;
    super({
      id,
      jobId,
      stepId: stepId ?? "",
      taskId: taskId ?? "",
      cache: cache ?? resolveWorkerCacheDir(developer, repo),
      developer,
      repo,
      task,
      userId,
      args,
      metadata,
      isLocalCloud: false,
      chain,
    });
    this.canonicalChain = chain;
    this.webhook = webhook;
    this.#brokerToken = brokerToken;
  }

  // Q4: Retry transient sequencer failures once after a short pause, then throw instead of returning empty/undefined
  async #callSequencerWithRetry<T>(
    payloadObj: Record<string, unknown>,
    timeoutMs: number,
    isOk: (res: T) => boolean,
    label: string
  ): Promise<T> {
    const payload = serializeSafeJson(payloadObj);
    let res = await callLambdaSync<T>("sequencer", payload, timeoutMs);
    if (res !== undefined && isOk(res)) {
      return res;
    }
    const isExplicitRejection =
      res !== undefined &&
      typeof (res as any).error === "string" &&
      ((res as any).ok === false || (res as any).success === false);
    if (!isExplicitRejection) {
      await new Promise<void>((resolve) =>
        savedSetTimeout(resolve, SEQUENCER_RETRY_DELAY_MS)
      );
      res = await callLambdaSync<T>("sequencer", payload, timeoutMs);
      if (res !== undefined && isOk(res)) {
        return res;
      }
    }
    const detail =
      res && typeof (res as any).error === "string"
        ? (res as any).error
        : "sequencer call failed";
    throw new Error(`${label} failed: ${detail}`);
  }

  // Brokered through sequencer with private #brokerToken so devnet faucet keys and DEPLOYERS_TABLE stay out of worker bundles/IAM
  async getDeployer(): Promise<DeployerKeyPair | undefined> {
    const res = await this.#callSequencerWithRetry<{
      ok?: boolean;
      deployer?: DeployerKeyPair;
      error?: string;
    }>(
      {
        task: "deployer",
        action: "get",
        id: this.id,
        jobId: this.jobId,
        stepId: this.stepId || "",
        developer: this.developer,
        repo: this.repo,
        chain: this.canonicalChain,
        brokerToken: this.#brokerToken,
      },
      20_000,
      (r) => typeof r.ok === "boolean",
      "getDeployer"
    );
    return res.ok ? res.deployer : undefined;
  }

  public async releaseDeployer(params: {
    publicKey: string;
    txsHashes: string[];
  }): Promise<void> {
    console.log("Cloud: releaseDeployer", params);
    await this.#callSequencerWithRetry<{ ok?: boolean; error?: string }>(
      {
        task: "deployer",
        action: "release",
        id: this.id,
        jobId: this.jobId,
        stepId: this.stepId || "",
        developer: this.developer,
        repo: this.repo,
        chain: this.canonicalChain,
        publicKey: params.publicKey,
        txsHashes: params.txsHashes,
        brokerToken: this.#brokerToken,
      },
      15_000,
      (r) => r.ok === true,
      "releaseDeployer"
    );
  }

  // R9 HIGH-2 + Q4: Brokered through sequencer with private #brokerToken so workers/steps have ZERO direct KV_TABLE IAM
  async getDataByKey(key: string): Promise<string | undefined> {
    const res = await this.#callSequencerWithRetry<{
      ok?: boolean;
      value?: string;
      error?: string;
    }>(
      {
        task: "cloudKv",
        action: "get",
        id: this.id,
        jobId: this.jobId,
        stepId: this.stepId || "",
        developer: this.developer,
        repo: this.repo,
        chain: this.canonicalChain,
        key,
        brokerToken: this.#brokerToken,
      },
      20_000,
      (r) => r.ok === true,
      "getDataByKey"
    );
    return res.value;
  }

  async saveDataByKey(key: string, data: string | undefined): Promise<void> {
    await this.#callSequencerWithRetry<{ ok?: boolean; error?: string }>(
      {
        task: "cloudKv",
        action: "save",
        id: this.id,
        jobId: this.jobId,
        stepId: this.stepId || "",
        developer: this.developer,
        repo: this.repo,
        chain: this.canonicalChain,
        key,
        data: data === undefined ? null : data,
        brokerToken: this.#brokerToken,
      },
      20_000,
      (r) => r.ok === true,
      "saveDataByKey"
    );
  }

  // R9 HIGH-2 + Q4: Brokered short-lived presigned URLs through sequencer so workers/steps have ZERO direct BUCKET IAM
  async saveFile(filename: string, value: Buffer): Promise<void> {
    const res = await this.#callSequencerWithRetry<{
      ok?: boolean;
      url?: string;
      error?: string;
    }>(
      {
        task: "cloudFiles",
        action: "putUrl",
        id: this.id,
        jobId: this.jobId,
        stepId: this.stepId || "",
        developer: this.developer,
        repo: this.repo,
        chain: this.canonicalChain,
        filename,
        brokerToken: this.#brokerToken,
      },
      20_000,
      (r) => r.ok === true && typeof r.url === "string" && r.url.length > 0,
      "saveFile"
    );
    const body = new savedUint8Array(value);
    let resp: Response | undefined;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        resp = await savedFetch(res.url!, {
          method: "PUT",
          body,
        });
        if (resp.ok || resp.status < 500) break;
      } catch (err) {
        lastErr = err;
        resp = undefined;
      }
      if (attempt === 0) {
        await new Promise<void>((resolve) =>
          savedSetTimeout(resolve, SEQUENCER_RETRY_DELAY_MS)
        );
      }
    }
    if (!resp) {
      throw new Error(
        `saveFile S3 PUT failed: ${
          lastErr instanceof Error ? lastErr.message : String(lastErr)
        }`
      );
    }
    if (!resp.ok) {
      throw new Error(`saveFile S3 PUT failed: ${resp.status}`);
    }
  }

  async loadFile(filename: string): Promise<Buffer | undefined> {
    const res = await this.#callSequencerWithRetry<{
      ok?: boolean;
      exists?: boolean;
      url?: string;
      error?: string;
    }>(
      {
        task: "cloudFiles",
        action: "getUrl",
        id: this.id,
        jobId: this.jobId,
        stepId: this.stepId || "",
        developer: this.developer,
        repo: this.repo,
        chain: this.canonicalChain,
        filename,
        brokerToken: this.#brokerToken,
      },
      20_000,
      (r) => r.ok === true,
      "loadFile"
    );
    if (!res.exists || !res.url) {
      return undefined;
    }
    let resp: Response | undefined;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        resp = await savedFetch(res.url);
        if (resp.ok || resp.status === 404 || resp.status < 500) break;
      } catch (err) {
        lastErr = err;
        resp = undefined;
      }
      if (attempt === 0) {
        await new Promise<void>((resolve) =>
          savedSetTimeout(resolve, SEQUENCER_RETRY_DELAY_MS)
        );
      }
    }
    if (!resp) {
      throw new Error(
        `loadFile S3 GET failed: ${
          lastErr instanceof Error ? lastErr.message : String(lastErr)
        }`
      );
    }
    if (resp.status === 404) return undefined;
    if (!resp.ok) {
      throw new Error(`loadFile S3 GET failed: ${resp.status}`);
    }
    return savedBufferFrom(await resp.arrayBuffer());
  }

  // R9 HIGH-2 + Q4: Brokered tenant-bound KMS encrypt/decrypt through sequencer so workers/steps have ZERO direct KMS IAM
  async encrypt(params: {
    data: string;
    context: string;
    keyId?: string;
  }): Promise<string | undefined> {
    const { data, context, keyId } = params;
    const res = await this.#callSequencerWithRetry<{
      ok?: boolean;
      value?: string;
      error?: string;
    }>(
      {
        task: "cloudCrypto",
        action: "encrypt",
        id: this.id,
        jobId: this.jobId,
        stepId: this.stepId || "",
        developer: this.developer,
        repo: this.repo,
        chain: this.canonicalChain,
        data,
        context,
        keyId,
        brokerToken: this.#brokerToken,
      },
      20_000,
      (r) => r.ok === true,
      "encrypt"
    );
    return res.value;
  }

  async decrypt(params: {
    data: string;
    context: string;
    keyId?: string;
  }): Promise<string | undefined> {
    const { data, context, keyId } = params;
    const res = await this.#callSequencerWithRetry<{
      ok?: boolean;
      value?: string;
      error?: string;
    }>(
      {
        task: "cloudCrypto",
        action: "decrypt",
        id: this.id,
        jobId: this.jobId,
        stepId: this.stepId || "",
        developer: this.developer,
        repo: this.repo,
        chain: this.canonicalChain,
        data,
        context,
        keyId,
        brokerToken: this.#brokerToken,
      },
      20_000,
      (r) => r.ok === true,
      "decrypt"
    );
    return res.value;
  }

  async loadEnvironment(_password: string): Promise<void> {
    throw new Error("Method not implemented.");
  }

  private static async persistTransactions(data: {
    id: string;
    developer: string;
    repo: string;
    transactions: string[] | CloudTransaction[];
  }): Promise<{ txs: CloudTransaction[]; developer: string; repo: string }> {
    const { id, transactions } = data;
    const developer = assertValidDeveloper(data.developer);
    const repo = assertValidRepo(data.repo);
    if (!Array.isArray(transactions) || transactions.length > 1000) {
      throw new Error("Invalid transactions array");
    }
    const transactionsTable = new Transactions(process.env.TRANSACTIONS_TABLE!);
    const repoId = id + ":" + developer + ":" + repo;
    const txs: CloudTransaction[] = [];

    for (let i = 0; i < transactions.length; i++) {
      const timeReceived = Date.now();
      const tx = transactions[i];
      if (typeof tx === "string") {
        const txId = stringHash(
          serializeSafeJson({ tx, time: timeReceived, i, salt: makeString(16) })
        );
        const ct: CloudTransaction = {
          txId,
          transaction: tx,
          timeReceived,
          status: "received",
        };
        await transactionsTable.create({ ...ct, repoId });
        txs.push(ct);
      } else if (!tx || !isValidSafeId(tx.txId)) {
        txs.push({
          txId: "invalid",
          transaction: tx?.transaction ?? "",
          timeReceived: tx?.timeReceived ?? timeReceived,
          status: "invalid",
        });
      } else {
        // HIGH-3: Only permit updating a pre-existing txId already owned by this repoId (id:developer:repo)
        const existingTx = await transactionsTable.get(
          {
            repoId,
            txId: tx.txId,
          },
          true
        );
        if (!existingTx) {
          txs.push({
            txId: "invalid",
            transaction: tx.transaction ?? "",
            timeReceived: tx.timeReceived ?? timeReceived,
            status: "invalid",
          });
          continue;
        }
        await transactionsTable.create({
          txId: tx.txId,
          repoId,
          transaction: tx.transaction,
          timeReceived: tx.timeReceived,
          status: tx.status,
        });
        txs.push(tx);
      }
    }
    return { txs, developer, repo };
  }

  // Called by trusted API Lambda (zkcloudworker.api) where JWT_PRIVATEKEY is available
  public static async addTransactions(data: {
    id: string;
    developer: string;
    repo: string;
    transactions: string[] | CloudTransaction[];
    jobId?: string;
  }): Promise<CloudTransaction[]> {
    const { id, jobId } = data;
    const { txs, developer, repo } = await CloudWorker.persistTransactions(data);
    const natsParams: CloudTransactionNatsParams = {
      txs,
      developer,
      repo,
      id,
      jobId,
    };
    const natsAuthToken = computeNatsAuthToken({
      id,
      developer,
      repo,
      jobId,
    });
    await callLambda("nats", serializeSafeJson({ ...natsParams, natsAuthToken }));
    return txs;
  }

  // R9 HIGH-2 + HIGH-4 + Q4: Brokered TRANSACTIONS_TABLE + NATS access through sequencer
  public async sendTransactions(
    transactions: string[] | CloudTransaction[]
  ): Promise<CloudTransaction[]> {
    const res = await this.#callSequencerWithRetry<{
      ok?: boolean;
      txs?: CloudTransaction[];
      error?: string;
    }>(
      {
        task: "cloudTransactions",
        action: "send",
        id: this.id,
        jobId: this.jobId,
        stepId: this.stepId || "",
        developer: this.developer,
        repo: this.repo,
        chain: this.canonicalChain,
        transactions,
        brokerToken: this.#brokerToken,
      },
      20_000,
      (r) => r.ok === true && Array.isArray(r.txs),
      "sendTransactions"
    );
    return res.txs!;
  }

  public async deleteTransaction(txId: string): Promise<void> {
    await this.#callSequencerWithRetry<{ ok?: boolean; error?: string }>(
      {
        task: "cloudTransactions",
        action: "delete",
        id: this.id,
        jobId: this.jobId,
        stepId: this.stepId || "",
        developer: this.developer,
        repo: this.repo,
        chain: this.canonicalChain,
        txId,
        brokerToken: this.#brokerToken,
      },
      15_000,
      (r) => r.ok === true,
      "deleteTransaction"
    );
  }

  public async getTransactions(): Promise<CloudTransaction[]> {
    const res = await this.#callSequencerWithRetry<{
      ok?: boolean;
      txs?: CloudTransaction[];
      error?: string;
    }>(
      {
        task: "cloudTransactions",
        action: "get",
        id: this.id,
        jobId: this.jobId,
        stepId: this.stepId || "",
        developer: this.developer,
        repo: this.repo,
        chain: this.canonicalChain,
        brokerToken: this.#brokerToken,
      },
      20_000,
      (r) => r.ok === true && Array.isArray(r.txs),
      "getTransactions"
    );
    return res.txs!;
  }

  // HIGH-1 + Q4: Brokered through sequencer so workers have zero VERIFICATION_BUCKET write permissions
  public async publishTransactionMetadata(params: {
    txId?: string;
    metadata: TransactionMetadata;
  }): Promise<void> {
    const { txId, metadata } = params;
    await this.#callSequencerWithRetry<{ ok?: boolean; error?: string }>(
      {
        task: "publishTxMetadata",
        id: this.id,
        jobId: this.jobId,
        stepId: this.stepId || "",
        developer: this.developer,
        repo: this.repo,
        chain: this.canonicalChain,
        txId: txId ?? this.jobId,
        metadata,
        brokerToken: this.#brokerToken,
      },
      20_000,
      (r) => r.ok === true,
      "publishTransactionMetadata"
    );
  }

  // Brokered through sequencer with private #brokerToken so child jobs get trusted JWT_PRIVATEKEY chargeToken
  public async recursiveProof(data: {
    transactions: string[];
    task?: string;
    userId?: string;
    args?: string;
    metadata?: string;
  }): Promise<string> {
    const result = await this.#callSequencerWithRetry<{
      success?: boolean;
      jobId?: string;
      error?: string;
    }>(
      {
        task: "spawnChildJob",
        kind: "recursiveProof",
        id: this.id,
        parentJobId: this.jobId,
        stepId: this.stepId || "",
        developer: this.developer,
        repo: this.repo,
        transactions: data.transactions,
        jobTask: data.task ?? "recursiveProof",
        args: data.args,
        metadata: data.metadata,
        userId: data.userId,
        chain: this.canonicalChain,
        webhook: this.webhook,
        brokerToken: this.#brokerToken,
      },
      20_000,
      (r) => r.success === true && r.jobId !== undefined,
      "cloud: recursiveProof"
    );
    return result.jobId!;
  }

  public async execute(data: {
    transactions: string[];
    task: string;
    userId?: string;
    args?: string;
    metadata?: string;
  }): Promise<string> {
    const result = await this.#callSequencerWithRetry<{
      success?: boolean;
      jobId?: string;
      error?: string;
    }>(
      {
        task: "spawnChildJob",
        kind: "execute",
        id: this.id,
        parentJobId: this.jobId,
        stepId: this.stepId || "",
        developer: this.developer,
        repo: this.repo,
        transactions: data.transactions,
        jobTask: data.task,
        args: data.args,
        metadata: data.metadata,
        userId: data.userId,
        chain: this.canonicalChain,
        brokerToken: this.#brokerToken,
      },
      20_000,
      (r) => r.success === true && r.jobId !== undefined,
      "cloud: execute"
    );
    return result.jobId!;
  }

  // CRITICAL-5 + Q4: Brokered through sequencer so workers have zero direct JOBS_TABLE access
  public async jobResult(jobId: string): Promise<JobData | undefined> {
    const res = await this.#callSequencerWithRetry<{
      ok?: boolean;
      job?: JobData;
      error?: string;
    }>(
      {
        task: "getJobResult",
        id: this.id,
        jobId: this.jobId,
        stepId: this.stepId || "",
        developer: this.developer,
        repo: this.repo,
        chain: this.canonicalChain,
        targetJobId: jobId,
        brokerToken: this.#brokerToken,
      },
      15_000,
      (r) => r.ok === true,
      "jobResult"
    );
    return res.job;
  }

  public async addTask(data: {
    task: string;
    userId?: string;
    args?: string;
    metadata?: string;
    maxAttempts?: number;
  }): Promise<string> {
    const res = await this.#callSequencerWithRetry<{
      success?: boolean;
      taskId?: string;
      error?: string;
    }>(
      {
        task: "manageTask",
        action: "add",
        id: this.id,
        jobId: this.jobId,
        stepId: this.stepId || "",
        developer: this.developer,
        repo: this.repo,
        chain: this.canonicalChain,
        taskData: {
          task: data.task,
          userId: data.userId,
          args: data.args,
          metadata: data.metadata,
          maxAttempts: data.maxAttempts ?? 5,
        },
        brokerToken: this.#brokerToken,
      },
      15_000,
      (r) =>
        r.success === true &&
        typeof r.taskId === "string" &&
        r.taskId.length > 0,
      "addTask"
    );
    return res.taskId!;
  }

  public async deleteTask(taskId: string): Promise<void> {
    await this.#callSequencerWithRetry<{ success?: boolean; error?: string }>(
      {
        task: "manageTask",
        action: "delete",
        id: this.id,
        jobId: this.jobId,
        stepId: this.stepId || "",
        developer: this.developer,
        repo: this.repo,
        chain: this.canonicalChain,
        taskId,
        brokerToken: this.#brokerToken,
      },
      15_000,
      (r) => r.success === true,
      "deleteTask"
    );
  }

  public async processTasks(): Promise<void> {
    throw new Error("Method not implemented.");
  }

  // P5: Defer container recycle until after job status is persisted (no lambda:UpdateFunctionConfiguration)
  async forceWorkerRestart(): Promise<void> {
    console.error("forceWorkerRestart requested (will recycle container after saving job)", {
      developer: this.developer,
      repo: this.repo,
      jobId: this.jobId,
      task: this.task,
    });
    this.restartRequested = true;
  }
}

export class JobCloudWorker extends CloudWorker {
  constructor(job: JobData, brokerToken?: string) {
    super({
      id: job.id,
      jobId: job.jobId,
      developer: job.developer,
      repo: job.repo,
      taskId: job.taskId,
      task: job.task,
      userId: job.userId,
      args: job.args,
      metadata: job.metadata,
      chain: job.chain,
      brokerToken,
    });
  }
}

export class StepCloudWorker extends CloudWorker {
  constructor(step: StepsData, brokerToken?: string) {
    super({
      id: step.id,
      jobId: step.jobId,
      stepId: step.stepId,
      developer: step.developer,
      repo: step.repo,
      task: step.task,
      userId: step.userId,
      args: step.args,
      metadata: step.metadata,
      chain: step.chain,
      brokerToken,
    });
  }
}

export class ExecuteCloudWorker extends CloudWorker {
  constructor(job: JobData, brokerToken?: string) {
    const { jobId, developer, repo, task, userId, args, metadata, id, taskId } =
      job;
    super({
      id,
      jobId,
      developer,
      repo,
      task,
      taskId,
      userId,
      args,
      metadata,
      cache: resolveWorkerCacheDir(developer, repo),
      chain: job.chain,
      brokerToken,
    });
  }
}
