// Must be imported BEFORE any host module so src/lambda/lambda.ts (savedClientSend),
// src/api/cloud.ts (savedFetch), and sequencer.ts (presignS3Client) bind cleanly for offline Q3 tests
// without adding any test hooks or mutable setters to production code.

process.env.AWS_REGION ||= "eu-west-1";
process.env.AWS_ACCESS_KEY_ID ||= "AKIAOFFLINETEST00000";
process.env.AWS_SECRET_ACCESS_KEY ||= "offline-test-secret-key-0123456789abcdef";
process.env.JWT_PRIVATEKEY ||= "test-jwt-secret-key-offline-0123456789";
process.env.BUCKET ||= "zkcloudworker-storage-test";
process.env.VERIFICATION_BUCKET ||= "zkcloudworker-verification-test";
process.env.JOBS_TABLE ||= "jobs-test";
process.env.JOB_EVENTS_TABLE ||= "job-events-test";
process.env.KV_TABLE ||= "kv-test";
process.env.TRANSACTIONS_TABLE ||= "txs-test";
process.env.TASKS_TABLE ||= "tasks-test";
process.env.STEPS_TABLE ||= "steps-test";
process.env.PROOFS_TABLE ||= "proofs-test";
process.env.WORKERS_TABLE ||= "workers-test";
process.env.RATE_LIMIT_TABLE ||= "rate-limit-test";
process.env.STAGE ||= "dev";

import type { Context } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { LambdaClient } from "@aws-sdk/client-lambda";
import { S3Client } from "@aws-sdk/client-s3";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import { config as proverConfig } from "@silvana-one/prover";

export interface StoredS3Object {
  body: Buffer;
  contentType: string;
  metadata?: Record<string, string>;
}

export interface RecordedPresignedFetch {
  method: string;
  rawUrl: string;
  requestUrl: string;
  parsedHash: string;
  bucket: string;
  key: string;
  hasSigV4Params: boolean;
}

export interface RecordedAsyncLambdaCall {
  functionName: string;
  payload: any;
}

const TABLE_PK_COLUMNS: Record<string, string[]> = {
  "jobs-test": ["id", "jobId"],
  "job-events-test": ["jobId", "eventTime"],
  "kv-test": ["repoId", "keyId"],
  "txs-test": ["repoId", "txId"],
  "tasks-test": ["id", "taskId"],
  "steps-test": ["jobId", "stepId"],
  "proofs-test": ["jobId", "stepId"],
  "workers-test": ["developer", "repo"],
  "rate-limit-test": ["key"],
};

function makeItemKey(tableName: string, record: Record<string, any>): string {
  const cols = TABLE_PK_COLUMNS[tableName];
  if (cols) {
    return JSON.stringify(cols.map((c) => record[c]));
  }
  const sortedKeys = Object.keys(record).sort();
  return JSON.stringify(sortedKeys.map((k) => [k, record[k]]));
}

function conditionalCheckError(): Error {
  const err = new Error("The conditional request failed");
  err.name = "ConditionalCheckFailedException";
  return err;
}

function notFoundS3Error(): Error {
  const err: any = new Error("NotFound");
  err.name = "NotFound";
  err.$metadata = { httpStatusCode: 404 };
  return err;
}

function decodeS3PresignedUrl(rawUrl: string): {
  bucket: string;
  key: string;
  parsed: URL;
} {
  const parsed = new URL(rawUrl);
  const segments = parsed.pathname
    .replace(/^\/+/, "")
    .split("/")
    .map((s) => decodeURIComponent(s));
  const virtualHostMatch = /^([^.]+)\.s3[.-][^.]+\.amazonaws\.com$/i.exec(
    parsed.hostname
  );
  if (virtualHostMatch) {
    return {
      bucket: virtualHostMatch[1],
      key: segments.join("/"),
      parsed,
    };
  }
  // Path-style URL: https://s3.<region>.amazonaws.com/<bucket>/<key...>
  const [bucket, ...keySegments] = segments;
  return {
    bucket,
    key: keySegments.join("/"),
    parsed,
  };
}

export const mockAwsHarness = {
  active: false,
  tables: new Map<string, Map<string, Record<string, any>>>(),
  s3Objects: new Map<string, StoredS3Object>(),
  presignedFetches: [] as RecordedPresignedFetch[],
  asyncLambdaCalls: [] as RecordedAsyncLambdaCall[],
  sequencerCalls: 0,
  failNextSequencerCalls: 0,
  failNextDynamoCalls: 0,
  sequencerHandler: undefined as
    | ((event: any, context: Context) => Promise<any>)
    | undefined,

  reset() {
    this.tables.clear();
    this.s3Objects.clear();
    this.presignedFetches = [];
    this.asyncLambdaCalls = [];
    this.sequencerCalls = 0;
    this.failNextSequencerCalls = 0;
    this.failNextDynamoCalls = 0;
  },

  getTable(name: string): Map<string, Record<string, any>> {
    let t = this.tables.get(name);
    if (!t) {
      t = new Map();
      this.tables.set(name, t);
    }
    return t;
  },

  putTableItem(tableName: string, item: Record<string, any>) {
    this.getTable(tableName).set(makeItemKey(tableName, item), { ...item });
  },

  getTableItem(
    tableName: string,
    key: Record<string, any>
  ): Record<string, any> | undefined {
    return this.getTable(tableName).get(makeItemKey(tableName, key));
  },

  getS3Object(bucket: string, key: string): StoredS3Object | undefined {
    return this.s3Objects.get(`${bucket}\0${key}`);
  },

  putS3Object(bucket: string, key: string, obj: StoredS3Object) {
    this.s3Objects.set(`${bucket}\0${key}`, obj);
  },

  async withActive<T>(
    sequencerHandler: (event: any, context: Context) => Promise<any>,
    fn: () => Promise<T>
  ): Promise<T> {
    this.reset();
    const prevJwt = process.env.JWT_PRIVATEKEY;
    process.env.JWT_PRIVATEKEY ||= "test-jwt-secret-key-offline-0123456789";
    this.sequencerHandler = sequencerHandler;
    this.active = true;
    const prevNats = proverConfig.ZKCLOUDWORKER_NATS;
    (proverConfig as any).ZKCLOUDWORKER_NATS = "nats://127.0.0.1:1";
    try {
      return await fn();
    } finally {
      this.active = false;
      this.sequencerHandler = undefined;
      (proverConfig as any).ZKCLOUDWORKER_NATS = prevNats;
      if (prevJwt === undefined) {
        delete process.env.JWT_PRIVATEKEY;
      } else {
        process.env.JWT_PRIVATEKEY = prevJwt;
      }
    }
  },
};

const mockLambdaContext = {
  awsRequestId: "offline-mock-req-id",
  logGroupName: "/aws/lambda/zkcloudworker-dev-sequencer",
  logStreamName: "2026/12/27/[$LATEST]offline",
  functionName: "zkcloudworker-dev-sequencer",
  getRemainingTimeInMillis: () => 300_000,
} as unknown as Context;

const origLambdaSend = LambdaClient.prototype.send;
(LambdaClient.prototype as any).send = async function (
  command: any,
  ...rest: any[]
) {
  if (!mockAwsHarness.active) {
    return (origLambdaSend as any).apply(this, [command, ...rest]);
  }
  const input = command?.input ?? {};
  const fnName = String(input.FunctionName ?? "");
  const invocationType = input.InvocationType ?? "RequestResponse";
  const rawPayload = input.Payload;
  const payloadStr =
    typeof rawPayload === "string"
      ? rawPayload
      : rawPayload instanceof Uint8Array
      ? Buffer.from(rawPayload).toString("utf8")
      : "";
  const parsedPayload = payloadStr ? JSON.parse(payloadStr) : {};

  if (invocationType === "Event") {
    mockAwsHarness.asyncLambdaCalls.push({
      functionName: fnName,
      payload: parsedPayload,
    });
    return {
      StatusCode: 202,
      $metadata: { requestId: `mock-async-${mockAwsHarness.asyncLambdaCalls.length}` },
    };
  }

  if (fnName.endsWith("-sequencer")) {
    mockAwsHarness.sequencerCalls++;
    if (mockAwsHarness.failNextSequencerCalls > 0) {
      mockAwsHarness.failNextSequencerCalls--;
      throw new Error("Simulated sequencer Lambda throttle/timeout");
    }
    if (!mockAwsHarness.sequencerHandler) {
      throw new Error("mockAwsHarness.sequencerHandler not configured");
    }
    const res = await mockAwsHarness.sequencerHandler(
      parsedPayload,
      mockLambdaContext
    );
    return {
      StatusCode: 200,
      $metadata: { requestId: `mock-seq-${mockAwsHarness.sequencerCalls}` },
      Payload: Buffer.from(JSON.stringify(res), "utf8"),
    };
  }

  throw new Error(`Unexpected mocked RequestResponse Lambda call: ${fnName}`);
};

const origDynamoSend = DynamoDBClient.prototype.send;
(DynamoDBClient.prototype as any).send = async function (
  command: any,
  ...rest: any[]
) {
  if (!mockAwsHarness.active) {
    return (origDynamoSend as any).apply(this, [command, ...rest]);
  }
  if (mockAwsHarness.failNextDynamoCalls > 0) {
    mockAwsHarness.failNextDynamoCalls--;
    throw new Error("Simulated DynamoDB throttling error");
  }
  const cmdName = command?.constructor?.name ?? "";
  const input = command?.input ?? {};
  const tableName = String(input.TableName ?? "");
  const table = mockAwsHarness.getTable(tableName);

  if (cmdName === "PutItemCommand") {
    const item = unmarshall(input.Item);
    table.set(makeItemKey(tableName, item), item);
    return {};
  }

  if (cmdName === "GetItemCommand") {
    const key = unmarshall(input.Key);
    const item = table.get(makeItemKey(tableName, key));
    return {
      Item: item ? marshall(item, { removeUndefinedValues: true }) : undefined,
    };
  }

  if (cmdName === "DeleteItemCommand") {
    const key = unmarshall(input.Key);
    const mapKey = makeItemKey(tableName, key);
    const existing = table.get(mapKey);
    const cond: string | undefined = input.ConditionExpression;
    if (cond) {
      const vals = input.ExpressionAttributeValues
        ? unmarshall(input.ExpressionAttributeValues)
        : {};
      if (cond.includes("attribute_not_exists(taskId)")) {
        if (
          existing &&
          (existing.developer !== vals[":d"] || existing.repo !== vals[":r"])
        ) {
          throw conditionalCheckError();
        }
      } else if (cond.includes("developer = :d AND repo = :r")) {
        if (
          !existing ||
          existing.developer !== vals[":d"] ||
          existing.repo !== vals[":r"]
        ) {
          throw conditionalCheckError();
        }
      }
    }
    table.delete(mapKey);
    return {};
  }

  if (cmdName === "UpdateItemCommand") {
    const key = unmarshall(input.Key);
    const mapKey = makeItemKey(tableName, key);
    const existing = table.get(mapKey);
    const names: Record<string, string> = input.ExpressionAttributeNames ?? {};
    const vals: Record<string, any> = input.ExpressionAttributeValues
      ? unmarshall(input.ExpressionAttributeValues)
      : {};
    const expr: string = input.UpdateExpression ?? "";
    const cond: string = input.ConditionExpression ?? "";

    // Atomic counter increment (managedTasksCount / childJobsCount / deployerLeaseCount)
    const counterMatch =
      /^SET\s+(#\w+)\s*=\s*if_not_exists\(\1,\s*:zero\)\s*\+\s*:one$/i.exec(
        expr.trim()
      );
    if (counterMatch) {
      if (!existing) throw conditionalCheckError();
      const attrName = names[counterMatch[1]] ?? counterMatch[1];
      const cur = typeof existing[attrName] === "number" ? existing[attrName] : 0;
      if (cond.includes("< :max") && cur >= Number(vals[":max"])) {
        throw conditionalCheckError();
      }
      const updated = { ...existing, [attrName]: cur + Number(vals[":one"]) };
      table.set(mapKey, updated);
      return {
        Attributes: marshall(updated, { removeUndefinedValues: true }),
      };
    }

    // Generic SET clauses (e.g. workerLifecycle start / Jobs.updateStatus)
    if (cond.includes("attribute_exists(id)") && !existing) {
      throw conditionalCheckError();
    }
    if (
      cond.includes("#S = :created") &&
      existing?.jobStatus !== vals[":created"]
    ) {
      throw conditionalCheckError();
    }
    if (
      cond.includes("attribute_not_exists(#WS)") &&
      existing?.workerStartedAt !== undefined
    ) {
      throw conditionalCheckError();
    }
    const updated: Record<string, any> = existing ? { ...existing } : { ...key };
    if (expr.trim().toUpperCase().startsWith("SET ")) {
      const assignments = expr.trim().slice(4).split(",");
      for (const rawAssign of assignments) {
        const eqIdx = rawAssign.indexOf("=");
        if (eqIdx === -1) continue;
        const lhs = rawAssign.slice(0, eqIdx).trim();
        const rhs = rawAssign.slice(eqIdx + 1).trim();
        const attrName = names[lhs] ?? lhs;
        if (rhs in vals) {
          updated[attrName] = vals[rhs];
        }
      }
    }
    table.set(mapKey, updated);
    return {
      Attributes: marshall(updated, { removeUndefinedValues: true }),
    };
  }

  if (cmdName === "QueryCommand") {
    const cond: string = input.KeyConditionExpression ?? "";
    const vals = input.ExpressionAttributeValues
      ? unmarshall(input.ExpressionAttributeValues)
      : {};
    const eqMatch = /^(\w+)\s*=\s*(:\w+)$/.exec(cond.trim());
    const matched: Record<string, any>[] = [];
    for (const item of table.values()) {
      if (eqMatch) {
        const [, attr, placeholder] = eqMatch;
        if (item[attr] === vals[placeholder]) matched.push(item);
      } else {
        matched.push(item);
      }
    }
    return {
      Items: matched.map((it) => marshall(it, { removeUndefinedValues: true })),
    };
  }

  if (cmdName === "ScanCommand") {
    return {
      Items: [...table.values()].map((it) =>
        marshall(it, { removeUndefinedValues: true })
      ),
    };
  }

  throw new Error(`Unsupported mocked DynamoDB command: ${cmdName}`);
};

const origS3Send = S3Client.prototype.send;
(S3Client.prototype as any).send = async function (
  command: any,
  ...rest: any[]
) {
  if (!mockAwsHarness.active) {
    return (origS3Send as any).apply(this, [command, ...rest]);
  }
  const cmdName = command?.constructor?.name ?? "";
  const input = command?.input ?? {};
  const bucket = String(input.Bucket ?? "");
  const key = String(input.Key ?? "");
  const objKey = `${bucket}\0${key}`;

  if (cmdName === "HeadObjectCommand") {
    const obj = mockAwsHarness.s3Objects.get(objKey);
    if (!obj) throw notFoundS3Error();
    return {
      ContentType: obj.contentType,
      ContentLength: obj.body.byteLength,
      Metadata: obj.metadata,
    };
  }

  if (cmdName === "PutObjectCommand") {
    const rawBody = input.Body;
    const body = Buffer.isBuffer(rawBody)
      ? Buffer.from(rawBody)
      : rawBody instanceof Uint8Array
      ? Buffer.from(rawBody)
      : Buffer.from(String(rawBody ?? ""), "utf8");
    mockAwsHarness.s3Objects.set(objKey, {
      body,
      contentType: input.ContentType ?? "application/octet-stream",
      metadata: input.Metadata ? { ...input.Metadata } : undefined,
    });
    return {};
  }

  if (cmdName === "GetObjectCommand") {
    const obj = mockAwsHarness.s3Objects.get(objKey);
    if (!obj) throw notFoundS3Error();
    return {
      ContentType: obj.contentType,
      ContentLength: obj.body.byteLength,
      Metadata: obj.metadata,
      Body: {
        transformToString: async () => obj.body.toString("utf8"),
        transformToByteArray: async () => new Uint8Array(obj.body),
      },
    };
  }

  if (cmdName === "DeleteObjectCommand") {
    mockAwsHarness.s3Objects.delete(objKey);
    return {};
  }

  throw new Error(`Unsupported mocked S3 command: ${cmdName}`);
};

const origFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const rawUrl = typeof input === "string" ? input : input?.url ?? String(input);
  if (mockAwsHarness.active) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(rawUrl);
    } catch {
      parsed = undefined;
    }
    if (parsed && parsed.hostname.endsWith(".amazonaws.com")) {
      const method = (init?.method ?? "GET").toUpperCase();
      const { bucket, key } = decodeS3PresignedUrl(rawUrl);
      const requestUrl = new Request(rawUrl).url;
      const hasSigV4Params =
        parsed.searchParams.get("X-Amz-Algorithm") === "AWS4-HMAC-SHA256" &&
        Boolean(parsed.searchParams.get("X-Amz-Signature")) &&
        Boolean(parsed.searchParams.get("X-Amz-Credential"));
      mockAwsHarness.presignedFetches.push({
        method,
        rawUrl,
        requestUrl,
        parsedHash: parsed.hash,
        bucket,
        key,
        hasSigV4Params,
      });

      if (method === "PUT") {
        const rawBody = init?.body as any;
        const buf = Buffer.isBuffer(rawBody)
          ? Buffer.from(rawBody)
          : rawBody instanceof Uint8Array
          ? Buffer.from(rawBody)
          : Buffer.from(String(rawBody ?? ""), "utf8");
        mockAwsHarness.putS3Object(bucket, key, {
          body: buf,
          contentType: "application/octet-stream",
        });
        return new Response("", { status: 200 });
      }
      if (method === "GET") {
        const obj = mockAwsHarness.getS3Object(bucket, key);
        if (!obj) return new Response("Not Found", { status: 404 });
        return new Response(new Uint8Array(obj.body), {
          status: 200,
          headers: { "content-type": obj.contentType },
        });
      }
    }
  }
  return origFetch(input, init);
}) as typeof globalThis.fetch;
