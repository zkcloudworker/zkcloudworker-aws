import { Table } from "./table.js";
import {
  JobData,
  JobStatus,
  makeString,
  LogStream,
  JobEvent,
  sleep,
} from "@silvana-one/prover";
import { CanonicalBlockchain } from "@silvana-one/api";
import { stringHash } from "../api/hash.js";
import {
  computeChargeToken,
  InternalJobData,
  stripInternalJobFields,
} from "../api/job-auth.js";
import { publishJobStatus } from "../publish/publish.js";

const JOB_EVENTS_TABLE = process.env.JOB_EVENTS_TABLE!;

export class JobEvents extends Table<JobEvent> {}

export class Jobs extends Table<JobData> {
  public async createJob(params: {
    id: string;
    developer: string;
    repo: string;
    taskId?: string;
    task?: string;
    userId?: string;
    args?: string;
    metadata?: string;
    chain: CanonicalBlockchain;
    filename?: string;
    timeCreated?: number;
    txNumber: number;
    logStreams: LogStream[];
    status?: JobStatus;
    result?: string;
    billedDuration?: number;
    jobId?: string;
    timeFinished?: number;
    parentJobId?: string;
    spawnDepth?: number;
  }): Promise<string | undefined> {
    const {
      id,
      developer,
      repo,
      taskId,
      filename,
      task,
      userId,
      args,
      metadata,
      chain,
      logStreams,
      status,
      result,
      billedDuration,
      timeFinished,
      parentJobId,
      spawnDepth,
    } = params;
    const timeCreated: number = params.timeCreated ?? Date.now();
    const jobId: string =
      params.jobId ??
      "sk" +
        stringHash(
          JSON.stringify({
            id,
            developer,
            repo,
            chain,
            timeCreated,
            salt: makeString(32),
          })
        );
    const chargeToken = computeChargeToken(id, jobId);
    const item: InternalJobData = {
      id,
      jobId,
      developer,
      repo,
      taskId,
      task,
      userId,
      args,
      metadata,
      chain,
      filename,
      txNumber: params.txNumber,
      timeCreated,
      jobStatus: status ?? ("created" as JobStatus),
      logStreams,
      result,
      billedDuration,
      timeFinished,
      chargeToken,
      parentJobId,
      spawnDepth,
    };
    try {
      const event = {
        jobId,
        eventTime: timeCreated,
        jobStatus: status ?? ("created" as JobStatus),
      };
      await this.create(item);
      await publishJobStatus({
        job: stripInternalJobFields(item),
        event,
        publishFull: true,
      });

      return jobId;
    } catch (error: any) {
      console.error("Error: Jobs: createJob", error);
      return undefined;
    }
  }

  public async updateStatus(params: {
    id: string;
    jobId: string;
    status: JobStatus;
    result?: string;
    logStreams?: LogStream[];
    maxAttempts?: number;
    billedDuration?: number;
    requiredStatus?: JobStatus;
  }): Promise<boolean> {
    const {
      id,
      jobId,
      status,
      result,
      logStreams,
      billedDuration,
      maxAttempts,
      requiredStatus,
    } = params;
    if (
      status === "finished" &&
      (result === undefined ||
        billedDuration === undefined ||
        maxAttempts === undefined)
    )
      throw new Error(
        "result, maxAttempts, logStreams and billingDuration are required for finished jobs"
      );
    if (status === "started" && logStreams === undefined)
      throw new Error("logStreams is required for started jobs");

    const time: number = Date.now();
    try {
      const names: Record<string, string> = { "#S": "jobStatus" };
      const values: Record<string, any> = { ":status": status, ":time": time };
      const setClauses: string[] = ["#S = :status"];
      let conditionExpression: string | undefined = undefined;
      if (requiredStatus !== undefined) {
        values[":requiredStatus"] = requiredStatus;
        conditionExpression = "#S = :requiredStatus";
      }

      if (status === "finished") {
        names["#T"] = "timeFinished";
      } else if (status === "started") {
        names["#T"] = "timeStarted";
      } else if (status === "used") {
        names["#T"] = "timeUsed";
      } else {
        names["#T"] = "timeFailed";
      }
      setClauses.push("#T = :time");

      if (result !== undefined) {
        names["#R"] = "result";
        values[":result"] = result;
        setClauses.push("#R = :result");
      }
      if (billedDuration !== undefined) {
        names["#B"] = "billedDuration";
        values[":billedDuration"] = billedDuration;
        setClauses.push("#B = :billedDuration");
      }
      if (maxAttempts !== undefined) {
        names["#M"] = "maxAttempts";
        values[":maxAttempts"] = maxAttempts;
        setClauses.push("#M = :maxAttempts");
      }
      if (logStreams !== undefined) {
        names["#L"] = "logStreams";
        values[":logStreams"] = logStreams;
        setClauses.push("#L = :logStreams");
      }
      if (status === "used" && result !== undefined) {
        names["#TF"] = "timeFinished";
        setClauses.push("#TF = :time");
      }

      // Use ReturnValues: "NONE" so DynamoDB dynamodb:Attributes IAM restrictions succeed,
      // and pass rethrowOnError=true (HIGH-2) so ConditionalCheckFailedException is never swallowed.
      await this.updateData(
        { id, jobId },
        names,
        values,
        `set ${setClauses.join(", ")}`,
        conditionExpression,
        "NONE",
        true
      );
      await sleep(100);
      const job = await this.get({
        id,
        jobId,
      });
      if (job === undefined)
        throw new Error("Job not found after updateStatus");
      if (job.jobStatus !== status)
        console.error(
          "Error: Jobs: updateStatus: jobStatus mismatch",
          job.jobStatus,
          status
        );
      const jobEvents = new JobEvents(JOB_EVENTS_TABLE);
      const event: JobEvent = {
        jobId,
        eventTime: time,
        jobStatus: status,
        result,
      };
      await publishJobStatus({ job: stripInternalJobFields(job), event });
      await jobEvents.create(event);
      return true;
    } catch (error: any) {
      if (
        requiredStatus !== undefined &&
        error?.name === "ConditionalCheckFailedException"
      ) {
        return false;
      }
      console.error("Error: Jobs: updateStatus", error);
      return false;
    }
  }

  public async queryBilling(id: string): Promise<JobData[]> {
    return await this.queryData(
      "id = :id",
      { ":id": id },
      "id, billedDuration, timeCreated, timeFinished, jobStatus, jobName, task"
    );
  }
}
