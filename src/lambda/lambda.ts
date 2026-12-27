import {
  LambdaClient,
  InvokeCommand,
  InvokeCommandInput,
} from "@aws-sdk/client-lambda";

// H3 + CRITICAL-4(b) + CRITICAL-5: Capture singleton LambdaClient, bound send, and intrinsics at module load
// before any untrusted agent can monkey-patch prototypes or externalized @aws-sdk/client-lambda.
const savedJsonParse = JSON.parse;
const savedBufferFrom = Buffer.from.bind(Buffer);
const textDecoderInstance = new TextDecoder("utf-8");
const savedTextDecode = TextDecoder.prototype.decode.bind(textDecoderInstance);
const savedAbortTimeout = AbortSignal.timeout.bind(AbortSignal);
const sharedLambdaClient = new LambdaClient();
const savedClientSend = sharedLambdaClient.send.bind(sharedLambdaClient);

function lambdaFunctionName(name: string): string {
  const stage = process.env.STAGE || "dev";
  return `zkcloudworker-${stage}-${name}`;
}

export async function callLambda(
  name: string,
  payload: any,
  attempt: number = 0
): Promise<boolean> {
  try {
    if (attempt > 0) console.log("Attempt:", attempt);

    const params: InvokeCommandInput = {
      FunctionName: lambdaFunctionName(name),
      InvocationType: "Event",
      Payload: payload,
    } as InvokeCommandInput;
    const command = new InvokeCommand(params);
    const result = await savedClientSend(command);
    console.log("Lambda call:", name, "id:", result.$metadata.requestId);
    if (
      result.FunctionError ||
      result.StatusCode !== 202 ||
      result.$metadata.requestId === undefined
    ) {
      console.error("Lambda call error:", result);
      return false;
    }
    if (attempt > 0) console.log("Lambda call result:", result);
    await sleep(500);
    return true;
  } catch (error: any) {
    console.error("Error: Lambda call", name, error);
    return false;
  }
}

export async function callLambdaSync<T = any>(
  name: string,
  payload: string,
  timeoutMs: number = 26_000
): Promise<T | undefined> {
  try {
    const params: InvokeCommandInput = {
      FunctionName: lambdaFunctionName(name),
      InvocationType: "RequestResponse",
      Payload: savedBufferFrom(payload, "utf8"),
    };
    const command = new InvokeCommand(params);
    const result = await savedClientSend(command, {
      abortSignal: savedAbortTimeout(timeoutMs),
    });
    console.log("Lambda sync call:", name, "id:", result.$metadata.requestId);
    if (result.FunctionError) {
      console.error("Lambda sync call FunctionError:", result.FunctionError);
      return undefined;
    }
    if (!result.Payload) return undefined;
    const text = savedTextDecode(result.Payload);
    return savedJsonParse(text) as T;
  } catch (error: any) {
    console.error("Error: callLambdaSync", name, error?.message ?? error);
    return undefined;
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
