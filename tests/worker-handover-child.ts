// Must import aws-mock-harness FIRST so Lambda/DynamoDB/S3/fetch mocks bind before host modules load.
import { mockAwsHarness } from "./aws-mock-harness.js";
import fs from "node:fs";
import type { Context } from "aws-lambda";
import { worker } from "../zkcloudworker.js";
import { run as sequencerRun } from "../sequencer.js";

interface ChildStep {
  putWorkers?: Array<Record<string, any>>;
  putJobs?: Array<Record<string, any>>;
  putKv?: Array<Record<string, any>>;
  failNextSequencerCalls?: number;
  dropNextSequencerResponses?: number;
  overrideNextSequencerResponse?: any;
  failNextAsyncLambdaCalls?: number;
  event: Record<string, any>;
  waitAfterMs?: number;
}

interface ChildConfig {
  initialTables?: Record<string, Array<Record<string, any>>>;
  steps: ChildStep[];
}

function serializeTables(): Record<string, Array<Record<string, any>>> {
  const out: Record<string, Array<Record<string, any>>> = {};
  for (const [tableName, tableMap] of mockAwsHarness.tables.entries()) {
    out[tableName] = [...tableMap.values()].map((item) => {
      const copy: Record<string, any> = {};
      for (const [k, v] of Object.entries(item)) {
        copy[k] = v instanceof Set ? [...v] : v;
      }
      return copy;
    });
  }
  return out;
}

async function main() {
  const configPath = process.argv[2];
  const statePath = process.argv[3];
  if (!configPath || !statePath) {
    throw new Error("Usage: worker-handover-child.js <configPath> <statePath>");
  }
  const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as ChildConfig;
  const stepResults: any[] = [];

  const writeSnapshot = () => {
    fs.writeFileSync(
      statePath,
      JSON.stringify(
        {
          tables: serializeTables(),
          asyncLambdaCalls: mockAwsHarness.asyncLambdaCalls,
          sequencerActionLog: mockAwsHarness.sequencerActionLog,
          stepResults,
        },
        null,
        2
      ),
      "utf8"
    );
  };

  const mockWorkerContext = {
    awsRequestId: "child-worker-req-1",
    logGroupName: "/aws/lambda/zkcloudworker-dev-worker-devnet",
    logStreamName: "2026/12/29/[$LATEST]child-test",
    functionName: "zkcloudworker-dev-worker-devnet",
    getRemainingTimeInMillis: () => 890_000,
  } as unknown as Context;

  await mockAwsHarness.withActive(
    async (ev, ctx) => {
      const res = await sequencerRun(ev, ctx);
      writeSnapshot();
      return res;
    },
    async () => {
      if (config.initialTables) {
        for (const [tableName, rows] of Object.entries(config.initialTables)) {
          for (const row of rows) {
            mockAwsHarness.putTableItem(tableName, row);
          }
        }
      }
      writeSnapshot();

      for (const step of config.steps) {
        if (step.putWorkers) {
          for (const item of step.putWorkers) {
            mockAwsHarness.putTableItem(process.env.WORKERS_TABLE!, item);
          }
        }
        if (step.putJobs) {
          for (const item of step.putJobs) {
            mockAwsHarness.putTableItem(process.env.JOBS_TABLE!, item);
          }
        }
        if (step.putKv) {
          for (const item of step.putKv) {
            mockAwsHarness.putTableItem(process.env.KV_TABLE!, item);
          }
        }
        if (step.failNextSequencerCalls !== undefined) {
          mockAwsHarness.failNextSequencerCalls = step.failNextSequencerCalls;
        }
        if (step.dropNextSequencerResponses !== undefined) {
          mockAwsHarness.dropNextSequencerResponses =
            step.dropNextSequencerResponses;
        }
        if (step.overrideNextSequencerResponse !== undefined) {
          mockAwsHarness.overrideNextSequencerResponse =
            step.overrideNextSequencerResponse;
        }
        if (step.failNextAsyncLambdaCalls !== undefined) {
          mockAwsHarness.failNextAsyncLambdaCalls =
            step.failNextAsyncLambdaCalls;
        }
        const res = await worker(step.event, mockWorkerContext);
        stepResults.push(res);
        writeSnapshot();
        if (step.waitAfterMs && step.waitAfterMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, step.waitAfterMs));
        }
      }
    }
  );
}

main().catch((err) => {
  console.error("worker-handover-child fatal:", err);
  process.exit(2);
});
