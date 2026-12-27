import type { Context } from "aws-lambda";
import { Jobs } from "./src/table/jobs.js";
import { S3File } from "./src/storage/s3.js";
import {
  publishJobStatusAlgoliaDirect,
  publishTransactionAlgoliaDirect,
  publishVerificationAlgoliaDirect,
} from "./src/publish/algolia.js";
import { stripInternalJobFields } from "./src/api/job-auth.js";
import {
  isValidDeveloper,
  isValidMinaPublicKey,
  isValidRepo,
  isValidSafeId,
} from "./src/storage/files.js";
import { isSupportedChain, normalizeChain } from "./src/api/chain.js";
import type { VerificationAnswer } from "./src/api/verify.js";

export const publish = async (event: any, _context: Context) => {
  try {
    const action = event?.action;
    const payload = event?.payload;
    if (typeof action !== "string" || !payload || typeof payload !== "object") {
      console.error("algolia: invalid event payload");
      return 200;
    }

    const jobsTable = new Jobs(process.env.JOBS_TABLE!);

    switch (action) {
      case "jobStatus": {
        const { id, jobId, eventTime } = payload;
        if (typeof id !== "string" || !isValidSafeId(jobId)) {
          console.error("algolia jobStatus: invalid id or jobId");
          return 200;
        }
        const dbJob = await jobsTable.get({ id, jobId });
        if (!dbJob) {
          console.error("algolia jobStatus: job not found", { id, jobId });
          return 200;
        }
        const safeJob = stripInternalJobFields(dbJob);
        await publishJobStatusAlgoliaDirect({
          job: safeJob,
          event: {
            jobId: safeJob.jobId,
            eventTime:
              typeof eventTime === "number" && Number.isFinite(eventTime)
                ? eventTime
                : Date.now(),
            jobStatus: safeJob.jobStatus,
            result: safeJob.result,
          },
        });
        return 200;
      }

      case "transaction": {
        const { id, jobId, developer, repo, txId, metadata } = payload;
        if (
          typeof id !== "string" ||
          !isValidSafeId(jobId) ||
          !isValidDeveloper(developer) ||
          !isValidRepo(repo) ||
          !isValidSafeId(txId) ||
          !metadata ||
          typeof metadata !== "object"
        ) {
          console.error("algolia transaction: invalid parameters");
          return 200;
        }
        const dbJob = await jobsTable.get({ id, jobId });
        if (
          !dbJob ||
          dbJob.developer !== developer ||
          dbJob.repo !== repo
        ) {
          console.error("algolia transaction: job ownership/repo mismatch", {
            id,
            jobId,
            developer,
            repo,
          });
          return 200;
        }
        // M5: Verify S3 transaction artifact exists and belongs to the same owner before indexing in Algolia
        const canonicalChain = normalizeChain(dbJob.chain);
        const bucket = process.env.VERIFICATION_BUCKET;
        if (!canonicalChain || !bucket) {
          console.error("algolia transaction: invalid chain or missing VERIFICATION_BUCKET", {
            id,
            jobId,
            chain: dbJob.chain,
          });
          return 200;
        }
        const txFile = new S3File(bucket, `${canonicalChain}/tx/${txId}.json`);
        const otherChain =
          canonicalChain === "mina:mainnet" ? "mina:devnet" : "mina:mainnet";
        const otherTxFile = new S3File(bucket, `${otherChain}/tx/${txId}.json`);
        const [txMeta, otherTxMeta] = await Promise.all([
          txFile.metadataStrict(),
          otherTxFile.metadataStrict(),
        ]);
        if (!txMeta || txMeta.metadata?.ownerid !== id) {
          console.error("algolia transaction: S3 ownerid mismatch or missing artifact", {
            id,
            jobId,
            txId,
            ownerid: txMeta?.metadata?.ownerid,
          });
          return 200;
        }
        // HIGH-3: Reject if other chain already owns this txId under a different owner or legacy unowned record
        if (otherTxMeta && otherTxMeta.metadata?.ownerid !== id) {
          console.error("algolia transaction: cross-chain S3 ownerid conflict", {
            id,
            jobId,
            txId,
            otherChain,
            otherOwnerid: otherTxMeta.metadata?.ownerid,
          });
          return 200;
        }
        const txObj = await txFile.get();
        const txText = await txObj?.Body?.transformToString("utf8");
        if (!txText) {
          console.error("algolia transaction: missing S3 artifact body", {
            id,
            jobId,
            txId,
          });
          return 200;
        }
        const verifiedTxMetadata = JSON.parse(txText);
        await publishTransactionAlgoliaDirect({
          chain: canonicalChain,
          txId,
          metadata: verifiedTxMetadata,
          developer,
          repo,
          id,
          jobId,
        });
        return 200;
      }

      case "verification": {
        const { id, jobId, chain, account, developer, repo } = payload;
        if (
          typeof id !== "string" ||
          !isValidSafeId(jobId) ||
          !isSupportedChain(chain) ||
          !isValidMinaPublicKey(account) ||
          !isValidDeveloper(developer) ||
          !isValidRepo(repo)
        ) {
          console.error("algolia verification: invalid parameters");
          return 200;
        }
        const dbJob = await jobsTable.get({ id, jobId });
        if (
          !dbJob ||
          dbJob.task !== "verify" ||
          dbJob.jobStatus === "failed" ||
          dbJob.developer !== developer ||
          dbJob.repo !== repo
        ) {
          console.error("algolia verification: unauthorized or failed job", {
            id,
            jobId,
            developer,
            repo,
            status: dbJob?.jobStatus,
          });
          return 200;
        }
        const bucket = process.env.VERIFICATION_BUCKET;
        if (!bucket) {
          console.error("algolia verification: VERIFICATION_BUCKET not set");
          return 200;
        }
        const jsonFile = new S3File(bucket, `${chain}/zkapp/${account}.json`);
        const obj = await jsonFile.get();
        const text = await obj?.Body?.transformToString("utf8");
        if (!text) {
          console.error("algolia verification: verified artifact not found in S3", {
            chain,
            account,
          });
          return 200;
        }
        const verifiedMetadata = JSON.parse(text) as VerificationAnswer;
        // HIGH-2: Verify S3 artifact ownership matches caller before indexing in Algolia zkapps
        if (
          verifiedMetadata.id !== id ||
          verifiedMetadata.developer !== developer ||
          verifiedMetadata.repo !== repo
        ) {
          console.error("algolia verification: S3 artifact owner mismatch", {
            id,
            developer,
            repo,
            artifactId: verifiedMetadata.id,
            artifactDeveloper: verifiedMetadata.developer,
            artifactRepo: verifiedMetadata.repo,
          });
          return 200;
        }
        await publishVerificationAlgoliaDirect({
          chain,
          account,
          metadata: verifiedMetadata,
          developer: verifiedMetadata.developer,
          repo: verifiedMetadata.repo,
        });
        return 200;
      }

      default:
        console.error("algolia: unsupported action:", action);
        return 200;
    }
  } catch (error: any) {
    console.error("algolia catch:", error?.message ?? String(error));
    return 200;
  }
};
