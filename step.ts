import type { Context } from "aws-lambda";
import { StepsData } from "./src/model/stepsData.js";
import { runStep } from "./src/api/step.js";
import { LogStream } from "@silvana-one/prover";
import { getWorker, isContainerTainted } from "./src/api/worker.js";
import { StepCloudWorker } from "./src/api/cloud.js";
import { callLambdaSync } from "./src/lambda/lambda.js";
import { runIsolatedChildCall } from "./src/lambda/permission.js";
import { createHardKillWatchdog, HardKillWatchdog } from "./src/lambda/watchdog.js";
import { serializeSafeJson } from "./src/api/job-auth.js";

// R9 CRITICAL-2: Child-process entry point for non-DFST steps running under Node 26 --permission
export async function runStepForChild(payload: {
  step: StepsData;
  envToken?: string;
  brokerToken?: string;
}): Promise<{
  ok: boolean;
  result?: string;
  error?: string;
  refused?: boolean;
}> {
  let restoreEnv: (() => void) | undefined;
  try {
    const cloud = new StepCloudWorker(payload.step, payload.brokerToken);
    const workerRes = await getWorker({
      developer: payload.step.developer,
      repo: payload.step.repo,
      cloud,
      id: payload.step.id,
      jobId: payload.step.jobId,
      envToken: payload.envToken,
    });
    restoreEnv = workerRes.restoreEnv;
    const { worker, error, refused } = workerRes;
    if (worker === undefined) {
      return {
        ok: false,
        error: error ?? "step: worker not found",
        refused: Boolean(refused),
      };
    }
    const stepOutcome = await runStep(payload.step, worker);
    if (stepOutcome.ok) {
      return { ok: true, result: stepOutcome.result };
    }
    return { ok: false, error: stepOutcome.error };
  } catch (error: any) {
    return {
      ok: false,
      error:
        error?.message && typeof error.message === "string"
          ? `step error: ${error.message}`
          : "step error",
    };
  } finally {
    try {
      restoreEnv?.();
    } catch {}
  }
}

// CRITICAL-5: Capture native exit/kill bindings at module init so untrusted agents cannot hijack process.exit/process.reallyExit
const savedReallyExit: ((code?: number) => never) | undefined =
  typeof (process as any).reallyExit === "function"
    ? (process as any).reallyExit.bind(process)
    : undefined;
const savedProcessExit = process.exit.bind(process);
const savedProcessKill = process.kill.bind(process);
const savedPid = process.pid;

function terminateContainerHard(): never {
  try {
    if (savedReallyExit) savedReallyExit(1);
    savedProcessExit(1);
  } finally {
    savedProcessKill(savedPid, "SIGKILL");
  }
  throw new Error("unreachable");
}

const run = async (event: any, context: Context) => {
  const envToken =
    event && typeof event.envToken === "string" && event.envToken.length > 0
      ? event.envToken
      : undefined;
  const lifecycleToken =
    event &&
    typeof event.lifecycleToken === "string" &&
    event.lifecycleToken.length > 0
      ? event.lifecycleToken
      : undefined;
  const brokerToken =
    event &&
    typeof event.brokerToken === "string" &&
    event.brokerToken.length > 0
      ? event.brokerToken
      : undefined;
  if (event && typeof event === "object") {
    if ("envToken" in event) delete event.envToken;
    if ("lifecycleToken" in event) delete event.lifecycleToken;
    if ("brokerToken" in event) delete event.brokerToken;
    if ("workerEnv" in event) delete event.workerEnv;
  }

  if (event?.stepData === undefined || !lifecycleToken || !brokerToken) {
    console.error("step: missing event.stepData, lifecycleToken, or brokerToken");
    return {
      statusCode: 200,
      body: "sequencer step error",
    };
  }
  const logStream: LogStream = {
    logGroupName: context.logGroupName,
    logStreamName: context.logStreamName,
    awsRequestId: context.awsRequestId,
  };

  const step = event.stepData as StepsData;
  step.logStreams = step.logStreams
    ? [...step.logStreams, logStream]
    : [logStream];
  console.log("step", {
    jobId: step.jobId,
    stepId: step.stepId,
    developer: step.developer,
    repo: step.repo,
    task: step.task,
    metadata: step.metadata,
    logStreams: step.logStreams,
  });
  let restoreEnv: (() => void) | undefined;
  let cloud: StepCloudWorker | undefined;
  let shouldRestart = false;
  let stepLifecycleStarted = false;
  let watchdog: HardKillWatchdog | undefined;
  try {
    // CRITICAL-4 + CRITICAL-5: Start step via trusted sequencer broker with separate step-lifecycle token
    const startRes = await callLambdaSync<{
      ok?: boolean;
      maxAttemptsReached?: boolean;
      error?: string;
    }>(
      "sequencer",
      serializeSafeJson({
        task: "stepLifecycle",
        action: "start",
        id: step.id,
        jobId: step.jobId,
        stepId: step.stepId,
        developer: step.developer,
        repo: step.repo,
        chain: step.chain,
        lifecycleToken,
        logStreams: step.logStreams,
      }),
      15_000
    );
    if (!startRes?.ok) {
      console.error("step: brokered start rejected", startRes);
      return {
        statusCode: 200,
        body: "sequencer step error",
      };
    }
    stepLifecycleStarted = true;

    // CRITICAL-4(b): Spawn isolated V8 watchdog thread BEFORE importing/running any untrusted agent code
    watchdog = createHardKillWatchdog();

    // R9 CRITICAL-2: Isolate non-DFST step execution in a Node 26 --permission --allow-worker child
    // process (zero --allow-child-process, zero write access to /mnt/efs/worker/** or DFST cache).
    if (step.developer !== "DFST") {
      const remainingMs =
        typeof context?.getRemainingTimeInMillis === "function"
          ? context.getRemainingTimeInMillis()
          : 270_000;
      const childRes = await runIsolatedChildCall<
        { step: StepsData; envToken?: string; brokerToken?: string },
        { ok: boolean; result?: string; error?: string; refused?: boolean }
      >({
        developer: step.developer,
        repo: step.repo,
        entryModuleUrl: import.meta.url,
        exportFnName: "runStepForChild",
        payload: { step, envToken, brokerToken },
        timeoutMs: Math.max(10_000, remainingMs - 30_000),
      });
      const stepOutcome = childRes.ok
        ? childRes.value
        : {
            ok: false,
            error: childRes.timedOut
              ? "step error: timed out"
              : childRes.error,
          };
      watchdog.arm(22_000);
      await callLambdaSync(
        "sequencer",
        serializeSafeJson({
          task: "stepLifecycle",
          action: "finish",
          id: step.id,
          jobId: step.jobId,
          stepId: step.stepId,
          developer: step.developer,
          repo: step.repo,
          chain: step.chain,
          lifecycleToken,
          ok: Boolean(stepOutcome?.ok),
          result:
            stepOutcome?.ok && typeof stepOutcome.result === "string"
              ? stepOutcome.result
              : undefined,
          error: stepOutcome?.ok
            ? undefined
            : typeof stepOutcome?.error === "string"
            ? stepOutcome.error
            : "step error",
        }),
        20_000
      );
      return {
        statusCode: 200,
        body: stepOutcome?.ok ? "ok" : "sequencer step error",
      };
    }

    cloud = new StepCloudWorker(step, brokerToken);
    const workerRes = await getWorker({
      developer: step.developer,
      repo: step.repo,
      cloud,
      id: step.id,
      jobId: step.jobId,
      envToken,
    });
    restoreEnv = workerRes.restoreEnv;
    const { worker, error, refused } = workerRes;
    if (worker === undefined) {
      const errMsg = error ?? "step: worker not found";
      console.error("step: worker unavailable:", errMsg);
      watchdog.arm(22_000);
      await callLambdaSync(
        "sequencer",
        serializeSafeJson({
          task: "stepLifecycle",
          action: "finish",
          id: step.id,
          jobId: step.jobId,
          stepId: step.stepId,
          developer: step.developer,
          repo: step.repo,
          chain: step.chain,
          lifecycleToken,
          ok: false,
          error: errMsg,
        }),
        15_000
      );
      shouldRestart =
        !refused && Boolean(isContainerTainted() || step.developer !== "DFST");
      return {
        statusCode: 200,
        body: "sequencer step error",
      };
    }
    const stepOutcome = await runStep(step, worker);
    // CRITICAL-4(b): Arm OS-thread hard-kill watchdog BEFORE calling sequencer finish so an in-process
    // https/LambdaClient/Promise hook cannot stall after reporting finish to get free compute.
    watchdog.arm(22_000);
    await callLambdaSync(
      "sequencer",
      serializeSafeJson({
        task: "stepLifecycle",
        action: "finish",
        id: step.id,
        jobId: step.jobId,
        stepId: step.stepId,
        developer: step.developer,
        repo: step.repo,
        chain: step.chain,
        lifecycleToken,
        ok: stepOutcome.ok,
        result: stepOutcome.ok ? stepOutcome.result : undefined,
        error: stepOutcome.ok ? undefined : stepOutcome.error,
      }),
      20_000
    );
    // H3 + HIGH-1(b) + Q5: Keep DFST containers warm across ordinary step errors; recycle only on
    // explicit forceWorkerRestart(), o1js agent switch, or non-DFST execution.
    shouldRestart = Boolean(
      cloud.restartRequested ||
        workerRes.mustRecycleContainer ||
        isContainerTainted() ||
        step.developer !== "DFST"
    );
    return {
      statusCode: 200,
      body: stepOutcome.ok ? "ok" : "sequencer step error",
    };
  } catch (error: any) {
    console.error("catch", error?.toString?.() ?? String(error));
    if (stepLifecycleStarted) {
      watchdog?.arm(22_000);
      await callLambdaSync(
        "sequencer",
        serializeSafeJson({
          task: "stepLifecycle",
          action: "finish",
          id: step.id,
          jobId: step.jobId,
          stepId: step.stepId,
          developer: step.developer,
          repo: step.repo,
          chain: step.chain,
          lifecycleToken,
          ok: false,
          error:
            error?.message && typeof error.message === "string"
              ? `step error: ${error.message}`
              : "step error",
        }),
        15_000
      );
    }
    shouldRestart = Boolean(
      cloud?.restartRequested ||
        isContainerTainted() ||
        step.developer !== "DFST"
    );

    return {
      statusCode: 200,
      body: "sequencer step error",
    };
  } finally {
    // HIGH-2: Never let a sabotaged restoreEnv() skip terminateContainerHard()
    try {
      restoreEnv?.();
    } catch {}
    if (shouldRestart) {
      // P5 + CRITICAL-5 + Q6: Mark intentional post-completion recycle in logs before hard exit
      console.warn(
        "[INTENTIONAL_CONTAINER_RECYCLE] Recycling step container after completed invocation; any SQS DLQ entry for this awsRequestId is expected",
        {
          awsRequestId: context?.awsRequestId,
          jobId: step?.jobId,
          stepId: step?.stepId,
          developer: step?.developer,
          repo: step?.repo,
        }
      );
      terminateContainerHard();
    } else {
      watchdog?.disarm();
    }
  }
};

export { run, serializeSafeJson };
