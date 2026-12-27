import type { Context } from "aws-lambda";
import { Jobs } from "./src/table/jobs.js";
import { deploy } from "./src/api/deploy.js";
import { verify } from "./src/api/verify.js";
import type { LogStream } from "@silvana-one/prover";

const MAX_JOB_AGE: number = 1000 * 60 * 60; // 60 minutes

export const run = async (event: any, context: Context) => {
  const brokerToken =
    event &&
    typeof event.brokerToken === "string" &&
    event.brokerToken.length > 0
      ? event.brokerToken
      : undefined;
  if (event && typeof event === "object") {
    if ("workerEnv" in event) delete event.workerEnv;
    if ("brokerToken" in event) delete event.brokerToken;
  }
  let success = false;
  const JobsTable = new Jobs(process.env.JOBS_TABLE!);
  const logStream: LogStream = {
    logGroupName: context.logGroupName,
    logStreamName: context.logStreamName,
    awsRequestId: context.awsRequestId,
  };
  const { command, id, jobId, developer, repo, args, chain } = event ?? {};
  try {
    console.log("deploy-worker", {
      command,
      id,
      jobId,
      developer,
      repo,
      chain,
    });
    if (command && id && jobId && developer && repo) {
      const job = await JobsTable.get({ id, jobId });
      if (job === undefined) throw new Error("job not found");

      if (job.jobStatus === "failed") {
        console.log("deploy-worker: job is failed, exiting");
        return false;
      }
      if (job.jobStatus === "finished" || job.jobStatus === "used") {
        console.log("deploy-worker: job is finished or used, exiting");
        return false;
      }
      if (Date.now() - job.timeCreated > MAX_JOB_AGE) {
        console.error("deploy-worker: job is too old, exiting");
        return false;
      }
      // LOW-1: Atomically claim created -> started so duplicate async deliveries never race
      const claimed = await JobsTable.updateStatus({
        id,
        jobId,
        status: "started",
        logStreams: [logStream],
        requiredStatus: "created",
      });
      if (!claimed) {
        console.error("deploy-worker: job already started or terminal, exiting");
        return false;
      }

      switch (command) {
        case "deploy": {
          success = await deploy({
            developer,
            repo,
            id,
            jobId,
            args,
            chain,
            brokerToken,
          });
          break;
        }

        case "verify": {
          success = await verify({
            developer,
            repo,
            id,
            jobId,
            args,
            chain,
            brokerToken,
          });
          break;
        }

        default: {
          console.error("deploy-worker: unsupported command:", command);
          await JobsTable.updateStatus({
            id,
            jobId,
            status: "failed",
            result: "deploy-worker: unsupported command",
            billedDuration: 0,
          });
        }
      }

      if (success === false) {
        console.error("deploy-worker: command finished with failure");
      }
    } else {
      console.error("deploy-worker: Wrong event format");
    }

    return {
      statusCode: 200,
      body: "ok",
    };
  } catch (error: any) {
    console.error("deploy-worker: catch", error?.toString?.() ?? String(error));
    if (id && jobId) {
      await JobsTable.updateStatus({
        id,
        jobId,
        status: "failed",
        result: "deploy-worker: catch error",
        billedDuration: 0,
      });
    }
    return {
      statusCode: 200,
      body: "error: deploy-worker run error",
    };
  }
};
