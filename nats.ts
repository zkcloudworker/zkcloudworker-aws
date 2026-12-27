import type { Context } from "aws-lambda";
import { publishCloudTransactionsNats } from "./src/publish/nats.js";
import { Workers } from "./src/table/workers.js";
import { Jobs } from "./src/table/jobs.js";
import { verifyNatsAuthToken } from "./src/api/job-auth.js";
import {
  isValidDeveloper,
  isValidRepo,
  isValidSafeId,
} from "./src/storage/files.js";

export const publish = async (event: any, _context: Context) => {
  try {
    const { txs, developer, repo, id, jobId, natsAuthToken } = event ?? {};
    if (
      !Array.isArray(txs) ||
      txs.length > 1000 ||
      !isValidDeveloper(developer) ||
      !isValidRepo(repo) ||
      typeof id !== "string" ||
      id.length === 0
    ) {
      console.error("nats: invalid event payload");
      return 200;
    }

    // HIGH-4: Require trusted JWT_PRIVATEKEY-signed natsAuthToken so untrusted Lambdas cannot spoof NATS streams
    if (
      !verifyNatsAuthToken({
        token: natsAuthToken,
        id,
        developer,
        repo,
        jobId: typeof jobId === "string" ? jobId : undefined,
      })
    ) {
      console.error("nats: unauthorized event (invalid or missing natsAuthToken)", {
        developer,
        repo,
        id,
        jobId,
      });
      return 200;
    }

    let isAuthorizedRepoPublisher = false;
    const workersTableName = process.env.WORKERS_TABLE;
    if (workersTableName) {
      const workersTable = new Workers(workersTableName);
      const worker = await workersTable.get({ developer, repo });
      if (worker && worker.id === id) {
        isAuthorizedRepoPublisher = true;
      }
    }
    if (
      !isAuthorizedRepoPublisher &&
      isValidSafeId(jobId) &&
      process.env.JOBS_TABLE
    ) {
      const jobsTable = new Jobs(process.env.JOBS_TABLE);
      const job = await jobsTable.get({ id, jobId });
      if (
        job &&
        job.developer === developer &&
        job.repo === repo &&
        job.jobStatus === "started"
      ) {
        isAuthorizedRepoPublisher = true;
      }
    }

    await publishCloudTransactionsNats(
      { txs, developer, repo, id, jobId },
      isAuthorizedRepoPublisher
    );
    return 200;
  } catch (error: any) {
    console.error("nats catch", error?.toString?.() ?? String(error));
    return 200;
  }
};
