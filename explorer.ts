import { Context } from "aws-lambda";
import { Sequencer } from "./src/api/sequencer.js";
import { Jobs } from "./src/table/jobs.js";
import { JobData } from "@silvana-one/prover";
import { getLogs } from "./src/api/logs.js";
import { Workers } from "./src/table/workers.js";
import { getBalance, getBalances } from "./src/table/balance.js";
import { rateLimit, initializeRateLimiter } from "./src/api/rate-limit.js";
import { Deployments } from "./src/table/deployments.js";
import {
  stripInternalJobFields,
  timingSafeStringEqual,
} from "./src/api/job-auth.js";
const DEPLOYMENTS_TABLE = process.env.DEPLOYMENTS_TABLE!;

initializeRateLimiter({
  name: "explorer",
  points: 360,
  duration: 60,
});

type Command =
  | "balance"
  | "balances"
  | "agent"
  | "agents"
  | "jobResult"
  | "queryBilling";

interface BalanceRequest {
  id: string;
}

interface JobResultRequest {
  id: string;
  jobId: string;
  includeLogs: boolean;
}

interface AgentRequest {
  developer: string;
  repo: string;
}

const EXPLORER_API_KEY = process.env.EXPLORER_API_KEY;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Credentials": true,
};

const api = async (event: any, _context: Context) => {
  const ip = event?.requestContext?.identity?.sourceIp ?? "no-ip";
  try {
    if (!EXPLORER_API_KEY || EXPLORER_API_KEY.trim() === "") {
      console.error("explorer: EXPLORER_API_KEY is not configured");
      return {
        statusCode: 500,
        headers: CORS_HEADERS,
        body: "error: service misconfigured",
      };
    }
    const body = JSON.parse(event.body);
    if (!timingSafeStringEqual(body?.auth, EXPLORER_API_KEY)) {
      console.error("explorer: wrong api key", { ip });
      return {
        statusCode: 400,
        headers: CORS_HEADERS,
        body: "error: wrong api key",
      };
    }
    if (
      await rateLimit({
        name: "explorer",
        key: "explorer",
      })
    ) {
      console.error("explorer rate limit", ip);
      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: "error: rate limit exceeded",
      };
    }

    if (body && body.command) {
      const { command, data } = body;
      console.log("explorer: command", command, data);

      switch (command) {
        case "balance": {
          if (!data) throw new Error("No data");
          const { id } = data as BalanceRequest;
          const balance = await getBalance(id);
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: balance.toString(),
          };
        }

        case "balances": {
          const balances = await getBalances();
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: JSON.stringify({ balances }, null, 2),
          };
        }

        case "queryBilling": {
          const jobsTable = new Jobs(process.env.JOBS_TABLE!);
          if (!data) throw new Error("No data");
          const { id } = data as BalanceRequest;
          const billingResult = await jobsTable.queryBilling(id);
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body:
              billingResult === undefined
                ? "error"
                : JSON.stringify(billingResult, null, 2) ?? "error",
          };
        }

        case "deployments": {
          const deploymentsTable = new Deployments(DEPLOYMENTS_TABLE);
          if (!data) throw new Error("No data");
          const { developer, repo } = data as AgentRequest;
          const deployments = await deploymentsTable.queryDeployments({
            developer,
            repo,
          });
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body:
              deployments === undefined
                ? "error"
                : JSON.stringify(deployments, null, 2) ?? "error",
          };
        }

        case "agent": {
          if (!data) throw new Error("No data");
          const { developer, repo } = data as AgentRequest;
          const workersTable = new Workers(process.env.WORKERS_TABLE!);
          const result = await workersTable.get({
            developer,
            repo,
          });
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body:
              result === undefined
                ? "error"
                : JSON.stringify(result, null, 2) ?? "error",
          };
        }

        case "agents": {
          const workersTable = new Workers(process.env.WORKERS_TABLE!);
          const agents = await workersTable.scan();
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: JSON.stringify({ agents }, null, 2),
          };
        }

        case "jobResult": {
          if (!data) throw new Error("No data");
          const { id, jobId, includeLogs } = data as JobResultRequest;
          if (jobId === undefined) {
            console.error("No jobId");
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: "error: No jobId",
            };
          }
          const sequencer = new Sequencer({
            jobsTable: process.env.JOBS_TABLE!,
            stepsTable: process.env.STEPS_TABLE!,
            proofsTable: process.env.PROOFS_TABLE!,
            id,
            jobId,
          });
          const jobResult = await sequencer.getJobStatus(includeLogs ?? false);
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: JSON.stringify(jobResult, null, 2) ?? "error",
          };
        }

        case "job": {
          if (!data) throw new Error("No data");
          const { jobId, includeLogs } = data as JobResultRequest;
          if (jobId === undefined) {
            console.error("No jobId");
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: "error: No jobId",
            };
          }
          console.log("jobId", jobId);
          const JobsTable = new Jobs(process.env.JOBS_TABLE!);
          const jobs: JobData[] = await JobsTable.queryData(
            "jobId = :id",
            {
              ":id": jobId,
            },
            "",
            "JobIdIndex"
          );
          console.log("jobs", jobs.map(stripInternalJobFields));
          if (jobs.length < 1) {
            console.error("No jobId");
            return {
              statusCode: 200,
              headers: CORS_HEADERS,
              body: "error: No such job",
            };
          }
          const job = stripInternalJobFields(jobs[0]);

          if (includeLogs) {
            const { logs, isFullLog } = await getLogs([
              ...(job.logStreams ?? []),
            ]);
            job.logs = logs;
            job.isFullLog = isFullLog;
          }
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: JSON.stringify(job, null, 2) ?? "error",
          };
        }

        default:
          console.error("explorer: wrong command", { command });
          return {
            statusCode: 200,
            headers: CORS_HEADERS,
            body: "error: wrong command",
          };
      }
    }

    return {
      statusCode: 400,
      headers: CORS_HEADERS,
      body: "error: wrong payload",
    };
  } catch (error: any) {
    console.error("explorer: catch", error.toString());
    return {
      statusCode: 200,
      headers: CORS_HEADERS,
      body:
        "error: " +
        (error?.message ? String(error.message) : "unknown error 27"),
    };
  }
};

export { api };
