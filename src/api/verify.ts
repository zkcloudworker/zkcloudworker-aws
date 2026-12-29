import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  listFiles,
  moveZip,
  createFolders,
  copyZip,
  assertValidDeveloper,
  assertValidRepo,
  assertValidVersion,
  assertPathInside,
  isValidMinaPublicKey,
} from "../storage/files.js";
import { MAX_ZIP_COMPRESSED_BYTES, unzip } from "../storage/zip.js";
import {
  buildSanitizedChildEnv,
  install,
  validatePackageManifestAndLock,
} from "../storage/install.js";
import { checkAllInstalledO1jsVersions } from "./worker.js";
import { Jobs } from "../table/jobs.js";
import {
  isDeveloperNamespaceOwnedByOther,
  Workers,
} from "../table/workers.js";
import { Memory, sleep, getAccountFromGraphQL } from "@silvana-one/prover";
import { networks } from "@silvana-one/api";
import { S3File } from "../storage/s3.js";
import { publishVerification } from "../publish/verify.js";
import { callLambdaSync } from "../lambda/lambda.js";
import { chainName, isSupportedChain, SupportedChain } from "./chain.js";
import { timingSafeStringEqual } from "./job-auth.js";

const { BUCKET, VERIFICATION_BUCKET } = process.env;
const WORKERS_TABLE = process.env.WORKERS_TABLE!;
const VERIFY_CHILD_TIMEOUT_MS = 600_000; // 10 minutes
export const MAX_VERIFY_COMPILE_BUSY_RETRIES = 3;

export type VerifyCompileWorkerResponse =
  | { ok: true; compiledAnswer: VerificationAnswer }
  | { ok: false; busy?: boolean; loadedAgent?: string; error: string };

export async function invokeVerifyCompileWithRetry(params: {
  cloudChain: string;
  payload: Record<string, unknown>;
  timeoutMs?: number;
  retryDelayMs?: number;
  invokeFn?: <T>(
    name: string,
    payload: string,
    timeoutMs?: number
  ) => Promise<T | undefined>;
}): Promise<VerifyCompileWorkerResponse | undefined> {
  const invoke = params.invokeFn ?? callLambdaSync;
  const timeoutMs = params.timeoutMs ?? VERIFY_CHILD_TIMEOUT_MS;
  const retryDelayMs = params.retryDelayMs ?? 200;
  const serialized = JSON.stringify(params.payload);

  let lastRes: VerifyCompileWorkerResponse | undefined;
  let busyCount = 0;
  let allowPostBusyExit = false;

  while (true) {
    lastRes = await invoke<VerifyCompileWorkerResponse>(
      `worker-${params.cloudChain}`,
      serialized,
      timeoutMs
    );
    const isBusy = Boolean(
      lastRes && lastRes.ok === false && lastRes.busy === true
    );
    if (isBusy) {
      busyCount += 1;
      if (busyCount > MAX_VERIFY_COMPILE_BUSY_RETRIES) {
        return lastRes;
      }
      allowPostBusyExit = true;
    } else if (lastRes === undefined && allowPostBusyExit) {
      allowPostBusyExit = false;
    } else {
      return lastRes;
    }
    console.warn(
      "verifyCompile: worker container busy with loaded agent, retrying",
      {
        busyCount,
        maxBusyRetries: MAX_VERIFY_COMPILE_BUSY_RETRIES,
        postBusyExit: !isBusy,
        loadedAgent:
          lastRes && lastRes.ok === false ? lastRes.loadedAgent : undefined,
      }
    );
    if (retryDelayMs > 0) {
      await sleep(retryDelayMs);
    }
  }
}

export interface VerificationAnswer {
  name: string;
  account: string;
  image?: string;
  id?: string;
  developer?: string;
  repo?: string;
  verificationKey: { verificationKey: string; hash: string };
  methods: Record<
    string,
    {
      actions: number;
      rows: number;
      digest: string;
      gates?: any[];
    }
  >;
}

export const VERIFY_CHILD_RUNNER_SOURCE = `
import Module, { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { Worker } from "node:worker_threads";
import { fileURLToPath, pathToFileURL } from "node:url";
import { existsSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { createHmac } from "node:crypto";
import { types as utilTypes } from "node:util";
import path from "node:path";

// C2 + CRITICAL-1 + CRITICAL-3 + R9/R10 CRITICAL-1/2: Capture intrinsics and consume one-time HMAC key
// from stdin BEFORE importing any other module.
const savedWriteSync = writeSync;
const savedCreateHmac = createHmac;
const savedJsonStringify = JSON.stringify;
const savedObjectCreate = Object.create;
const savedObjectKeys = Object.keys;
const savedOwnKeys = Reflect.ownKeys;
const savedGetPrototypeOf = Object.getPrototypeOf;
const savedSetPrototypeOf = Object.setPrototypeOf;
const savedGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const savedHasOwn = Object.prototype.hasOwnProperty;
const savedDefineProperty = Object.defineProperty;
const savedPreventExtensions = Object.preventExtensions;
const savedFreeze = Object.freeze;
const savedReflectApply = Reflect.apply;
const savedReflectConstruct = Reflect.construct;
const savedString = String;
const savedNumber = Number;
const savedBigIntToString = BigInt.prototype.toString;
const savedIsProxy = utilTypes.isProxy;
const savedExistsSync = existsSync;
const savedReadFileSync = readFileSync;
const savedRealpathSync = realpathSync;
const savedReallyExit =
  typeof process.reallyExit === "function"
    ? process.reallyExit.bind(process)
    : undefined;
const savedProcessExit = process.exit.bind(process);

const hmacKey = savedReadFileSync(0, "utf8").trim();
if (!/^[0-9a-f]{64}$/.test(hmacKey)) {
  throw new Error("Missing or invalid verification runner HMAC key");
}

// SES-style prototype hardening: prevents ALL prototype mutation/extension while avoiding the
// ECMAScript Override Mistake when legitimate libraries assign own properties on subclasses/instances.
function hardenPrototype(proto) {
  if (!proto || (typeof proto !== "object" && typeof proto !== "function")) return;
  for (const key of savedOwnKeys(proto)) {
    if (key === "__proto__") continue;
    const desc = savedGetOwnPropertyDescriptor(proto, key);
    if (!desc || !desc.configurable) continue;
    if ("value" in desc && desc.writable) {
      const origVal = desc.value;
      const enumerable = Boolean(desc.enumerable);
      try {
        savedDefineProperty(proto, key, {
          get() {
            return origVal;
          },
          set(v) {
            if (
              this === proto ||
              this === undefined ||
              this === null ||
              (typeof this !== "object" && typeof this !== "function")
            ) {
              throw new TypeError(
                "Cannot assign to read only property " + savedString(key)
              );
            }
            savedDefineProperty(this, key, {
              value: v,
              writable: true,
              enumerable: true,
              configurable: true,
            });
          },
          enumerable,
          configurable: false,
        });
      } catch {}
    } else {
      try {
        savedDefineProperty(proto, key, { ...desc, configurable: false });
      } catch {}
    }
  }
  try {
    savedPreventExtensions(proto);
  } catch {}
}

function lockProp(target, prop, value) {
  savedDefineProperty(target, prop, {
    value,
    writable: false,
    configurable: false,
  });
}

function freezeBindingsTree(obj, depth = 0, seen = new Set()) {
  if (!obj || typeof obj !== "object" || depth > 6 || seen.has(obj)) return obj;
  const proto = savedGetPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null && !Array.isArray(obj)) return obj;
  seen.add(obj);
  for (const k of savedObjectKeys(obj)) {
    try {
      freezeBindingsTree(obj[k], depth + 1, seen);
    } catch {}
  }
  try {
    savedFreeze(obj);
  } catch {}
  return obj;
}

const MINA_PK_RE = /^B62[1-9A-HJ-NP-Za-km-z]{52}$/;
const [versionDir, expectedChain] = process.argv.slice(2);

// HIGH-1(a): Detect agent module format (ESM vs CJS) so ONLY ONE o1js node-backend loads,
// preventing dual ESM+CJS initialization from overwriting globalThis.startWorkers.
const distPkgPath = path.join(versionDir, "dist", "package.json");
const rootPkgPath = path.join(versionDir, "package.json");
const effectivePkg = JSON.parse(
  savedReadFileSync(savedExistsSync(distPkgPath) ? distPkgPath : rootPkgPath, "utf8")
);
const isEsmAgent = effectivePkg?.type === "module";

const req = createRequire(rootPkgPath);
const cjsResolved = req.resolve("o1js");
const realO1jsDir = savedRealpathSync(
  path.resolve(path.dirname(cjsResolved), "..", "..")
);
const allowedNodeBackendPath = savedRealpathSync(
  path.join(
    realO1jsDir,
    "dist",
    "node",
    "bindings",
    "js",
    "node",
    "node-backend.js"
  )
);
const canonicalEntryPath = isEsmAgent
  ? savedRealpathSync(cjsResolved.replace(/index\\.cjs$/, "index.js"))
  : savedRealpathSync(cjsResolved);
const canonicalEntryUrl = pathToFileURL(canonicalEntryPath).href;
const allowedO1jsEntries = new Set([canonicalEntryUrl]);
const realO1jsPrefixWithSep = realO1jsDir + path.sep;
const realO1jsUrlPrefix = pathToFileURL(realO1jsDir).href + "/";

// R10 CRITICAL-2: Replace node:worker_threads.Worker with SafeWorker BEFORE loading o1js so
// o1js rayon worker threads use SafeWorker while eval/stdin/execArgv/env/arbitrary scripts
// (including the Node 26 --permission --allow-worker execArgv:[] escape) are 100% blocked.
const wtBuiltin = process.getBuiltinModule("node:worker_threads");
const RealWorker = wtBuiltin.Worker;
const SafeWorker = function SafeWorker(filename, options) {
  if (!new.target) {
    throw new TypeError("Class constructor Worker cannot be invoked without new");
  }
  let targetPath;
  if (typeof filename === "string") {
    targetPath = filename.startsWith("file://")
      ? fileURLToPath(filename)
      : filename;
  } else if (filename instanceof URL && filename.protocol === "file:") {
    targetPath = fileURLToPath(filename);
  } else {
    throw new Error("SafeWorker: non-file Worker target is forbidden");
  }
  if (options !== undefined && options !== null) {
    if (typeof options !== "object") {
      throw new Error("SafeWorker: invalid Worker options");
    }
    if (
      options.eval ||
      options.stdin ||
      options.execArgv !== undefined ||
      options.env !== undefined
    ) {
      throw new Error("SafeWorker: eval/stdin/execArgv/env options are forbidden");
    }
  }
  const realTarget = savedRealpathSync(targetPath);
  if (realTarget !== allowedNodeBackendPath) {
    throw new Error("SafeWorker: unauthorized Worker script: " + realTarget);
  }
  const safeOpts = savedObjectCreate(null);
  if (options && "workerData" in options) {
    safeOpts.workerData = options.workerData;
  }
  return savedReflectConstruct(
    RealWorker,
    [allowedNodeBackendPath, safeOpts],
    RealWorker
  );
};
savedSetPrototypeOf(SafeWorker.prototype, RealWorker.prototype);
savedSetPrototypeOf(SafeWorker, RealWorker);
savedDefineProperty(wtBuiltin, "Worker", {
  value: SafeWorker,
  writable: false,
  configurable: false,
});
Module.syncBuiltinESMExports();
try {
  savedFreeze(wtBuiltin);
} catch {}

let compilePhaseOpen = false;
let rawWasm;

// R9 CRITICAL-1: Neutralize SRS/Lagrange cache injection & gate low-level verifier_index/SRS
// creation on kimchi_wasm.cjs BEFORE o1js binds srs.js / o1js_node.bc.cjs.
const wasmPath = cjsResolved.replace(
  /index\\.cjs$/,
  "bindings/compiled/node_bindings/kimchi_wasm.cjs"
);
if (savedExistsSync(wasmPath)) {
  rawWasm = req(wasmPath);
  for (const fnName of [
    "caml_fp_srs_set",
    "caml_fq_srs_set",
    "caml_fp_srs_set_lagrange_basis",
    "caml_fq_srs_set_lagrange_basis",
  ]) {
    if (fnName in rawWasm) {
      rawWasm[fnName] = () => {
        throw new Error("SRS cache injection is disabled in verify runner");
      };
    }
  }
  for (const gateFn of [
    "caml_pasta_fp_plonk_verifier_index_create",
    "caml_pasta_fq_plonk_verifier_index_create",
    "caml_fp_srs_create",
    "caml_fp_srs_create_parallel",
    "caml_fq_srs_create",
    "caml_fq_srs_create_parallel",
  ]) {
    if (typeof rawWasm[gateFn] === "function") {
      const origFn = rawWasm[gateFn];
      rawWasm[gateFn] = function (...args) {
        if (!compilePhaseOpen) {
          throw new Error("Compile is not permitted inside verify()");
        }
        return savedReflectApply(origFn, this, args);
      };
    }
  }
}

let primaryO1js;
if (isEsmAgent) {
  if ("require" in globalThis) {
    try {
      delete globalThis.require;
    } catch {}
  }
  primaryO1js = await import(canonicalEntryUrl);
} else {
  primaryO1js = req(canonicalEntryPath);
}

if (
  !primaryO1js ||
  typeof primaryO1js.SmartContract !== "function" ||
  typeof primaryO1js.SmartContract.compile !== "function" ||
  typeof primaryO1js.SmartContract.analyzeMethods !== "function" ||
  typeof primaryO1js.Field !== "function"
) {
  throw new Error("Invalid o1js SmartContract module");
}

// Force snarky/WASM bindings initialization on the single o1js instance BEFORE importing untrusted userMod
await primaryO1js.Provable.constraintSystem(async () => {});

// R10 CRITICAL-1: Freeze rawWasm (bindings.wasm) + rawWasm.__wasm BEFORE evicting from require.cache
if (rawWasm && typeof rawWasm === "object") {
  freezeBindingsTree(rawWasm);
  try {
    savedFreeze(rawWasm);
  } catch {}
  if (rawWasm.__wasm && typeof rawWasm.__wasm === "object") {
    try {
      savedFreeze(rawWasm.__wasm);
    } catch {}
  }
}

// R9 CRITICAL-1: Gate Pickles.compile until verify-runner enters its controlled compile phase
if (
  globalThis.__snarky &&
  globalThis.__snarky.Pickles &&
  typeof globalThis.__snarky.Pickles.compile === "function"
) {
  const origPicklesCompile = globalThis.__snarky.Pickles.compile;
  globalThis.__snarky.Pickles.compile = function (...args) {
    if (!compilePhaseOpen) {
      throw new Error("Compile is not permitted inside verify()");
    }
    return savedReflectApply(origPicklesCompile, this, args);
  };
}

// R9 + R10 CRITICAL-1: Evict kimchi_wasm.cjs and o1js_node.bc.cjs from require.cache so userMod
// cannot reach primaryO1js's live WASM SharedArrayBuffer, freeze all remaining cached CJS modules,
// install Node 26 Module.registerHooks to block ESM file:// internal o1js subpath imports & dangerous
// builtins, and lock Module.* + process.getBuiltinModule + process.dlopen.
for (const cacheKey of savedObjectKeys(req.cache)) {
  if (cacheKey.includes("kimchi_wasm") || cacheKey.includes("o1js_node.bc")) {
    delete req.cache[cacheKey];
    continue;
  }
  const modEntry = req.cache[cacheKey];
  if (modEntry && typeof modEntry === "object") {
    const exp = modEntry.exports;
    if (exp && (typeof exp === "object" || typeof exp === "function")) {
      freezeBindingsTree(exp);
      try {
        savedFreeze(exp);
      } catch {}
      if (exp.__wasm && typeof exp.__wasm === "object") {
        try {
          savedFreeze(exp.__wasm);
        } catch {}
      }
    }
    try {
      savedDefineProperty(modEntry, "exports", {
        value: exp,
        writable: false,
        configurable: false,
      });
    } catch {}
  }
  try {
    savedDefineProperty(req.cache, cacheKey, {
      value: modEntry,
      writable: false,
      configurable: false,
    });
  } catch {}
}

const FORBIDDEN_BUILTINS = new Set([
  "module",
  "node:module",
  "worker_threads",
  "node:worker_threads",
  "child_process",
  "node:child_process",
  "vm",
  "node:vm",
  "v8",
  "node:v8",
  "inspector",
  "node:inspector",
  "inspector/promises",
  "node:inspector/promises",
]);

Module.registerHooks({
  resolve(specifier, context, nextResolve) {
    const specStr = savedString(specifier);
    const parentUrl = context?.parentURL ? savedString(context.parentURL) : "";
    const fromInsideO1js = parentUrl.startsWith(realO1jsUrlPrefix);
    if (!fromInsideO1js) {
      if (FORBIDDEN_BUILTINS.has(specStr)) {
        throw new Error("Blocked builtin import in verify runner: " + specStr);
      }
      if (specStr.startsWith("data:")) {
        throw new Error("Blocked data: module import in verify runner");
      }
      if (
        specStr.includes("kimchi_wasm") ||
        specStr.includes("o1js_node.bc") ||
        specStr.includes("@o1js/native")
      ) {
        throw new Error(
          "Direct access to o1js low-level bindings is forbidden in verify runner"
        );
      }
    }
    const resolved = nextResolve(specifier, context);
    const resUrl = savedString(resolved?.url ?? "");
    if (!fromInsideO1js) {
      if (FORBIDDEN_BUILTINS.has(resUrl)) {
        throw new Error("Blocked builtin import in verify runner: " + resUrl);
      }
      if (resUrl.startsWith("data:")) {
        throw new Error("Blocked data: module import in verify runner");
      }
      if (resUrl.startsWith("file://")) {
        const parsedUrl = new URL(resUrl);
        const realResPath = savedRealpathSync(fileURLToPath(parsedUrl));
        if (
          (realResPath === realO1jsDir ||
            realResPath.startsWith(realO1jsPrefixWithSep)) &&
          (!allowedO1jsEntries.has(resUrl) ||
            parsedUrl.search !== "" ||
            parsedUrl.hash !== "")
        ) {
          throw new Error(
            "Blocked internal o1js subpath import in verify runner: " + resUrl
          );
        }
      }
    }
    return resolved;
  },
});

const origModuleLoad = Module._load;
savedDefineProperty(Module, "_load", {
  value: function (request, parent, isMain) {
    const s = savedString(request);
    if (
      FORBIDDEN_BUILTINS.has(s) ||
      s.includes("kimchi_wasm") ||
      s.includes("o1js_node.bc") ||
      s.includes("@o1js/native")
    ) {
      throw new Error(
        "Direct access to forbidden module or o1js low-level bindings is forbidden in verify runner"
      );
    }
    return savedReflectApply(origModuleLoad, this, [request, parent, isMain]);
  },
  writable: false,
  configurable: false,
});

if (typeof process.getBuiltinModule === "function") {
  const origGetBuiltin = process.getBuiltinModule.bind(process);
  savedDefineProperty(process, "getBuiltinModule", {
    value: function (id) {
      const s = savedString(id);
      if (FORBIDDEN_BUILTINS.has(s)) {
        throw new Error("process.getBuiltinModule blocked in verify runner: " + s);
      }
      return origGetBuiltin(id);
    },
    writable: false,
    configurable: false,
  });
}
savedDefineProperty(process, "dlopen", {
  value: function () {
    throw new Error("process.dlopen is disabled in verify runner");
  },
  writable: false,
  configurable: false,
});
for (const mk of [
  "registerHooks",
  "register",
  "syncBuiltinESMExports",
  "_extensions",
]) {
  if (mk in Module) {
    try {
      savedFreeze(Module[mk]);
    } catch {}
    try {
      savedDefineProperty(Module, mk, {
        value: Module[mk],
        writable: false,
        configurable: false,
      });
    } catch {}
  }
}
if (Module.prototype && "_compile" in Module.prototype) {
  try {
    savedDefineProperty(Module.prototype, "_compile", {
      value: Module.prototype._compile,
      writable: false,
      configurable: false,
    });
  } catch {}
}

// CRITICAL-1 + CRITICAL-2(a): Deep-freeze __snarkyTsBindings, __snarky (Pickles, Snarky, Ledger, Test),
// __kimchi_backend, and all o1js globals non-writable & non-configurable on globalThis.
for (const globalKey of [
  "__snarkyTsBindings",
  "__snarky",
  "__kimchi_backend",
  "__o1js_backend_preference",
  "startWorkers",
  "terminateWorkers",
]) {
  if (globalKey in globalThis) {
    const val = globalThis[globalKey];
    if (val && typeof val === "object") {
      freezeBindingsTree(val);
    }
    try {
      savedDefineProperty(globalThis, globalKey, {
        value: val,
        writable: false,
        configurable: false,
      });
    } catch {}
  }
}

function lockO1jsRuntime(mod) {
  const SC = mod.SmartContract;
  const CacheCls = mod.Cache;
  const FieldCls = mod.Field;
  const origCompile = SC.compile;
  const origAnalyze = SC.analyzeMethods;
  const origFieldToBigInt = FieldCls.prototype.toBigInt;
  savedDefineProperty(SC, "compile", { value: origCompile, writable: false, configurable: false });
  savedDefineProperty(SC, "analyzeMethods", { value: origAnalyze, writable: false, configurable: false });
  savedDefineProperty(CacheCls, "FileSystem", { value: CacheCls.FileSystem, writable: false, configurable: false });
  for (const exportKey of savedObjectKeys(mod)) {
    const expVal = mod[exportKey];
    if (expVal && (typeof expVal === "object" || typeof expVal === "function")) {
      hardenPrototype(expVal);
      if (expVal.prototype && (typeof expVal.prototype === "object" || typeof expVal.prototype === "function")) {
        hardenPrototype(expVal.prototype);
      }
    }
  }
  return { SC, CacheCls, FieldCls, origCompile, origAnalyze, origFieldToBigInt };
}

const locked = lockO1jsRuntime(primaryO1js);

// R9 CRITICAL-1: Lock Object.prototype.then / Array.prototype.then and SES-harden ALL JS/Node
// built-in prototypes and constructors BEFORE importing untrusted userMod so RegExp.prototype.test,
// String.prototype.slice, Uint8Array.prototype.slice, Object.prototype.value / [methodName], etc.
// cannot forge verificationKey.data, verificationKey.hash, or method metadata.
lockProp(Object.prototype, "then", undefined);
lockProp(Array.prototype, "then", undefined);

const TypedArrayProto = savedGetPrototypeOf(Uint8Array.prototype);
for (const proto of [
  Object.prototype,
  Array.prototype,
  String.prototype,
  RegExp.prototype,
  Number.prototype,
  Boolean.prototype,
  BigInt.prototype,
  Symbol.prototype,
  Function.prototype,
  Map.prototype,
  Set.prototype,
  WeakMap.prototype,
  WeakSet.prototype,
  Promise.prototype,
  TypedArrayProto,
  Uint8Array.prototype,
  Int32Array.prototype,
  Uint32Array.prototype,
  Float64Array.prototype,
  DataView.prototype,
  ArrayBuffer.prototype,
  SharedArrayBuffer.prototype,
  Buffer.prototype,
  TextDecoder.prototype,
  TextEncoder.prototype,
  WebAssembly.Memory.prototype,
  URL.prototype,
  EventEmitter.prototype,
  Worker.prototype,
]) {
  hardenPrototype(proto);
}

for (const ctorName of [
  "Object",
  "Array",
  "String",
  "RegExp",
  "Number",
  "Boolean",
  "BigInt",
  "Symbol",
  "Function",
  "Math",
  "JSON",
  "Reflect",
  "Promise",
  "Proxy",
  "Buffer",
  "Uint8Array",
  "Int32Array",
  "Uint32Array",
  "Float64Array",
  "DataView",
  "ArrayBuffer",
  "SharedArrayBuffer",
  "TextDecoder",
  "TextEncoder",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "WebAssembly",
  "URL",
]) {
  if (ctorName in globalThis) {
    const c = globalThis[ctorName];
    try {
      savedFreeze(c);
    } catch {}
    try {
      savedDefineProperty(globalThis, ctorName, {
        value: c,
        writable: false,
        configurable: false,
      });
    } catch {}
  }
}

const SENSITIVE_CONTRACT_PROPS = [
  "_verificationKey",
  "_provers",
  "_methods",
  "_methodMetadata",
  "compile",
  "analyzeMethods",
];

function assertCleanContractClass(c) {
  if (
    typeof c !== "function" ||
    savedIsProxy(c) ||
    !c.prototype ||
    savedIsProxy(c.prototype) ||
    !(c.prototype instanceof locked.SC)
  ) {
    throw new Error("Contract must be an authentic non-Proxy o1js SmartContract subclass");
  }
  let cur = c;
  while (cur && cur !== null) {
    if (savedIsProxy(cur)) {
      throw new Error("Contract prototype chain contains a Proxy");
    }
    for (const prop of SENSITIVE_CONTRACT_PROPS) {
      const desc = savedGetOwnPropertyDescriptor(cur, prop);
      if (desc && (desc.get !== undefined || desc.set !== undefined)) {
        throw new Error("Accessor override on contract property is not allowed: " + prop);
      }
    }
    cur = savedGetPrototypeOf(cur);
  }
  if (
    savedHasOwn.call(c, "compile") ||
    savedHasOwn.call(c, "analyzeMethods") ||
    c.compile !== locked.origCompile ||
    c.analyzeMethods !== locked.origAnalyze
  ) {
    throw new Error("Contract must not override compile() or analyzeMethods()");
  }
  // Reset mutable internal slots to plain writable data properties before SmartContract.compile() writes to them
  savedDefineProperty(c, "_verificationKey", {
    value: undefined,
    writable: true,
    enumerable: true,
    configurable: true,
  });
  savedDefineProperty(c, "_provers", {
    value: undefined,
    writable: true,
    enumerable: true,
    configurable: true,
  });
  savedDefineProperty(c, "_methodMetadata", {
    value: undefined,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

const distEntry = path.join(versionDir, "dist", "index.js");
const userMod = await import(pathToFileURL(distEntry).href);
if (typeof userMod.verify !== "function") {
  throw new Error("Worker module does not export verify(chain)");
}

const data = await userMod.verify(expectedChain);
if (!data || typeof data !== "object" || savedIsProxy(data)) {
  throw new Error("verify() returned empty or Proxy result");
}
if (data.chain !== undefined && data.chain !== expectedChain) {
  throw new Error("Chain mismatch: " + savedString(data.chain) + " !== " + expectedChain);
}
if (typeof data.address !== "string" || !MINA_PK_RE.test(data.address)) {
  throw new Error("Invalid Mina address: " + savedString(data.address));
}

const contract = data.contract;
assertCleanContractClass(contract);

// CRITICAL-1: Use frozen in-memory no-op Cache.None so verify-runner has ZERO filesystem write access
// and cannot poison SRS / Lagrange basis files on disk.
const isolatedCache = savedFreeze({
  read: () => undefined,
  write: () => {},
  canWrite: false,
});

// R9 CRITICAL-1: Open compile phase ONLY now, after userMod.verify() has returned
compilePhaseOpen = true;

for (const program of data.programDependencies ?? []) {
  if (
    !program ||
    (typeof program !== "object" && typeof program !== "function") ||
    savedIsProxy(program) ||
    savedGetOwnPropertyDescriptor(program, "compile")?.get !== undefined ||
    typeof program.compile !== "function" ||
    typeof program.analyzeMethods !== "function" ||
    typeof program.verify !== "function"
  ) {
    throw new Error("Program dependency must be a valid non-Proxy ZkProgram");
  }
  await program.compile({ cache: isolatedCache, forceRecompile: true });
}

for (const dep of data.contractDependencies ?? []) {
  assertCleanContractClass(dep);
  await savedReflectApply(locked.origCompile, dep, [{ cache: isolatedCache, forceRecompile: true }]);
}

// Re-verify contract class cleanliness right before analyze/compile in case dependency code mutated it
assertCleanContractClass(contract);

const name = contract.name;
if (!name || typeof name !== "string") {
  throw new Error("Contract name is undefined");
}
const rawMethods = await savedReflectApply(locked.origAnalyze, contract, []);
const compiled = await savedReflectApply(locked.origCompile, contract, [{
  cache: isolatedCache,
  forceRecompile: true,
}]);
if (
  !compiled ||
  typeof compiled !== "object" ||
  savedIsProxy(compiled) ||
  savedGetOwnPropertyDescriptor(compiled, "verificationKey")?.get !== undefined
) {
  throw new Error("Invalid compile() return object");
}
const vk = compiled.verificationKey;
if (
  !vk ||
  typeof vk !== "object" ||
  savedIsProxy(vk) ||
  savedGetOwnPropertyDescriptor(vk, "data")?.get !== undefined ||
  savedGetOwnPropertyDescriptor(vk, "hash")?.get !== undefined ||
  typeof vk.data !== "string" ||
  vk.data.length < 100 ||
  !(vk.hash instanceof locked.FieldCls) ||
  savedIsProxy(vk.hash)
) {
  throw new Error("Failed to obtain authentic verification key from SmartContract.compile()");
}

// Build strictly null-prototype output with primitive values via savedString/savedNumber only
const cleanMethods = savedObjectCreate(null);
if (rawMethods && typeof rawMethods === "object") {
  for (const methodName of savedObjectKeys(rawMethods)) {
    const m = rawMethods[methodName];
    if (m && typeof m === "object") {
      const cleanEntry = savedObjectCreate(null);
      cleanEntry.actions = savedNumber(m.actions ?? 0);
      cleanEntry.rows = savedNumber(m.rows ?? 0);
      cleanEntry.digest = savedString(m.digest ?? "");
      cleanMethods[methodName] = cleanEntry;
    }
  }
}

const cleanVk = savedObjectCreate(null);
cleanVk.verificationKey = savedString(vk.data);
const hashBigInt = savedReflectApply(locked.origFieldToBigInt, vk.hash, []);
cleanVk.hash = savedString(savedReflectApply(savedBigIntToString, hashBigInt, [10]));

const output = savedObjectCreate(null);
output.name = savedString(name);
output.account = savedString(data.address);
if (typeof data.image === "string") {
  output.image = savedString(data.image);
}
output.verificationKey = cleanVk;
output.methods = cleanMethods;

const payloadJson = savedJsonStringify(output);
const mac = savedCreateHmac("sha256", hmacKey).update(payloadJson, "utf8").digest("hex");
savedWriteSync(3, mac + "\\n" + payloadJson, "utf8");
(savedReallyExit ?? savedProcessExit)(0);
`;

export function verifyAuthenticatedRunnerOutput(
  rawOutput: string,
  hmacKey: string
): VerificationAnswer {
  const nlIdx = rawOutput.indexOf("\n");
  if (nlIdx !== 64) {
    throw new Error("Verification runner output missing valid HMAC envelope");
  }
  const providedMac = rawOutput.slice(0, 64);
  const payloadJson = rawOutput.slice(65);
  if (!/^[0-9a-f]{64}$/.test(providedMac) || payloadJson.length === 0) {
    throw new Error("Verification runner output has malformed HMAC envelope");
  }
  const expectedMac = crypto
    .createHmac("sha256", hmacKey)
    .update(payloadJson, "utf8")
    .digest("hex");
  const a = Buffer.from(providedMac, "hex");
  const b = Buffer.from(expectedMac, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new Error(
      "Verification runner output failed HMAC authentication (possible fd 3 tampering)"
    );
  }
  return JSON.parse(payloadJson) as VerificationAnswer;
}

function assertAuthenticInstalledO1js(versionDir: string): void {
  const nodeModulesDir = assertPathInside(
    versionDir,
    path.join(versionDir, "node_modules")
  );
  const o1jsDir = assertPathInside(
    nodeModulesDir,
    path.join(nodeModulesDir, "o1js")
  );
  const o1jsPkgPath = assertPathInside(o1jsDir, path.join(o1jsDir, "package.json"));
  if (!existsSync(o1jsPkgPath)) {
    throw new Error("Installed o1js package not found");
  }
  const realNodeModules = realpathSync(nodeModulesDir);
  assertPathInside(realNodeModules, realpathSync(o1jsDir));
  const pkg = JSON.parse(readFileSync(o1jsPkgPath, "utf8"));
  if (pkg?.name !== "o1js" || typeof pkg?.version !== "string") {
    throw new Error(`Invalid installed o1js package metadata: ${String(pkg?.name)}`);
  }
}

async function validateAuthenticO1jsPackage(versionDir: string): Promise<void> {
  await validatePackageManifestAndLock(versionDir);
  const pkgPath = assertPathInside(
    versionDir,
    path.join(versionDir, "package.json")
  );
  const pkg = JSON.parse(await fs.readFile(pkgPath, "utf8"));
  if (
    pkg?.overrides !== undefined ||
    pkg?.resolutions !== undefined ||
    pkg?.pnpm?.overrides !== undefined
  ) {
    throw new Error(
      "package.json overrides/resolutions are not allowed during contract verification"
    );
  }
  const spec =
    pkg?.dependencies?.o1js ??
    pkg?.devDependencies?.o1js ??
    pkg?.peerDependencies?.o1js;
  if (typeof spec !== "string" || spec.trim() === "") {
    throw new Error(
      "package.json must declare a standard o1js registry dependency"
    );
  }
  const lowerSpec = spec.trim().toLowerCase();
  if (
    lowerSpec.startsWith("file:") ||
    lowerSpec.startsWith("link:") ||
    lowerSpec.startsWith("portal:") ||
    lowerSpec.startsWith("npm:") ||
    lowerSpec.startsWith("git") ||
    lowerSpec.startsWith("http:") ||
    lowerSpec.startsWith("https:") ||
    lowerSpec.includes("/") ||
    lowerSpec.includes("..")
  ) {
    throw new Error(
      `Non-registry o1js dependency specifier is not allowed: ${spec}`
    );
  }

  const lockPath = assertPathInside(
    versionDir,
    path.join(versionDir, "package-lock.json")
  );
  if (existsSync(lockPath)) {
    const lock = JSON.parse(await fs.readFile(lockPath, "utf8"));
    const o1jsLockEntry = lock?.packages?.["node_modules/o1js"];
    if (
      !o1jsLockEntry ||
      o1jsLockEntry.link === true ||
      typeof o1jsLockEntry.resolved !== "string" ||
      (!o1jsLockEntry.resolved.startsWith("https://registry.npmjs.org/o1js/-/") &&
        !o1jsLockEntry.resolved.startsWith("https://registry.yarnpkg.com/o1js/-/"))
    ) {
      throw new Error(
        `o1js must resolve from official registry in package-lock.json`
      );
    }
  }
}

// CRITICAL-3: Compute canonical SHA-256 digest over the ENTIRE built package directory
// (every regular file and relative symlink target, rejecting any symlink escaping rootDir)
// so concurrent EFS workers cannot swap dist/index.js or node_modules/* between deploy and verifyCompile.
export async function computeDirectoryIntegrityDigest(
  rootDir: string
): Promise<string> {
  const realRoot = realpathSync(rootDir);
  const records: string[] = [];

  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = assertPathInside(realRoot, path.join(dir, entry.name));
      const rel = path.relative(realRoot, fullPath).split(path.sep).join("/");
      if (entry.isSymbolicLink()) {
        const linkTarget = await fs.readlink(fullPath);
        if (path.isAbsolute(linkTarget)) {
          throw new Error(
            `Absolute symlink not allowed in verified package: ${rel} -> ${linkTarget}`
          );
        }
        assertPathInside(realRoot, path.resolve(dir, linkTarget), true);
        if (existsSync(fullPath)) {
          assertPathInside(realRoot, realpathSync(fullPath));
        }
        records.push(JSON.stringify(["L", rel, linkTarget]));
      } else if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const buf = await fs.readFile(fullPath);
        const h = crypto.createHash("sha256").update(buf).digest("hex");
        records.push(JSON.stringify(["F", rel, h]));
      } else {
        throw new Error(
          `Unsupported file entry type in verified package: ${rel}`
        );
      }
    }
  }

  await walk(realRoot);
  if (records.length === 0) {
    throw new Error("Empty package directory");
  }
  records.sort();
  return crypto
    .createHash("sha256")
    .update(records.join("\n"), "utf8")
    .digest("hex");
}

// Executed ONLY on worker-<chain> Lambda (never on deploy Lambda) so zkcloudworker-deploy-role is never exposed
export async function runVerifyCompileOnWorker(params: {
  developer: string;
  repo: string;
  version: string;
  chain: SupportedChain;
  expectedPkgDigest?: string;
}): Promise<
  | { ok: true; compiledAnswer: VerificationAnswer }
  | { ok: false; error: string }
> {
  const safeDeveloper = assertValidDeveloper(params.developer);
  const safeRepo = assertValidRepo(params.repo);
  const safeVersion = assertValidVersion(params.version);
  if (!isSupportedChain(params.chain)) {
    return { ok: false, error: `Unsupported chain: ${String(params.chain)}` };
  }
  if (
    typeof params.expectedPkgDigest !== "string" ||
    !/^[0-9a-f]{64}$/.test(params.expectedPkgDigest)
  ) {
    return { ok: false, error: "Missing or invalid expectedPkgDigest" };
  }

  const workersDirRoot = "/mnt/efs/verify";
  const versionStr = safeVersion.replaceAll(".", "_");
  const efsVersionDir = assertPathInside(
    workersDirRoot,
    path.join(workersDirRoot, safeDeveloper, safeRepo, versionStr)
  );

  const tempVerifyRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), "zkcw-verify-run-")
  );
  const localPkgDir = path.join(tempVerifyRoot, "pkg");
  const runnerPath = path.join(tempVerifyRoot, "verify-runner.mjs");
  const hmacKey = crypto.randomBytes(32).toString("hex");

  try {
    // CRITICAL-3: Copy off shared /mnt/efs into worker's private /tmp, then verify FULL package
    // SHA-256 digest (dist/ + package.json + node_modules/**) BEFORE launching verify-runner.mjs.
    await fs.cp(efsVersionDir, localPkgDir, {
      recursive: true,
      verbatimSymlinks: true,
    });

    const o1jsCheck = await checkAllInstalledO1jsVersions({
      versionDir: localPkgDir,
      developer: safeDeveloper,
      repo: safeRepo,
    });
    if (!o1jsCheck.ok) {
      return { ok: false, error: o1jsCheck.error };
    }
    assertAuthenticInstalledO1js(localPkgDir);

    const actualPkgDigest = await computeDirectoryIntegrityDigest(localPkgDir);
    if (!timingSafeStringEqual(actualPkgDigest, params.expectedPkgDigest)) {
      throw new Error(
        "Verified package integrity digest mismatch after EFS copy (possible concurrent tampering)"
      );
    }

    await fs.writeFile(runnerPath, VERIFY_CHILD_RUNNER_SOURCE, "utf8");

    const realLocalPkgDir = realpathSync(localPkgDir);
    const realTempRoot = realpathSync(tempVerifyRoot);
    const realRunnerPath = path.join(realTempRoot, "verify-runner.mjs");
    const realNodeRoot = realpathSync(
      path.dirname(path.dirname(process.execPath))
    );

    const childEnv = buildSanitizedChildEnv(realTempRoot);
    // CRITICAL-1 + CRITICAL-3: Launch verification runner under Node 26 Permission Model
    // with ZERO /mnt/efs access and ZERO --allow-fs-write permissions anywhere!
    const proc = spawnSync(
      process.execPath,
      [
        "--permission",
        `--allow-fs-read=${realLocalPkgDir}`,
        `--allow-fs-read=${realTempRoot}`,
        `--allow-fs-read=${realNodeRoot}`,
        "--allow-worker",
        realRunnerPath,
        realLocalPkgDir,
        params.chain,
      ],
      {
        cwd: realLocalPkgDir,
        env: childEnv,
        input: hmacKey + "\n",
        stdio: ["pipe", "inherit", "inherit", "pipe"],
        timeout: VERIFY_CHILD_TIMEOUT_MS,
        maxBuffer: 10 * 1024 * 1024,
      }
    );

    if (proc.error) {
      throw proc.error;
    }
    if (proc.status !== 0) {
      throw new Error(`Verification runner exited with status ${proc.status}`);
    }
    const fd3Output = proc.output?.[3];
    const rawText =
      fd3Output instanceof Buffer
        ? fd3Output.toString("utf8")
        : typeof fd3Output === "string"
        ? fd3Output
        : "";
    if (!rawText) {
      throw new Error("Verification runner produced empty output");
    }

    const compiledAnswer = verifyAuthenticatedRunnerOutput(rawText, hmacKey);
    return { ok: true, compiledAnswer };
  } catch (err: any) {
    return {
      ok: false,
      error: err?.message ?? String(err),
    };
  } finally {
    await fs
      .rm(tempVerifyRoot, { recursive: true, force: true })
      .catch(() => {});
  }
}

async function billDeployJobViaSequencer(params: {
  id: string;
  jobId: string;
  developer: string;
  repo: string;
  chain: SupportedChain;
  billedDuration: number;
  brokerToken?: string;
}): Promise<void> {
  if (!params.brokerToken) {
    console.error("billDeployJobViaSequencer: missing brokerToken", {
      id: params.id,
      jobId: params.jobId,
    });
    return;
  }
  await callLambdaSync(
    "sequencer",
    JSON.stringify({
      task: "billDeployJob",
      id: params.id,
      jobId: params.jobId,
      developer: params.developer,
      repo: params.repo,
      chain: params.chain,
      billedDuration: params.billedDuration,
      brokerToken: params.brokerToken,
    }),
    15_000
  );
}

export async function verify(params: {
  developer: string;
  repo: string;
  id: string;
  jobId: string;
  args: string;
  chain: SupportedChain;
  brokerToken?: string;
}): Promise<boolean> {
  console.time("deployed");
  const { developer, repo, id, jobId, args, chain, brokerToken } = params;
  const { packageManager = "yarn", version } = JSON.parse(args);
  const timeStarted = Date.now();
  if (VERIFICATION_BUCKET === undefined)
    throw new Error("VERIFICATION_BUCKET is undefined");

  Memory.info("start");
  const JobsTable = new Jobs(process.env.JOBS_TABLE!);
  const workersTable = new Workers(WORKERS_TABLE);
  let localBuildRoot: string | undefined;
  let versionDir: string | undefined;
  let verifySucceeded = false;

  try {
    if (BUCKET === undefined) throw new Error("BUCKET is undefined");
    if (!isSupportedChain(chain)) {
      throw new Error(`Unsupported chain: ${String(chain)}`);
    }
    const cloudChain = chainName(chain);
    if (!cloudChain) {
      throw new Error(`Unsupported chain: ${String(chain)}`);
    }
    const safeDeveloper = assertValidDeveloper(developer);
    const safeRepo = assertValidRepo(repo);
    const safeVersion = assertValidVersion(version);

    if (
      await isDeveloperNamespaceOwnedByOther({
        developer: safeDeveloper,
        id,
        workersTable,
      })
    ) {
      const msg = "Developer namespace belongs to another owner";
      console.error("verify:", msg, { developer: safeDeveloper, repo: safeRepo });
      await JobsTable.updateStatus({
        id,
        jobId,
        status: "failed",
        result: msg,
        billedDuration: 0,
      });
      return false;
    }

    const existingWorker = await workersTable.get({
      developer: safeDeveloper,
      repo: safeRepo,
    });
    if (
      existingWorker !== undefined &&
      (existingWorker.protected === true || existingWorker.id !== id)
    ) {
      console.error("verify: worker is protected or owned by another user", {
        developer: safeDeveloper,
        repo: safeRepo,
      });
      await JobsTable.updateStatus({
        id,
        jobId,
        status: "failed",
        result: "Worker already exists and is protected",
        billedDuration: 0,
      });
      return false;
    }

    const workersDirRoot = "/mnt/efs/verify";
    const developerDir = assertPathInside(
      workersDirRoot,
      path.join(workersDirRoot, safeDeveloper)
    );
    const repoDir = assertPathInside(
      developerDir,
      path.join(developerDir, safeRepo)
    );
    const versionStr = safeVersion.replaceAll(".", "_");
    versionDir = assertPathInside(repoDir, path.join(repoDir, versionStr));

    // CRITICAL-3: Download, unzip, install, compile, and hash o1js ENTIRELY in deploy Lambda's private /tmp
    localBuildRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "zkcw-verify-build-")
    );
    const localZipDir = assertPathInside(
      localBuildRoot,
      path.join(localBuildRoot, "zip")
    );
    const localBuildDir = assertPathInside(
      localBuildRoot,
      path.join(localBuildRoot, "pkg")
    );
    await createFolders([localZipDir, localBuildDir]);

    const filename = safeRepo + "." + safeVersion + ".zip";
    const uploadKey = `__uploads/${safeDeveloper}/${filename}`;

    const s3Meta = await new S3File(BUCKET, uploadKey).metadataStrict();
    if (!s3Meta) {
      throw new Error(`Uploaded zip not found in S3: ${uploadKey}`);
    }
    if (s3Meta.size > MAX_ZIP_COMPRESSED_BYTES) {
      throw new Error(
        `Uploaded zip exceeds maximum allowed size (${s3Meta.size} > ${MAX_ZIP_COMPRESSED_BYTES} bytes)`
      );
    }

    console.time(`moved ${filename} to private /tmp`);
    await moveZip({
      bucket: BUCKET,
      key: uploadKey,
      folder: localZipDir,
      file: filename,
      remove: true,
    });
    console.timeEnd(`moved ${filename} to private /tmp`);

    console.time("unzipped");
    await unzip({
      folder: localZipDir,
      filename,
      targetDir: localBuildDir,
    });
    console.timeEnd("unzipped");

    await fs.rm(
      assertPathInside(localBuildDir, path.join(localBuildDir, ".env")),
      { force: true }
    );
    await validateAuthenticO1jsPackage(localBuildDir);

    console.time("installed");
    await install({
      folder: localBuildDir,
      packageManager,
    });
    console.timeEnd("installed");

    // P2 + C2 + MEDIUM-1 + MEDIUM-2: Refuse verifying agents with any installed o1js < 3
    const o1jsCheck = await checkAllInstalledO1jsVersions({
      versionDir: localBuildDir,
      developer: safeDeveloper,
      repo: safeRepo,
    });
    if (!o1jsCheck.ok) {
      console.error("verify refused due to unsupported o1js:", o1jsCheck.error);
      await JobsTable.updateStatus({
        id,
        jobId,
        status: "failed",
        result: o1jsCheck.error,
        billedDuration: 0,
      });
      return false;
    }
    assertAuthenticInstalledO1js(localBuildDir);

    const expectedPkgDigest = await computeDirectoryIntegrityDigest(
      localBuildDir
    );

    const oldFolders = await listFiles(repoDir, false);
    for (const folder of oldFolders) {
      await fs.rm(assertPathInside(repoDir, path.join(repoDir, folder)), {
        recursive: true,
        force: true,
      });
    }
    await createFolders([workersDirRoot, developerDir, repoDir]);
    await fs.rm(versionDir, { recursive: true, force: true });
    await fs.cp(localBuildDir, versionDir, {
      recursive: true,
      verbatimSymlinks: true,
    });

    console.time("verified");
    console.log("Delegating isolated contract compilation to worker Lambda", {
      developer: safeDeveloper,
      repo: safeRepo,
      version: safeVersion,
      chain,
    });

    // Execute untrusted userMod.verify() + SmartContract.compile() ONLY on worker-<chain>
    // (never inside deploy Lambda) and retry if the target container holds a loaded o1js agent.
    const compileRes = await invokeVerifyCompileWithRetry({
      cloudChain,
      payload: {
        command: "verifyCompile",
        id,
        jobId,
        developer: safeDeveloper,
        repo: safeRepo,
        version: safeVersion,
        chain,
        expectedPkgDigest,
      },
      timeoutMs: VERIFY_CHILD_TIMEOUT_MS,
    });

    if (!compileRes || !compileRes.ok) {
      const reason =
        compileRes?.ok === false
          ? compileRes.error
          : "verification compilation failed";
      console.error("verifyCompile failed:", reason);
      const billedDuration = Math.max(1, Date.now() - timeStarted);
      await JobsTable.updateStatus({
        id,
        jobId,
        status: "failed",
        result: reason,
        billedDuration,
        maxAttempts: 1,
      });
      await billDeployJobViaSequencer({
        id,
        jobId,
        developer: safeDeveloper,
        repo: safeRepo,
        chain,
        billedDuration,
        brokerToken,
      });
      return false;
    }

    const verificationResult = await verifyCompiledAgainstChain({
      compiledAnswer: compileRes.compiledAnswer,
      chain,
    });
    console.log("verificationResult", verificationResult);
    console.timeEnd("verified");

    if (verificationResult === undefined) {
      console.error("Error verifying contract");
      const billedDuration = Math.max(1, Date.now() - timeStarted);
      await JobsTable.updateStatus({
        id,
        jobId: jobId,
        status: "failed",
        result: "verification failed",
        billedDuration,
        maxAttempts: 1,
      });
      await billDeployJobViaSequencer({
        id,
        jobId,
        developer: safeDeveloper,
        repo: safeRepo,
        chain,
        billedDuration,
        brokerToken,
      });
      return false;
    }

    const address = verificationResult.account;
    if (!isValidMinaPublicKey(address)) {
      throw new Error(`Invalid Mina address: ${address}`);
    }

    const jsonKey = `${chain}/zkapp/${address}.json`;
    const zipKey = `${chain}/zkapp/${address}.zip`;
    const existingJsonFile = new S3File(VERIFICATION_BUCKET, jsonKey);
    if ((await existingJsonFile.metadataStrict()) !== undefined) {
      const existingObj = await existingJsonFile.get();
      const existingText = await existingObj?.Body?.transformToString("utf8");
      if (existingText) {
        try {
          const existingMeta = JSON.parse(existingText) as VerificationAnswer;
          if (
            existingMeta?.verificationKey?.hash ===
              verificationResult.verificationKey.hash &&
            existingMeta.id !== id
          ) {
            console.error(
              "verify: refusing to overwrite already-verified contract owned by another user",
              { chain, address, existingOwner: existingMeta.id, id }
            );
            const billedDuration = Math.max(1, Date.now() - timeStarted);
            await JobsTable.updateStatus({
              id,
              jobId,
              status: "failed",
              result: "Contract is already verified by another owner",
              billedDuration,
              maxAttempts: 1,
            });
            await billDeployJobViaSequencer({
              id,
              jobId,
              developer: safeDeveloper,
              repo: safeRepo,
              chain,
              billedDuration,
              brokerToken,
            });
            return false;
          }
        } catch {
          // ignore malformed legacy JSON
        }
      }
    }

    const finalResult: VerificationAnswer = {
      ...verificationResult,
      id,
      developer: safeDeveloper,
      repo: safeRepo,
    };

    // CRITICAL-3: Upload the untampered source zip directly from deploy's private /tmp (never shared EFS)
    await copyZip({
      bucket: VERIFICATION_BUCKET,
      key: zipKey,
      folder: localZipDir,
      file: filename,
    });

    const file = new S3File(VERIFICATION_BUCKET, jsonKey);
    await file.put(JSON.stringify(finalResult, null, 2), "application/json");

    await publishVerification({
      chain,
      account: address,
      metadata: finalResult,
      developer: safeDeveloper,
      repo: safeRepo,
      id,
      jobId,
    });

    verifySucceeded = true;

    const billedDuration = Math.max(1, Date.now() - timeStarted);
    await JobsTable.updateStatus({
      id,
      jobId: jobId,
      status: "finished",
      result: "verified",
      billedDuration,
      maxAttempts: 1,
    });
    await billDeployJobViaSequencer({
      id,
      jobId,
      developer: safeDeveloper,
      repo: safeRepo,
      chain,
      billedDuration,
      brokerToken,
    });

    console.time("cleared old deployment");
    const folders = await listFiles(repoDir, false);
    console.log("deployed versions:", folders);
    for (const folder of folders) {
      if (folder !== versionStr) {
        console.log("deleting old version", folder);
        await fs.rm(assertPathInside(repoDir, path.join(repoDir, folder)), {
          recursive: true,
          force: true,
        });
      }
    }
    await listFiles(repoDir, true);
    console.timeEnd("cleared old deployment");
    Memory.info("deployed");
    console.timeEnd("deployed");
    await sleep(1000);
    return true;
  } catch (err: any) {
    console.error(err);
    console.error("Error verifying package");
    const msg = err?.message ?? err?.toString();
    if (jobId !== "test")
      await JobsTable.updateStatus({
        id,
        jobId: jobId,
        status: "failed",
        result:
          "verify error: " +
          (msg && typeof msg === "string"
            ? msg
            : "exception while installing dependencies and verifying"),
        billedDuration: 0,
      });
    Memory.info("verify error");
    console.timeEnd("deployed");
    await sleep(1000);
    return false;
  } finally {
    if (localBuildRoot) {
      await fs
        .rm(localBuildRoot, { recursive: true, force: true })
        .catch(() => {});
    }
    if (!verifySucceeded && versionDir) {
      await fs
        .rm(versionDir, { recursive: true, force: true })
        .catch(() => {});
    }
  }
}

async function verifyCompiledAgainstChain(params: {
  compiledAnswer: VerificationAnswer;
  chain: SupportedChain;
}): Promise<VerificationAnswer | undefined> {
  const { compiledAnswer, chain } = params;
  const address = compiledAnswer?.account;
  if (!isValidMinaPublicKey(address)) {
    console.error("Invalid Mina public key:", address);
    return undefined;
  }

  const net = networks.find((n) => (n.chainId as SupportedChain) === chain);
  if (net === undefined) {
    console.error("Network not supported or not found:", chain);
    return undefined;
  }

  const account = await getAccountFromGraphQL({
    publicKey: address,
    mina: net.mina,
  });
  if (account?.verificationKey === undefined) {
    console.error("Account does not have a verification key");
    return undefined;
  }
  console.log(
    `Account ${address} verification key hash:`,
    account.verificationKey.hash
  );

  if (
    compiledAnswer.verificationKey?.verificationKey !==
    account.verificationKey.verificationKey
  ) {
    console.error("Verification key does not match account verification key");
    return undefined;
  }
  if (compiledAnswer.verificationKey?.hash !== account.verificationKey.hash) {
    console.error(
      "Verification key hash does not match account verification key hash"
    );
    return undefined;
  }
  console.log("SmartContract is verified");
  return compiledAnswer;
}
