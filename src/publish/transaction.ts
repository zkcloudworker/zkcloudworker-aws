import { S3File } from "../storage/s3.js";
import { TransactionMetadata, sleep } from "@silvana-one/prover";
import { publishTransactionNats } from "./nats.js";
import { publishTransactionAlgolia } from "./algolia.js";
import {
  assertValidDeveloper,
  assertValidRepo,
  assertValidSafeId,
} from "../storage/files.js";
import { normalizeChain } from "../api/chain.js";

export async function publishTransactionMetadata(params: {
  chain: string;
  txId: string;
  metadata: TransactionMetadata;
  developer: string;
  repo: string;
  id: string;
  jobId: string;
}): Promise<void> {
  const verificationBucket = process.env.VERIFICATION_BUCKET;
  if (verificationBucket === undefined)
    throw new Error("VERIFICATION_BUCKET is undefined");
  const canonicalChain = normalizeChain(params.chain);
  if (!canonicalChain) {
    throw new Error(`Unsupported chain: ${String(params.chain)}`);
  }
  const safeTxId = assertValidSafeId(params.txId, "txId");
  const safeJobId = assertValidSafeId(params.jobId, "jobId");
  const safeDeveloper = assertValidDeveloper(params.developer);
  const safeRepo = assertValidRepo(params.repo);

  const file = new S3File(
    verificationBucket,
    `${canonicalChain}/tx/${safeTxId}.json`
  );
  const otherChain =
    canonicalChain === "mina:mainnet" ? "mina:devnet" : "mina:mainnet";
  const otherFile = new S3File(
    verificationBucket,
    `${otherChain}/tx/${safeTxId}.json`
  );
  // MEDIUM-3: Use metadataStrict() so transient S3 errors fail closed instead of looking like missing objects
  const [existing, otherExisting] = await Promise.all([
    file.metadataStrict(),
    otherFile.metadataStrict(),
  ]);
  // HIGH-3: Protect legacy tx/*.json objects lacking ownerid AND prevent cross-chain Algolia objectID takeover
  if (existing !== undefined && existing.metadata?.ownerid !== params.id) {
    throw new Error(
      `Transaction metadata ${safeTxId} is already owned by another user`
    );
  }
  if (
    otherExisting !== undefined &&
    otherExisting.metadata?.ownerid !== params.id
  ) {
    throw new Error(
      `Transaction metadata ${safeTxId} is already owned by another user on ${otherChain}`
    );
  }

  const safeParams = {
    ...params,
    chain: canonicalChain,
    txId: safeTxId,
    jobId: safeJobId,
    developer: safeDeveloper,
    repo: safeRepo,
  };

  await file.put(JSON.stringify(params.metadata, null, 2), "application/json", {
    ownerid: params.id,
  });

  const natsPromise = publishTransactionNats(safeParams);
  const algoliaPromise = publishTransactionAlgolia(safeParams);
  await Promise.all([natsPromise, algoliaPromise]);
  await sleep(1000);
}
