import {
  CloudWatchLogsClient,
  GetLogEventsCommand,
} from "@aws-sdk/client-cloudwatch-logs";
import { LogStream } from "@silvana-one/prover";

const AWS_REQUEST_ID_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// M6: Restrict job log reads to worker/step/deploy/sequencer log groups only (never control-plane Lambdas)
export const ALLOWED_LOG_GROUP_REGEX =
  /^\/aws\/lambda\/zkcloudworker-[A-Za-z0-9_-]+-(worker-devnet|worker-mainnet|step-devnet|step-mainnet|deploy|sequencer)$/;

export async function getLogs(
  logStreams: LogStream[] | undefined
): Promise<{ logs: string[]; isFullLog: boolean }> {
  if (logStreams === undefined) return { logs: [], isFullLog: false };
  if (Array.isArray(logStreams) === false)
    return { logs: [], isFullLog: false };
  if (logStreams.length === 0) return { logs: [], isFullLog: false };
  const result: string[] = [];
  const options = {};
  let isFullLog = true;

  try {
    const client = new CloudWatchLogsClient(options);
    for (const log of logStreams) {
      if (
        !log ||
        typeof log.logGroupName !== "string" ||
        !ALLOWED_LOG_GROUP_REGEX.test(log.logGroupName) ||
        typeof log.logStreamName !== "string" ||
        log.logStreamName.length === 0 ||
        typeof log.awsRequestId !== "string" ||
        !AWS_REQUEST_ID_UUID_REGEX.test(log.awsRequestId)
      ) {
        console.error("getLogs: skipping invalid logStream entry", {
          logGroupName: log?.logGroupName,
          hasStream: Boolean(log?.logStreamName),
          validRequestId:
            typeof log?.awsRequestId === "string" &&
            AWS_REQUEST_ID_UUID_REGEX.test(log.awsRequestId),
        });
        isFullLog = false;
        continue;
      }

      const command = new GetLogEventsCommand({
        logGroupName: log.logGroupName,
        logStreamName: log.logStreamName,
      });

      const data = await client.send(command);

      console.log(
        "getLogs",
        data.$metadata,
        data.nextBackwardToken,
        data.nextForwardToken
      );

      if (data.events !== undefined) {
        const searchString = log.awsRequestId + "\t";
        const events = data.events
          .filter((event) => event.message?.includes(searchString))
          .map((event) => event.message?.replace(searchString, "") as string);
        isFullLog =
          isFullLog && events.some((line) => line.includes("Billed Duration"));
        result.push(...events);
      }
    }
    return { logs: result, isFullLog };
  } catch (error: any) {
    console.error("getLogs error:", error);
    return { logs: [], isFullLog: false };
  }
}
