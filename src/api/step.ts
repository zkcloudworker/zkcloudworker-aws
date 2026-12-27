import { StepsData } from "../model/stepsData.js";
import { zkCloudWorker, Memory } from "@silvana-one/prover";
import { withCleanEsmGlobalRequire } from "./worker.js";

export type StepExecutionOutcome =
  | { ok: true; result: string }
  | { ok: false; error: string };

export async function runStep(
  step: StepsData,
  worker: zkCloudWorker
): Promise<StepExecutionOutcome> {
  console.time("runStep");
  console.log(`runStep start:`, {
    task: step.task,
    stepId: step.stepId,
    jobId: step.jobId,
    attempts: step.attempts,
  });
  Memory.info(`start`);

  try {
    let result: string | undefined = undefined;

    if (step.task === "create") {
      if (step.stepData.length !== 1)
        throw new Error("Input length not 1 for create");
      console.time(`created proof`);
      result = await withCleanEsmGlobalRequire(() =>
        worker.create(step.stepData[0])
      );
      console.timeEnd(`created proof`);
    } else if (step.task === "merge") {
      if (step.stepData.length !== 2)
        throw new Error("Input length not 2 for merge");

      console.time(`step: merged proofs`);
      result = await withCleanEsmGlobalRequire(() =>
        worker.merge(step.stepData[0], step.stepData[1])
      );
      console.timeEnd(`step: merged proofs`);
    } else {
      throw new Error("unsupported task");
    }

    Memory.info(`calculated`);
    if (result === undefined || typeof result !== "string") {
      console.error("runStep: result is undefined or non-string", {
        jobId: step.jobId,
        stepId: step.stepId,
      });
      Memory.info(`failed`);
      console.timeEnd("runStep");
      return { ok: false, error: "step error: result is undefined" };
    }

    Memory.info(`finished`);
    console.timeEnd("runStep");
    return { ok: true, result };
  } catch (error: any) {
    console.error("runStep error:", error?.toString?.() ?? String(error));
    Memory.info(`failed`);
    console.timeEnd("runStep");
    return {
      ok: false,
      error:
        error?.message && typeof error.message === "string"
          ? `step error: ${error.message}`
          : "step error",
    };
  }
}
