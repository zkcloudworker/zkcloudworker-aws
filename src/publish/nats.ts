import { connect, NatsConnection } from "@nats-io/transport-node";
import { jetstream } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";

import {
  JobData,
  JobEvent,
  TransactionMetadata,
  CloudTransaction,
  config,
} from "@silvana-one/prover";
import { VerificationAnswer } from "../api/verify.js";
import { stripInternalJobFields } from "../api/job-auth.js";
import { isValidSafeId } from "../storage/files.js";

async function closeNats(nc: NatsConnection | undefined): Promise<void> {
  if (!nc) return;
  try {
    await nc.drain();
  } catch {
    try {
      await nc.close();
    } catch {
      // ignore close errors
    }
  }
}

export async function publishJobStatusNats(params: {
  job: JobData;
  event: JobEvent;
  publishFull?: boolean;
}): Promise<boolean> {
  const { event, publishFull } = params;
  const job = stripInternalJobFields(params.job);
  let nc: NatsConnection | undefined;
  try {
    nc = await connect({
      servers: config.ZKCLOUDWORKER_NATS,
      timeout: 1000,
    });

    const js = jetstream(nc, { timeout: 2_000 });
    const kvm = new Kvm(js);
    const kv = await kvm.create("profiles");

    if (publishFull === true) {
      await kv.put(
        `zkcloudworker.job.${clean(job.developer)}.${clean(job.repo)}`,
        JSON.stringify(job)
      );
      await kv.put(`zkcloudworker.job`, JSON.stringify(job));
    }

    await kv.put(
      `zkcloudworker.jobStatus.${clean(event.jobId)}`,
      JSON.stringify(event)
    );
    await kv.put(`zkcloudworker.jobStatus`, JSON.stringify(event));

    return true;
  } catch (error) {
    console.error(`NATS: Error publishing job status`, {
      error,
      jobId: job.jobId,
    });
    return false;
  } finally {
    await closeNats(nc);
  }
}

export async function publishTransactionNats(params: {
  txId: string;
  metadata: TransactionMetadata;
  developer: string;
  repo: string;
  id: string;
  jobId: string;
}): Promise<void> {
  const { developer, repo } = params;
  let nc: NatsConnection | undefined;
  try {
    nc = await connect({
      servers: config.ZKCLOUDWORKER_NATS,
      timeout: 1000,
    });
    const js = jetstream(nc, { timeout: 2_000 });
    const kvm = new Kvm(js);
    const kv = await kvm.create("profiles");
    await kv.put(
      `zkcloudworker.tx.${clean(developer)}.${clean(repo)}`,
      JSON.stringify(params)
    );
    await kv.put(`zkcloudworker.transaction`, JSON.stringify(params));
  } catch (error) {
    console.error(`NATS: Error publishing transaction`, {
      txId: params.txId,
      developer,
      repo,
      error,
    });
  } finally {
    await closeNats(nc);
  }
}

export interface CloudTransactionNatsParams {
  txs: CloudTransaction[];
  developer: string;
  repo: string;
  id: string;
  jobId?: string;
}

export async function publishCloudTransactionsNats(
  params: CloudTransactionNatsParams,
  isAuthorizedRepoPublisher: boolean = false
): Promise<void> {
  const { txs, developer, repo, id } = params;
  const statusTime = Date.now();
  let nc: NatsConnection | undefined;
  try {
    nc = await connect({
      servers: config.ZKCLOUDWORKER_NATS,
      timeout: 1000,
    });
    const js = jetstream(nc, { timeout: 10_000 });
    const kvm = new Kvm(js);
    const kv = await kvm.create("profiles");
    const rollupKey = isAuthorizedRepoPublisher
      ? `zkcloudworker.rolluptxs.${clean(developer)}.${clean(repo)}`
      : `zkcloudworker.rolluptxs.user.${clean(id)}.${clean(developer)}.${clean(repo)}`;
    await kv.put(rollupKey, JSON.stringify({ ...params, statusTime }));
    for (const tx of txs) {
      if (!isValidSafeId(tx?.txId)) continue;
      // HIGH-3: Scope per-transaction NATS KV key by developer and repo so no tenant can spoof another's txId
      const txKey = isAuthorizedRepoPublisher
        ? `zkcloudworker.rolluptx.${clean(developer)}.${clean(repo)}.${clean(tx.txId)}`
        : `zkcloudworker.rolluptx.user.${clean(id)}.${clean(developer)}.${clean(repo)}.${clean(tx.txId)}`;
      await kv.put(txKey, JSON.stringify({ ...tx, statusTime }));
    }
  } catch (error) {
    console.error(`NATS: Error publishing transaction`, {
      developer,
      repo,
      id,
      error,
    });
  } finally {
    await closeNats(nc);
  }
}

export async function publishVerificationNats(params: {
  chain: string;
  account: string;
  metadata: VerificationAnswer;
  developer: string;
  repo: string;
}): Promise<void> {
  let nc: NatsConnection | undefined;
  try {
    nc = await connect({
      servers: config.ZKCLOUDWORKER_NATS,
      timeout: 1000,
    });
    const js = jetstream(nc, { timeout: 10_000 });
    const kvm = new Kvm(js);
    const kv = await kvm.create("profiles");
    await kv.put(`zkcloudworker.zkapp`, JSON.stringify(params));
  } catch (error) {
    console.error(`NATS: Error publishing verification`, {
      chain: params.chain,
      account: params.account,
      error,
    });
  } finally {
    await closeNats(nc);
  }
}

function clean(input: string): string {
  return String(input ?? "").replace(/[^A-Za-z0-9_-]/g, "_");
}
