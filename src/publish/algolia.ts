import { JobData, JobEvent, TransactionMetadata } from "@silvana-one/prover";
import { VerificationAnswer } from "../api/verify.js";
import { algoliasearch } from "algoliasearch";
import { callLambda } from "../lambda/lambda.js";
import { stripInternalJobFields } from "../api/job-auth.js";

function getDirectAlgoliaConfig(): { project: string; key: string } | undefined {
  const project = process.env.ALGOLIA_PROJECT;
  const key = process.env.ALGOLIA_KEY;
  if (!project || !key || key.trim() === "") {
    return undefined;
  }
  return { project, key };
}

function getAlgoliaClient() {
  const cfg = getDirectAlgoliaConfig();
  if (!cfg) {
    throw new Error("ALGOLIA_PROJECT or ALGOLIA_KEY is not set");
  }
  return algoliasearch(cfg.project, cfg.key);
}

export async function publishJobStatusAlgoliaDirect(params: {
  job: JobData;
  event: JobEvent;
  publishFull?: boolean;
}): Promise<void> {
  const { event } = params;
  const job = stripInternalJobFields(params.job);
  try {
    const client = getAlgoliaClient();

    const jobIndex = "zk-jobs";
    const data = {
      objectID: job.jobId,
      ...job,
      args: undefined,
      transactions: undefined,
      filename: undefined,
      result: undefined,
      logStreams: undefined,
      logs: undefined,
    };
    let result = await client.saveObject({ indexName: jobIndex, body: data });
    if (result.taskID === undefined) {
      console.error(
        "publishJobStatusAlgolia: Algolia write result for job",
        job.jobId,
        "is ",
        result
      );
    }

    const jobEventIndex = "job_events";
    let resultString = undefined;
    if (event.result !== undefined) {
      if (typeof event.result === "string")
        resultString =
          event.result.substring(0, 100) +
          (event.result.length > 100
            ? `...${event.result.length - 100} more characters`
            : "");
      else resultString = "Error: wrong result format, should be string";
    }
    const dataEvent = {
      objectID: event.jobId + "." + event.eventTime.toString(),
      ...event,
      result: resultString,
    };
    result = await client.saveObject({
      indexName: jobEventIndex,
      body: dataEvent,
    });
    if (result.taskID === undefined) {
      console.error(
        "publishJobStatusAlgolia: Algolia write result for jobEvent",
        job.jobId,
        "is ",
        result
      );
    }
  } catch (error) {
    console.error("publishJobStatusAlgolia error:", { error, jobId: job.jobId });
  }
}

export async function publishJobStatusAlgolia(params: {
  job: JobData;
  event: JobEvent;
  publishFull?: boolean;
}): Promise<void> {
  if (getDirectAlgoliaConfig()) {
    await publishJobStatusAlgoliaDirect(params);
    return;
  }
  const job = stripInternalJobFields(params.job);
  await callLambda(
    "algolia",
    JSON.stringify({
      action: "jobStatus",
      payload: {
        id: job.id,
        jobId: job.jobId,
        eventTime: params.event.eventTime,
      },
    })
  );
}

export async function publishPayment(params: {
  txHash: string;
  account: string;
  amount: number;
}): Promise<void> {
  const { txHash } = params;
  try {
    const client = getAlgoliaClient();

    const jobIndex = "payments";
    const data = {
      objectID: txHash,
      ...params,
    };
    let result = await client.saveObject({ indexName: jobIndex, body: data });
    if (result.taskID === undefined) {
      console.error(
        "publishPayment: Algolia write result for payment",
        txHash,
        "is ",
        result
      );
    }
  } catch (error) {
    console.error("publishPayment error:", { error, params });
  }
}

export async function publishTransactionAlgoliaDirect(params: {
  chain?: string;
  txId: string;
  metadata: TransactionMetadata;
  developer: string;
  repo: string;
  id: string;
  jobId: string;
}): Promise<void> {
  const { txId } = params;
  try {
    const client = getAlgoliaClient();

    const jobIndex = "transactions";
    const data = {
      objectID: txId,
      ...params,
    };
    let result = await client.saveObject({ indexName: jobIndex, body: data });
    if (result.taskID === undefined) {
      console.error(
        "publishTransactionAlgolia: Algolia write result for transaction",
        params,
        "is ",
        result
      );
    }
  } catch (error) {
    console.error("publishTransactionAlgolia error:", { error, params });
  }
}

export async function publishTransactionAlgolia(params: {
  chain?: string;
  txId: string;
  metadata: TransactionMetadata;
  developer: string;
  repo: string;
  id: string;
  jobId: string;
}): Promise<void> {
  if (getDirectAlgoliaConfig()) {
    await publishTransactionAlgoliaDirect(params);
    return;
  }
  await callLambda(
    "algolia",
    JSON.stringify({
      action: "transaction",
      payload: params,
    })
  );
}

export async function publishChargeAlgolia(params: {
  jobId: string;
  id: string;
  billedDuration: number;
  amount: number;
}): Promise<void> {
  const { jobId } = params;
  try {
    const client = getAlgoliaClient();

    const jobIndex = "charges";
    const data = {
      objectID: jobId,
      ...params,
      time: Date.now(),
    };
    let result = await client.saveObject({ indexName: jobIndex, body: data });
    if (result.taskID === undefined) {
      console.error(
        "publishChargeAlgolia: Algolia write result for charge",
        params,
        "is ",
        result
      );
    }
  } catch (error) {
    console.error("publishChargeAlgolia error:", { error, params });
  }
}

export async function publishVerificationAlgoliaDirect(params: {
  chain: string;
  account: string;
  metadata: VerificationAnswer;
  developer: string;
  repo: string;
}): Promise<void> {
  const { chain, account } = params;
  try {
    const client = getAlgoliaClient();

    const jobIndex = "zkapps";
    const data = {
      objectID: chain + "." + account,
      ...params,
    };
    let result = await client.saveObject({ indexName: jobIndex, body: data });
    if (result.taskID === undefined) {
      console.error(
        "publishVerificationAlgolia: Algolia write result for zkapp",
        { chain, account },
        "is ",
        result
      );
    }
  } catch (error) {
    console.error("publishVerificationAlgolia error:", { error, chain, account });
  }
}

export async function publishVerificationAlgolia(params: {
  chain: string;
  account: string;
  metadata: VerificationAnswer;
  developer: string;
  repo: string;
  id?: string;
  jobId?: string;
}): Promise<void> {
  if (getDirectAlgoliaConfig()) {
    await publishVerificationAlgoliaDirect({
      chain: params.chain,
      account: params.account,
      metadata: params.metadata,
      developer: params.developer,
      repo: params.repo,
    });
    return;
  }
  await callLambda(
    "algolia",
    JSON.stringify({
      action: "verification",
      payload: {
        chain: params.chain,
        account: params.account,
        developer: params.developer,
        repo: params.repo,
        id: params.id,
        jobId: params.jobId,
      },
    })
  );
}
