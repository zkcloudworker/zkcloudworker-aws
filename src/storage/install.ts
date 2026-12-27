import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { assertPathInside, listFiles } from "./files.js";
import * as fs from "node:fs/promises";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import * as path from "node:path";

const ALLOWED_PACKAGE_MANAGERS = new Set(["npm", "yarn", "pnpm"]);
const SHELL_META_PATTERN = /[;&|`$<>()\n\r\\"'*?!~{}[\]]/;

const TASK_ROOT = process.env.LAMBDA_TASK_ROOT ?? process.cwd();
const TASK_NODE_BIN = path.resolve(TASK_ROOT, "node_modules", ".bin");
const COREPACK_BIN = path.join(TASK_NODE_BIN, "corepack");

const INSTALL_TIMEOUT_MS = 300_000; // 5 minutes
const BUILD_TIMEOUT_MS = 180_000; // 3 minutes

const DISALLOWED_TSC_FLAGS = new Set([
  "-w",
  "--watch",
  "-b",
  "--build",
  "--generatecpuprofile",
  "--generatetrace",
  "--locale",
  "--all",
  "--init",
  "--showconfig",
]);

const TSC_PATH_FLAGS = new Set([
  "-p",
  "--project",
  "--outdir",
  "--rootdir",
  "--declarationdir",
  "--tsbuildinfofile",
  "--outfile",
  "--maproot",
  "--sourceroot",
  "--baseurl",
]);

const STRIP_BEFORE_INSTALL = [
  "node_modules",
  ".npm-extension.mjs",
  ".npm-extension.cjs",
  ".npm-extension.js",
  "npm-shrinkwrap.json",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".yarnrc.yaml",
  "yarn.config.cjs",
  "yarn.config.mjs",
  ".yarn",
  ".pnp.cjs",
  ".pnp.loader.mjs",
  "pnpm-workspace.yaml",
  "pnpm-workspace.yml",
  ".pnpmfile.cjs",
  ".pnpmfile.mjs",
  ".pnpmfile.js",
  "pnpmfile.js",
  "pnpmfile.cjs",
  "pnpmfile.mjs",
];

const PROTECTED_O1JS_RUNTIME_DEPS = new Set([
  "@noble/hashes",
  "blakejs",
  "cachedir",
  "libsodium-wrappers-sumo",
  "libsodium-sumo",
  "reflect-metadata",
  "stacktrace-js",
  "error-stack-parser",
  "stackframe",
  "stack-generator",
  "stacktrace-gps",
  "source-map",
  "tslib",
]);

export function isProtectedCompilerOrProverPackageName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return (
    lower === "typescript" ||
    lower.startsWith("@typescript/") ||
    lower === "o1js" ||
    lower.startsWith("@o1js/") ||
    PROTECTED_O1JS_RUNTIME_DEPS.has(lower)
  );
}

function isAllowedCjsShimAlias(
  installedName: string,
  tarballName: string
): boolean {
  const installedLower = installedName.toLowerCase();
  const tarballLower = tarballName.toLowerCase();
  if (
    isProtectedCompilerOrProverPackageName(installedLower) ||
    isProtectedCompilerOrProverPackageName(tarballLower)
  ) {
    return false;
  }
  return (
    installedLower.endsWith("-cjs") &&
    installedLower.slice(0, -4) === tarballLower
  );
}

function assertCanonicalRegistryTarballForPackage(
  pkgName: string,
  resolvedUrl: URL,
  context: string
): void {
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(resolvedUrl.pathname);
  } catch {
    throw new Error(`Malformed URL path in ${context}: ${resolvedUrl.href}`);
  }
  const sepIdx = decodedPath.indexOf("/-/");
  if (sepIdx <= 1) {
    throw new Error(
      `Invalid registry tarball URL path in ${context}: ${resolvedUrl.href}`
    );
  }
  const tarballPkgName = decodedPath.slice(1, sepIdx);
  const expectedLower = pkgName.toLowerCase();
  const actualLower = tarballPkgName.toLowerCase();
  if (actualLower === expectedLower) return;
  if (isAllowedCjsShimAlias(pkgName, tarballPkgName)) return;
  throw new Error(
    `Unexpected resolved URL for ${pkgName} in ${context}: ${resolvedUrl.href} (tarball package ${tarballPkgName})`
  );
}

function extractPackageNameFromNpmLockKey(pkgKey: string): string {
  const idx = pkgKey.lastIndexOf("node_modules/");
  if (idx === -1) {
    throw new Error(`Invalid package key in lockfile: ${pkgKey}`);
  }
  const name = pkgKey.slice(idx + "node_modules/".length);
  if (
    !name ||
    !/^(?:@[a-z0-9._-]+\/[a-z0-9._-]+|[a-z0-9._-]+)$/i.test(name)
  ) {
    throw new Error(`Invalid package name in lockfile key: ${pkgKey}`);
  }
  return name;
}

function extractYarnHeaderPkgNames(header: string): string[] {
  const cleaned = header.trim().replace(/:$/, "");
  if (!cleaned) return [];
  const names: string[] = [];
  for (const part of cleaned.split(",")) {
    const token = part.trim().replace(/^['"]|['"]$/g, "");
    const m = /^((?:@[^/\s@]+\/)?[^@\s]+)@/.exec(token);
    if (m) {
      names.push(m[1]);
    }
  }
  return names;
}

function extractPnpmHeaderPkgName(header: string): string | undefined {
  const stripped = header.trim().replace(/^\/+/, "");
  const m = /^((?:@[^/\s@]+\/)?[^@\s]+)@/.exec(stripped);
  return m ? m[1] : undefined;
}

const ALLOWED_REGISTRY_ORIGINS = new Set([
  "https://registry.npmjs.org",
  "https://registry.yarnpkg.com",
]);

function assertOfficialRegistryUrl(rawUrl: string, context: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL in ${context}: ${rawUrl}`);
  }
  if (
    parsed.protocol !== "https:" ||
    !ALLOWED_REGISTRY_ORIGINS.has(parsed.origin)
  ) {
    throw new Error(`Non-registry URL in ${context}: ${rawUrl}`);
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    throw new Error(`Malformed URL path in ${context}: ${rawUrl}`);
  }
  if (decodedPath.includes("..") || decodedPath.includes("\\")) {
    throw new Error(`Path traversal in URL in ${context}: ${rawUrl}`);
  }
  return parsed;
}

export function buildSanitizedChildEnv(tempRoot: string): NodeJS.ProcessEnv {
  const homeDir = path.join(tempRoot, "home");
  const corepackHome = path.join(tempRoot, "corepack");
  const npmCacheDir = path.join(tempRoot, "npm-cache");
  const yarnCacheDir = path.join(tempRoot, "yarn-cache");
  const yarnGlobalDir = path.join(tempRoot, "yarn-global");
  const pnpmHomeDir = path.join(tempRoot, "pnpm-home");
  const pnpmStoreDir = path.join(tempRoot, "pnpm-store");

  const env: NodeJS.ProcessEnv = {
    PATH: `${TASK_NODE_BIN}${path.delimiter}${process.env.PATH ?? "/var/lang/bin:/usr/local/bin:/usr/bin:/bin"}`,
    HOME: homeDir,
    COREPACK_HOME: corepackHome,
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    COREPACK_ENABLE_STRICT: "0",
    TMPDIR: tempRoot,
    npm_config_cache: npmCacheDir,
    npm_config_ignore_scripts: "true",
    npm_config_store_dir: pnpmStoreDir,
    YARN_CACHE_FOLDER: yarnCacheDir,
    YARN_GLOBAL_FOLDER: yarnGlobalDir,
    YARN_ENABLE_SCRIPTS: "0",
    // MEDIUM-2: Ensure Yarn Berry (v2/v3/v4) materializes node_modules/ even after .yarnrc.yml is stripped
    YARN_NODE_LINKER: "node-modules",
    PNPM_HOME: pnpmHomeDir,
  };
  for (const key of [
    "NODE_ENV",
    "LANG",
    "LC_ALL",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
  ]) {
    if (process.env[key]) {
      env[key] = process.env[key];
    }
  }
  return env;
}

export function stripJsonComments(input: string): string {
  // Single-pass state machine that preserves string literals verbatim
  let noComments = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];
    if (inString) {
      noComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n") i++;
      noComments += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (
        i < input.length &&
        !(input[i] === "*" && input[i + 1] === "/")
      ) {
        i++;
      }
      i++;
      continue;
    }
    noComments += ch;
  }

  // Strip trailing commas ONLY outside string literals
  let out = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j])) j++;
      if (noComments[j] === "}" || noComments[j] === "]") {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function assertSafeRelativeTsPath(
  folder: string,
  baseDir: string,
  value: string,
  field: string
): void {
  if (
    value.includes("\0") ||
    value.startsWith("/") ||
    value.startsWith("~") ||
    value.includes("..")
  ) {
    throw new Error(`tsconfig ${field} escapes project folder: ${value}`);
  }
  // Allow glob wildcards inside folder after stripping trailing glob pattern for resolution check
  const staticPrefix = value.split(/[*?[\]]/)[0] || ".";
  assertPathInside(folder, path.resolve(baseDir, staticPrefix), true);
}

function assertNotInsideNodeModules(
  folder: string,
  targetPath: string,
  label: string
): void {
  const rel = path
    .relative(path.resolve(folder), path.resolve(targetPath))
    .split(path.sep)
    .join("/");
  if (
    rel === "node_modules" ||
    rel.startsWith("node_modules/") ||
    rel.includes("/node_modules/") ||
    rel.endsWith("/node_modules")
  ) {
    throw new Error(`${label} must not target node_modules: ${targetPath}`);
  }
}

export async function validateTsConfig(
  folder: string,
  tsconfigRelPath: string = "tsconfig.json",
  visited: Set<string> = new Set()
): Promise<void> {
  const resolvedInput = assertPathInside(
    folder,
    path.resolve(folder, tsconfigRelPath),
    true
  );
  let tsconfigPath = resolvedInput;
  if (existsSync(tsconfigPath) && statSync(tsconfigPath).isDirectory()) {
    tsconfigPath = assertPathInside(
      folder,
      path.join(tsconfigPath, "tsconfig.json")
    );
  }
  if (!existsSync(tsconfigPath)) return;

  if (visited.has(tsconfigPath)) {
    throw new Error(`Cyclic tsconfig extends detected at ${tsconfigRelPath}`);
  }
  if (visited.size > 8) {
    throw new Error("tsconfig extends chain too deep");
  }
  visited.add(tsconfigPath);

  const baseDir = path.dirname(tsconfigPath);
  const raw = await fs.readFile(tsconfigPath, "utf8");
  let parsed: any;
  try {
    parsed = JSON.parse(stripJsonComments(raw));
  } catch {
    throw new Error(`Invalid JSON in ${path.relative(folder, tsconfigPath)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid tsconfig object in ${tsconfigRelPath}`);
  }

  if (parsed.extends !== undefined) {
    const extendsList = Array.isArray(parsed.extends)
      ? parsed.extends
      : [parsed.extends];
    for (const ext of extendsList) {
      if (typeof ext !== "string" || ext.length === 0 || ext.includes("\0")) {
        throw new Error("Invalid tsconfig extends value");
      }
      if (ext.startsWith("/") || ext.startsWith("~") || ext.includes("..")) {
        throw new Error(`tsconfig extends escapes project folder: ${ext}`);
      }
      if (!ext.startsWith("./")) {
        throw new Error(
          `External tsconfig extends is not allowed for security: ${ext}`
        );
      }
      // CRITICAL-2: Handle directory extends ("./sub" -> "./sub/tsconfig.json") AND require target file to exist
      const directTarget = assertPathInside(
        folder,
        path.resolve(baseDir, ext),
        true
      );
      let resolvedExtTarget: string | undefined;
      if (existsSync(directTarget) && statSync(directTarget).isDirectory()) {
        resolvedExtTarget = assertPathInside(
          folder,
          path.join(directTarget, "tsconfig.json")
        );
      } else if (existsSync(directTarget)) {
        resolvedExtTarget = directTarget;
      } else if (!ext.endsWith(".json")) {
        const withJson = assertPathInside(
          folder,
          path.resolve(baseDir, `${ext}.json`)
        );
        if (existsSync(withJson)) {
          resolvedExtTarget = withJson;
        }
      }
      if (!resolvedExtTarget || !existsSync(resolvedExtTarget)) {
        throw new Error(
          `Referenced tsconfig extends target not found: ${ext}`
        );
      }
      await validateTsConfig(
        folder,
        path.relative(folder, resolvedExtTarget),
        visited
      );
    }
  }

  for (const listField of ["files", "include", "exclude"]) {
    if (Array.isArray(parsed[listField])) {
      for (const entry of parsed[listField]) {
        if (typeof entry !== "string") {
          throw new Error(`Invalid entry in tsconfig ${listField}`);
        }
        assertSafeRelativeTsPath(folder, baseDir, entry, listField);
      }
    }
  }

  if (Array.isArray(parsed.references)) {
    for (const ref of parsed.references) {
      if (typeof ref?.path === "string") {
        assertSafeRelativeTsPath(folder, baseDir, ref.path, "references.path");
      }
    }
  }

  const opts = parsed.compilerOptions;
  if (opts && typeof opts === "object") {
    if (Array.isArray(opts.plugins) && opts.plugins.length > 0) {
      throw new Error("tsconfig compilerOptions.plugins is not allowed");
    }
    const outputKeys = new Set([
      "outDir",
      "declarationDir",
      "tsBuildInfoFile",
      "outFile",
    ]);
    for (const key of [
      "outDir",
      "rootDir",
      "declarationDir",
      "tsBuildInfoFile",
      "outFile",
      "baseUrl",
    ]) {
      const val = opts[key];
      if (typeof val === "string" && val.length > 0) {
        assertSafeRelativeTsPath(
          folder,
          baseDir,
          val,
          `compilerOptions.${key}`
        );
        if (outputKeys.has(key)) {
          assertNotInsideNodeModules(
            folder,
            path.resolve(baseDir, val),
            `tsconfig compilerOptions.${key}`
          );
        }
      }
    }
    for (const arrKey of ["rootDirs", "typeRoots"]) {
      if (Array.isArray(opts[arrKey])) {
        for (const val of opts[arrKey]) {
          if (typeof val === "string" && val.length > 0) {
            assertSafeRelativeTsPath(
              folder,
              baseDir,
              val,
              `compilerOptions.${arrKey}`
            );
          }
        }
      }
    }
    if (opts.paths && typeof opts.paths === "object") {
      for (const targets of Object.values(opts.paths)) {
        if (Array.isArray(targets)) {
          for (const target of targets) {
            if (typeof target === "string" && target.length > 0) {
              assertSafeRelativeTsPath(
                folder,
                baseDir,
                target,
                "compilerOptions.paths"
              );
            }
          }
        }
      }
    }
  }
}

function validateDepSpecifier(pkgName: string, spec: unknown): void {
  if (typeof spec !== "string") return;
  const raw = spec.trim();
  const trimmed = raw.toLowerCase();
  if (trimmed.length === 0) return;

  // CRITICAL-1 + CRITICAL-2(b): Forbid ALL npm: aliases in package.json (prevents aliasing
  // @typescript/typescript-*, o1js, o1js runtime deps, or any compiler/prover dependency).
  if (trimmed.startsWith("npm:")) {
    throw new Error(
      `Aliased specifier is not allowed for ${pkgName}: ${spec}`
    );
  }

  // CRITICAL-2: Block GitHub "owner/repo" shorthand, URLs, file:, link:, git:, patch:, etc.
  if (
    raw.includes(":") ||
    raw.includes("/") ||
    raw.includes("\\") ||
    raw.includes("..") ||
    !/^[0-9A-Za-z.*^~<>=| +_-]{1,128}$/.test(raw)
  ) {
    throw new Error(
      `Non-registry dependency specifier is not allowed for ${pkgName}: ${spec}`
    );
  }
}

const MAX_LOCKFILE_BYTES = 20 * 1024 * 1024; // 20 MB

// CRITICAL-2 + CRITICAL-3: Reject YAML/Yarn escapes, control chars, tabs, explicit ? keys
// (including inside flow mappings like `{? directory`), standalone directory/tarball tokens,
// tags, anchors/aliases, block scalars, and patch hooks.
function assertNoLockfileEscapesOrYamlTricks(
  content: string,
  label: string
): void {
  if (content.includes("\\")) {
    throw new Error(
      `Backslash escape sequences are not allowed in ${label}`
    );
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(content)) {
    throw new Error(`Disallowed control character in ${label}`);
  }
  if (label === "pnpm-lock.yaml" && content.includes("\t")) {
    throw new Error(`Tab indentation is not allowed in ${label}`);
  }
  if (/^\t/m.test(content)) {
    throw new Error(`Tab indentation is not allowed in ${label}`);
  }
  if (/(?:^|[\s{[,])\?(?:\s|$)/m.test(content)) {
    throw new Error(`YAML explicit mapping keys (?) are not allowed in ${label}`);
  }
  if (
    /(?<![A-Za-z0-9._/-])(?:directory|tarball)(?![A-Za-z0-9._/-])/i.test(
      content
    )
  ) {
    throw new Error(
      `Disallowed non-registry entry (directory/tarball) in ${label}`
    );
  }
  if (/\b(?:patchedDependencies|packageExtensions|pnpmfile)\b/i.test(content)) {
    throw new Error(`Package manager patch/hook directives are not allowed in ${label}`);
  }
  if (/(?:^|\s)!(?:!|<)/m.test(content)) {
    throw new Error(`YAML tags are not allowed in ${label}`);
  }
  if (/(?:^|[\s,{[])[&*][A-Za-z0-9_-]/m.test(content)) {
    throw new Error(`YAML anchors or aliases are not allowed in ${label}`);
  }
  if (/:\s*[|>][-+\d]*\s*(?:#.*)?$/m.test(content)) {
    throw new Error(`YAML block scalars are not allowed in ${label}`);
  }
}

function stripLockfileCommentOutsideQuotes(rawLine: string): string {
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i];
    if (quote) {
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(rawLine[i - 1]))) {
      return rawLine.slice(0, i).trim();
    }
  }
  return rawLine.trim();
}

const DISALLOWED_LOCKFILE_PROTOCOL_OR_KEY_RE =
  /(?:^|[\s,{['"@])(?:patchedDependencies|packageExtensions|pnpmfile|directory|tarball|file|link|portal|patch|exec|git|github|gitlab|bitbucket|ssh)\s*['"]?\s*:/i;

const PNPM_ALLOWED_EMPTY_FLOW_RE = /^[A-Za-z0-9._'"+/@()-]+:\s*\{\s*\}$/;
const PNPM_ALLOWED_RESOLUTION_INTEGRITY_FLOW_RE =
  /^resolution:\s*\{\s*integrity:\s*['"]?[A-Za-z0-9+/=-]+['"]?\s*\}$/;
const PNPM_ALLOWED_ENGINES_FLOW_RE =
  /^engines:\s*\{\s*(?:['"]?[A-Za-z0-9._-]+['"]?\s*:\s*['"]?[0-9A-Za-z.*^~<>=| +_-]+['"]?\s*,?\s*)+\}$/;
const PNPM_ALLOWED_OPTIONAL_FLOW_RE =
  /^[A-Za-z0-9._'"+/@()-]+:\s*\{\s*optional:\s*(?:true|false)\s*\}$/;

const YARN_QUOTED_DIRECTIVE_KEY_RE =
  /^['"](?:resolved|resolution|version|checksum|integrity|tarball|directory|patch|patchedDependencies|packageExtensions|pnpmfile|file|link|portal|exec|git|github|gitlab|bitbucket|ssh|url|path)['"]\s*[:\s]/i;
const YARN_QUOTED_DEP_LINE_RE =
  /^['"](?:@[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+|[A-Za-z0-9._-]+)['"](?:\s+['"][0-9A-Za-z.*^~<>=| +_-]+['"]|\s*:\s*['"]?(?:npm:)?[0-9A-Za-z.*^~<>=| +_-]+['"]?|\s*:)$/;

const PNPM_QUOTED_DIRECTIVE_KEY_RE =
  /^['"](?:resolution|resolved|tarball|directory|patchedDependencies|packageExtensions|pnpmfile|file|link|portal|patch|exec|git|github|gitlab|bitbucket|ssh|url|path|integrity|engines|cpu|os|libc|hasBin|bundledDependencies|deprecated)['"]\s*:/i;
const PNPM_QUOTED_PKG_DEP_LINE_RE =
  /^['"](?:@[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+|[A-Za-z0-9._-]+)['"]\s*:(?:\s*['"]?[0-9A-Za-z.*^~<>=| +_@/()-]+['"]?)?$/;

export function validateYarnLockContent(content: string): void {
  if (Buffer.byteLength(content, "utf8") > MAX_LOCKFILE_BYTES) {
    throw new Error("yarn.lock exceeds maximum allowed size");
  }
  assertNoLockfileEscapesOrYamlTricks(content, "yarn.lock");
  if (content.includes("{") || content.includes("}")) {
    throw new Error("YAML flow mappings ({ / }) are not allowed in yarn.lock");
  }
  const lines = content.split(/\r?\n/);
  let currentHeader = "";
  let headerAcc = "";
  for (const rawLine of lines) {
    const line = stripLockfileCommentOutsideQuotes(rawLine);
    if (!line || line.startsWith("#")) continue;

    const isIndented = rawLine.startsWith(" ") || rawLine.startsWith("\t");
    if (!isIndented) {
      // R9 LOW-1: Clear stale currentHeader immediately when starting a new unindented header
      if (!headerAcc) {
        currentHeader = "";
      }
      headerAcc = headerAcc ? `${headerAcc} ${line}` : line;
      if (line.endsWith(":")) {
        currentHeader = headerAcc.replace(/['"]/g, "");
        headerAcc = "";
      }
    } else {
      headerAcc = "";
      // CRITICAL-2 + R9 HIGH-1: Reject quoted directive keys ("resolved"/"resolution"/"tarball"/...)
      // while allowing valid Yarn v1 ("pkg" "^1.0.0"), Yarn Berry ("@scope/pkg": "npm:^1.7.1"),
      // and Yarn Berry dependenciesMeta/peerDependenciesMeta ("@o1js/native":) entries.
      if (line.startsWith('"') || line.startsWith("'")) {
        if (
          YARN_QUOTED_DIRECTIVE_KEY_RE.test(line) ||
          !YARN_QUOTED_DEP_LINE_RE.test(line)
        ) {
          throw new Error(
            `Quoted lockfile property key is not allowed in yarn.lock: ${line.slice(0, 120)}`
          );
        }
      }
    }

    // Disallow non-registry protocols and dangerous keys case-insensitively
    if (
      DISALLOWED_LOCKFILE_PROTOCOL_OR_KEY_RE.test(line) ||
      /\bgit\+/i.test(line)
    ) {
      throw new Error(
        `Disallowed non-registry protocol in yarn.lock: ${line.slice(0, 120)}`
      );
    }

    const headerPkgNames = extractYarnHeaderPkgNames(currentHeader);

    // Case-insensitive URL validation via URL parser (blocks HTTPS:// uppercase bypass)
    const urls = line.match(/https?:\/\/[^\s"'#},]+/gi);
    if (urls) {
      for (const u of urls) {
        const parsed = assertOfficialRegistryUrl(u, "yarn.lock");
        if (headerPkgNames.length === 0) {
          throw new Error(
            `Unexpected registry URL outside package stanza in yarn.lock: ${u}`
          );
        }
        for (const hPkg of headerPkgNames) {
          assertCanonicalRegistryTarballForPackage(hPkg, parsed, "yarn.lock");
        }
      }
    }

    // Yarn Berry resolution line validation (strict — no isIndented bypass, universal package identity)
    if (/^resolution\s*:/i.test(line)) {
      const resMatch = line.match(/^resolution:\s*['"]?([^'"]+)['"]?$/i);
      if (!resMatch) {
        throw new Error(`Malformed resolution line in yarn.lock: ${line.slice(0, 120)}`);
      }
      const resVal = resMatch[1].trim();
      if (resVal.endsWith("@workspace:.")) {
        // R10 LOW-1: Require @workspace:. resolution to match a @workspace:. stanza header for the same package
        const wsPkgName = resVal.slice(0, -"@workspace:.".length);
        if (
          headerPkgNames.length === 0 ||
          !currentHeader.includes("@workspace:.")
        ) {
          throw new Error(
            `Unexpected workspace resolution outside workspace stanza in yarn.lock: ${resVal}`
          );
        }
        for (const hPkg of headerPkgNames) {
          if (hPkg.toLowerCase() !== wsPkgName.toLowerCase()) {
            throw new Error(
              `Unexpected workspace resolution for ${hPkg} in yarn.lock: ${resVal}`
            );
          }
        }
      } else {
        const berryMatch = /^((?:@[^/\s@]+\/)?[^@\s]+)@npm:([^\s]+)$/.exec(
          resVal
        );
        if (!berryMatch) {
          throw new Error(`Non-npm resolution in yarn.lock: ${resVal}`);
        }
        const resPkgName = berryMatch[1];
        if (headerPkgNames.length === 0) {
          throw new Error(
            `Unexpected resolution outside package stanza in yarn.lock: ${resVal}`
          );
        }
        for (const hPkg of headerPkgNames) {
          if (
            hPkg.toLowerCase() !== resPkgName.toLowerCase() &&
            !isAllowedCjsShimAlias(hPkg, resPkgName)
          ) {
            throw new Error(
              `Unexpected resolution for ${hPkg} in yarn.lock: ${resVal}`
            );
          }
        }
      }
    }

    // Yarn v1 resolved URL validation (strict — no isIndented bypass, universal package identity)
    if (/^resolved(?:\s|:)/i.test(line)) {
      const resolvedMatch = line.match(/^resolved:?\s+['"]?([^\s'"]+)['"]?$/i);
      if (!resolvedMatch) {
        throw new Error(`Malformed resolved line in yarn.lock: ${line.slice(0, 120)}`);
      }
      const resolvedUrl = assertOfficialRegistryUrl(
        resolvedMatch[1],
        "yarn.lock"
      );
      if (headerPkgNames.length === 0) {
        throw new Error(
          `Unexpected resolved URL outside package stanza in yarn.lock: ${resolvedMatch[1]}`
        );
      }
      for (const hPkg of headerPkgNames) {
        assertCanonicalRegistryTarballForPackage(
          hPkg,
          resolvedUrl,
          "yarn.lock"
        );
      }
    }
  }
}

export function validatePnpmLockContent(content: string): void {
  if (Buffer.byteLength(content, "utf8") > MAX_LOCKFILE_BYTES) {
    throw new Error("pnpm-lock.yaml exceeds maximum allowed size");
  }
  assertNoLockfileEscapesOrYamlTricks(content, "pnpm-lock.yaml");
  const lines = content.split(/\r?\n/);
  let currentSection = "";
  let pkgIndent = -1;
  let currentPkgHeader = "";
  for (const rawLine of lines) {
    const line = stripLockfileCommentOutsideQuotes(rawLine);
    if (!line || line.startsWith("#")) continue;

    // CRITICAL-2: Track YAML indentation dynamically (blocks 1-space / non-2-space indent bypasses)
    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent === 0) {
      currentSection = line.endsWith(":")
        ? line.slice(0, -1).replace(/^['"]|['"]$/g, "").trim()
        : "";
      pkgIndent = -1;
      currentPkgHeader = "";
    } else if (currentSection === "packages" || currentSection === "snapshots") {
      if (pkgIndent === -1) {
        pkgIndent = indent;
      }
      if (indent === pkgIndent && line.endsWith(":")) {
        currentPkgHeader = line.slice(0, -1).replace(/^['"]|['"]$/g, "");
      } else if (indent > pkgIndent) {
        // R9 HIGH-1 + R10 LOW-2: Block quoted directive/metadata keys ("resolution", "tarball", etc.) while
        // allowing valid quoted scoped package dependencies ('@noble/hashes': 1.8.2,
        // '@silvana-one/storage': 2.0.0(o1js@3.1.0), '@o1js/native':, '@o1js/native': {optional: true}).
        if (line.startsWith('"') || line.startsWith("'")) {
          if (
            PNPM_QUOTED_DIRECTIVE_KEY_RE.test(line) ||
            (!PNPM_QUOTED_PKG_DEP_LINE_RE.test(line) &&
              !PNPM_ALLOWED_OPTIONAL_FLOW_RE.test(line))
          ) {
            throw new Error(
              `Quoted property key is not allowed in pnpm-lock.yaml: ${line.slice(0, 120)}`
            );
          }
        }
      }
    }

    // Block quoted dangerous keys anywhere (including flow mappings `{ "tarball": ... }`)
    if (
      /['"](?:tarball|directory|patchedDependencies|packageExtensions|pnpmfile|file|link|portal|patch|exec|git|github|gitlab|bitbucket|ssh)['"]\s*:/i.test(
        line
      )
    ) {
      throw new Error(
        `Disallowed quoted key in pnpm-lock.yaml: ${line.slice(0, 120)}`
      );
    }

    if (
      DISALLOWED_LOCKFILE_PROTOCOL_OR_KEY_RE.test(line) ||
      /\bgit\+/i.test(line)
    ) {
      throw new Error(
        `Disallowed non-registry entry in pnpm-lock.yaml: ${line.slice(0, 120)}`
      );
    }

    // Reject npm: aliases targeting any protected package (or any direct importer dependency)
    const npmAliasMatches = line.matchAll(
      /\bnpm:((?:@[^/\s'"]+\/)?[a-z0-9._-]+)(?:@|\b)/gi
    );
    for (const m of npmAliasMatches) {
      const targetPkg = m[1];
      if (
        currentSection === "importers" ||
        isProtectedCompilerOrProverPackageName(targetPkg)
      ) {
        throw new Error(
          `Aliased npm: entry is not allowed in pnpm-lock.yaml: ${line.slice(0, 120)}`
        );
      }
    }

    const urls = line.match(/https?:\/\/[^\s"'#},]+/gi);
    if (urls) {
      const pkgName = extractPnpmHeaderPkgName(currentPkgHeader);
      for (const u of urls) {
        const parsed = assertOfficialRegistryUrl(u, "pnpm-lock.yaml");
        if (!pkgName) {
          throw new Error(
            `Unexpected registry URL outside package stanza in pnpm-lock.yaml: ${u}`
          );
        }
        assertCanonicalRegistryTarballForPackage(
          pkgName,
          parsed,
          "pnpm-lock.yaml"
        );
      }
    }

    // CRITICAL-3 + R9 HIGH-1: Reject any flow mapping ({ / }) except safe empty stanzas,
    // `resolution: { integrity: ... }`, `engines: { node: ... }`, or `pkg: { optional: true|false }`.
    if (line.includes("{") || line.includes("}")) {
      if (
        !PNPM_ALLOWED_EMPTY_FLOW_RE.test(line) &&
        !PNPM_ALLOWED_RESOLUTION_INTEGRITY_FLOW_RE.test(line) &&
        !PNPM_ALLOWED_ENGINES_FLOW_RE.test(line) &&
        !PNPM_ALLOWED_OPTIONAL_FLOW_RE.test(line)
      ) {
        throw new Error(
          `Disallowed YAML flow mapping in pnpm-lock.yaml: ${line.slice(0, 120)}`
        );
      }
    }
  }
}

function validateSpecMap(map: unknown): void {
  if (!map || typeof map !== "object") return;
  for (const [k, v] of Object.entries(map as Record<string, unknown>)) {
    if (typeof v === "string") {
      validateDepSpecifier(k, v);
    } else if (v && typeof v === "object") {
      validateSpecMap(v);
    }
  }
}

function validateLegacyLockDependencies(deps: unknown, depth = 0): void {
  if (!deps || typeof deps !== "object" || depth > 20) return;
  for (const [pkgName, entry] of Object.entries(deps as Record<string, any>)) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.bundled === true) {
      throw new Error(
        `Bundled dependency not allowed in package-lock.json: ${pkgName}`
      );
    }
    if (typeof entry.resolved === "string") {
      const u = assertOfficialRegistryUrl(
        entry.resolved,
        `package-lock.json dependencies.${pkgName}`
      );
      assertCanonicalRegistryTarballForPackage(
        pkgName,
        u,
        `package-lock.json dependencies.${pkgName}`
      );
    }
    if (typeof entry.version === "string") {
      validateDepSpecifier(pkgName, entry.version);
    }
    if (entry.dependencies) {
      validateLegacyLockDependencies(entry.dependencies, depth + 1);
    }
  }
}

export async function validatePackageManifestAndLock(
  folder: string
): Promise<void> {
  const pkgPath = assertPathInside(folder, path.join(folder, "package.json"));
  if (!existsSync(pkgPath)) {
    throw new Error("package.json not found in archive");
  }
  const pkg = JSON.parse(await fs.readFile(pkgPath, "utf8"));

  // CRITICAL-2: Block npm 12 patchedDependencies / packageExtensions / workspaces / bundled deps / pnpm hooks
  const forbiddenTopLevel = [
    "patchedDependencies",
    "packageExtensions",
    "workspaces",
    "bundleDependencies",
    "bundledDependencies",
  ];
  for (const field of forbiddenTopLevel) {
    if (pkg[field] !== undefined) {
      throw new Error(
        `package.json field "${field}" is not allowed for security`
      );
    }
  }
  if (
    pkg.pnpm?.patchedDependencies !== undefined ||
    pkg.pnpm?.configDependencies !== undefined ||
    pkg.pnpm?.packageExtensions !== undefined ||
    pkg.pnpm?.pnpmfile !== undefined ||
    pkg.yarn?.patchedDependencies !== undefined ||
    pkg.devEngines?.packageManager !== undefined
  ) {
    throw new Error(
      "package.json package-manager hook/patch configuration is not allowed"
    );
  }
  if (pkg.packageManager !== undefined) {
    if (
      typeof pkg.packageManager !== "string" ||
      !/^(npm|yarn|pnpm)@\d+\.\d+\.\d+(?:\+sha[0-9a-fA-F:.]+)?$/.test(
        pkg.packageManager
      )
    ) {
      throw new Error(
        `Invalid packageManager format in package.json: ${String(pkg.packageManager)}`
      );
    }
  }

  validateSpecMap(pkg.dependencies);
  validateSpecMap(pkg.devDependencies);
  validateSpecMap(pkg.peerDependencies);
  validateSpecMap(pkg.optionalDependencies);
  validateSpecMap(pkg.overrides);
  validateSpecMap(pkg.resolutions);
  validateSpecMap(pkg.pnpm?.overrides);

  const lockPath = assertPathInside(
    folder,
    path.join(folder, "package-lock.json")
  );
  if (existsSync(lockPath)) {
    const lock = JSON.parse(await fs.readFile(lockPath, "utf8"));
    validateNpmLockObject(lock, "package-lock.json");
  }

  const yarnLockPath = assertPathInside(folder, path.join(folder, "yarn.lock"));
  if (existsSync(yarnLockPath)) {
    const yarnLockRaw = await fs.readFile(yarnLockPath, "utf8");
    validateYarnLockContent(yarnLockRaw);
  }

  const pnpmLockPath = assertPathInside(
    folder,
    path.join(folder, "pnpm-lock.yaml")
  );
  if (existsSync(pnpmLockPath)) {
    const pnpmLockRaw = await fs.readFile(pnpmLockPath, "utf8");
    validatePnpmLockContent(pnpmLockRaw);
  }
}

function validateNpmLockObject(lock: any, label: string): void {
  // CRITICAL-2: Reject lockfileVersion: 1 (only accept v2/v3 with packages map)
  if (
    (lock?.lockfileVersion !== 2 && lock?.lockfileVersion !== 3) ||
    !lock?.packages ||
    typeof lock.packages !== "object" ||
    Array.isArray(lock.packages)
  ) {
    throw new Error(
      `${label} must use lockfileVersion 2 or 3 with a valid packages map`
    );
  }
  const packages = lock.packages as Record<string, any>;
  for (const [pkgKey, entry] of Object.entries(packages)) {
    if (pkgKey === "") continue;
    if (
      entry?.link === true ||
      entry?.patched === true ||
      entry?.npmExtensionApplied === true ||
      entry?.packageExtensionsApplied === true ||
      entry?.inBundle === true
    ) {
      throw new Error(
        `Disallowed patched/linked/bundled entry in ${label}: ${pkgKey}`
      );
    }
    if (typeof entry?.resolved !== "string") {
      throw new Error(
        `Missing resolved registry URL in ${label} for ${pkgKey}`
      );
    }
    const u = assertOfficialRegistryUrl(entry.resolved, `${label} ${pkgKey}`);
    const pkgName = extractPackageNameFromNpmLockKey(pkgKey);
    assertCanonicalRegistryTarballForPackage(pkgName, u, `${label} ${pkgKey}`);
    if (
      typeof entry.name === "string" &&
      entry.name.toLowerCase() !== pkgName.toLowerCase() &&
      !isAllowedCjsShimAlias(pkgName, entry.name)
    ) {
      throw new Error(
        `Aliased package entry is not allowed in ${label}: ${pkgKey} (name=${entry.name}) -> ${entry.resolved}`
      );
    }
  }
  if (lock.dependencies) {
    validateLegacyLockDependencies(lock.dependencies);
  }
}

function resolveInstalledDepDir(
  parentPkgDir: string,
  depName: string,
  realNodeModules: string
): string | undefined {
  const folderRoot = path.dirname(realNodeModules);
  let dir = parentPkgDir;
  while (true) {
    const candidate = path.join(dir, "node_modules", ...depName.split("/"));
    if (existsSync(path.join(candidate, "package.json"))) {
      return candidate;
    }
    if (dir === folderRoot) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const topCandidate = path.join(realNodeModules, ...depName.split("/"));
  if (existsSync(path.join(topCandidate, "package.json"))) {
    return topCandidate;
  }
  return undefined;
}

// CRITICAL-2(b): BFS o1js's installed dependency graph (direct + transitive dependencies and present
// optionalDependencies) verifying every resolved package.json name matches and stays inside realNodeModules.
function verifyInstalledO1jsDependencyTree(folder: string): void {
  const nodeModulesDir = assertPathInside(
    folder,
    path.join(folder, "node_modules")
  );
  const o1jsDir = assertPathInside(
    nodeModulesDir,
    path.join(nodeModulesDir, "o1js")
  );
  if (!existsSync(path.join(o1jsDir, "package.json"))) {
    return;
  }
  const realNodeModules = realpathSync(nodeModulesDir);
  const realO1jsDir = assertPathInside(realNodeModules, realpathSync(o1jsDir));

  const queue: { dir: string; expectedName: string }[] = [
    { dir: realO1jsDir, expectedName: "o1js" },
  ];
  const visited = new Set<string>();

  while (queue.length > 0) {
    const { dir, expectedName } = queue.shift()!;
    const realDir = assertPathInside(realNodeModules, realpathSync(dir));
    const visitKey = `${realDir}::${expectedName}`;
    if (visited.has(visitKey)) continue;
    visited.add(visitKey);

    const pkgJsonPath = assertPathInside(realDir, path.join(realDir, "package.json"));
    let pkg: any;
    try {
      pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    } catch {
      throw new Error(
        `Invalid package.json in o1js dependency ${expectedName}`
      );
    }
    if (pkg?.name !== expectedName || typeof pkg?.version !== "string") {
      throw new Error(
        `o1js dependency package name mismatch: expected ${expectedName}, got ${String(pkg?.name)}`
      );
    }

    for (const depName of Object.keys(pkg.dependencies ?? {})) {
      const resolvedDir = resolveInstalledDepDir(
        realDir,
        depName,
        realNodeModules
      );
      if (!resolvedDir) {
        throw new Error(
          `Missing installed o1js dependency ${depName} required by ${expectedName}`
        );
      }
      queue.push({ dir: resolvedDir, expectedName: depName });
    }
    for (const optName of Object.keys(pkg.optionalDependencies ?? {})) {
      const resolvedDir = resolveInstalledDepDir(
        realDir,
        optName,
        realNodeModules
      );
      if (resolvedDir) {
        queue.push({ dir: resolvedDir, expectedName: optName });
      }
    }
  }
}

// CRITICAL-2 + MEDIUM-3: Verify post-install lockfiles (npm, yarn, and pnpm) and o1js's installed
// dependency tree BEFORE running tsc or returning built artifacts.
export async function verifyInstalledPackageProvenance(
  folder: string,
  packageManager?: string
): Promise<void> {
  await validatePackageManifestAndLock(folder);
  const hiddenNpmLockPath = assertPathInside(
    folder,
    path.join(folder, "node_modules", ".package-lock.json")
  );
  if (existsSync(hiddenNpmLockPath)) {
    const hiddenLock = JSON.parse(await fs.readFile(hiddenNpmLockPath, "utf8"));
    validateNpmLockObject(hiddenLock, "node_modules/.package-lock.json");
  } else if (packageManager === "npm") {
    throw new Error(
      "Missing node_modules/.package-lock.json after npm install; cannot verify package provenance"
    );
  }
  if (packageManager === "yarn") {
    const yarnLockPath = assertPathInside(folder, path.join(folder, "yarn.lock"));
    if (!existsSync(yarnLockPath)) {
      throw new Error(
        "Missing yarn.lock after yarn install; cannot verify package provenance"
      );
    }
  }
  if (packageManager === "pnpm") {
    const pnpmLockPath = assertPathInside(
      folder,
      path.join(folder, "pnpm-lock.yaml")
    );
    if (!existsSync(pnpmLockPath)) {
      throw new Error(
        "Missing pnpm-lock.yaml after pnpm install; cannot verify package provenance"
      );
    }
  }
  verifyInstalledO1jsDependencyTree(folder);
}

export function validateTscArgs(
  tscArgs: string[],
  folder: string
): { projectFile?: string } {
  let projectFile: string | undefined;
  for (let i = 0; i < tscArgs.length; i++) {
    const arg = tscArgs[i];
    if (arg.startsWith("@")) {
      throw new Error(
        `tsc response files (@file) are not allowed in buildCommand: ${arg}`
      );
    }
    if (
      arg.includes("\0") ||
      arg.includes("..") ||
      arg.startsWith("/") ||
      arg.startsWith("~")
    ) {
      throw new Error(`Unsafe argument in tsc buildCommand: ${arg}`);
    }
    const lower = arg.toLowerCase();
    const eqIdx = lower.indexOf("=");
    const flagName = eqIdx >= 0 ? lower.slice(0, eqIdx) : lower;

    if (DISALLOWED_TSC_FLAGS.has(flagName)) {
      throw new Error(`Disallowed tsc flag in buildCommand: ${arg}`);
    }

    if (TSC_PATH_FLAGS.has(flagName)) {
      let val: string | undefined;
      if (eqIdx >= 0) {
        val = arg.slice(eqIdx + 1);
      } else {
        i++;
        val = tscArgs[i];
      }
      if (
        !val ||
        val.includes("\0") ||
        val.includes("..") ||
        val.startsWith("/") ||
        val.startsWith("~")
      ) {
        throw new Error(`Invalid path value for ${flagName} in buildCommand`);
      }
      const resolvedVal = assertPathInside(
        folder,
        path.resolve(folder, val),
        true
      );
      if (
        flagName === "--outdir" ||
        flagName === "--declarationdir" ||
        flagName === "--tsbuildinfofile" ||
        flagName === "--outfile"
      ) {
        assertNotInsideNodeModules(
          folder,
          resolvedVal,
          `tsc buildCommand ${flagName}`
        );
      }
      if (flagName === "-p" || flagName === "--project") {
        projectFile = val;
      }
    }
  }
  return { projectFile };
}

function extractTscArgs(rawBuildCommand: string): string[] {
  if (SHELL_META_PATTERN.test(rawBuildCommand)) {
    throw new Error("Invalid buildCommand: shell metacharacters are not allowed");
  }
  const parts = rawBuildCommand.split(/\s+/).filter(Boolean);
  if (parts.length === 0 || parts.length > 16) {
    throw new Error("Invalid buildCommand format");
  }

  let idx = 0;
  if (parts[idx] === "corepack") {
    idx++;
    if (idx >= parts.length || !ALLOWED_PACKAGE_MANAGERS.has(parts[idx])) {
      throw new Error("Unsupported corepack subcommand in buildCommand");
    }
  }

  const head = parts[idx];
  if (head === "tsc") {
    return parts.slice(idx + 1);
  }
  if (head === "npm") {
    idx++;
    if (parts[idx] !== "exec") {
      throw new Error("Only 'npm exec [--no] [--] tsc' is allowed in buildCommand");
    }
    idx++;
    if (parts[idx] === "--no" || parts[idx] === "--no-install") idx++;
    if (parts[idx] === "--") idx++;
    if (parts[idx] !== "tsc") {
      throw new Error("Only tsc execution is allowed in buildCommand");
    }
    return parts.slice(idx + 1);
  }
  if (head === "yarn" || head === "pnpm") {
    idx++;
    if (parts[idx] === "exec") idx++;
    if (parts[idx] === "--") idx++;
    if (parts[idx] !== "tsc") {
      throw new Error("Only tsc execution is allowed in buildCommand");
    }
    return parts.slice(idx + 1);
  }

  throw new Error(`Unsupported build executable: ${head}`);
}

export function parseBuildCommand(
  rawBuildCommand: string | undefined,
  folder: string
): { file: string; args: string[]; projectFile?: string } {
  const trimmed = rawBuildCommand?.trim();
  const tscArgs = trimmed ? extractTscArgs(trimmed) : [];
  const { projectFile } = validateTscArgs(tscArgs, folder);

  // C1: Never invoke package-manager script fallbacks (yarn tsc / pnpm tsc / npm exec) or
  // node_modules/.bin/tsc (which any package's "bin" field can hijack). Invoke Node directly
  // on the verified node_modules/typescript/bin/tsc compiler script.
  const nodeModulesDir = assertPathInside(
    folder,
    path.join(folder, "node_modules")
  );
  const tsPkgDir = assertPathInside(
    nodeModulesDir,
    path.join(nodeModulesDir, "typescript")
  );
  const tsPkgJsonPath = assertPathInside(
    tsPkgDir,
    path.join(tsPkgDir, "package.json")
  );
  const tsBinPath = assertPathInside(
    tsPkgDir,
    path.join(tsPkgDir, "bin", "tsc")
  );

  if (!existsSync(tsPkgJsonPath) || !existsSync(tsBinPath)) {
    throw new Error(
      "Authentic TypeScript compiler (node_modules/typescript/bin/tsc) not found after install; add typescript to dependencies or devDependencies"
    );
  }

  const realNodeModules = realpathSync(nodeModulesDir);
  const realTsPkgDir = assertPathInside(
    realNodeModules,
    realpathSync(tsPkgDir)
  );
  const realTsBinPath = assertPathInside(realTsPkgDir, realpathSync(tsBinPath));

  let tsPkg: any;
  try {
    tsPkg = JSON.parse(readFileSync(tsPkgJsonPath, "utf8"));
  } catch {
    throw new Error("Invalid node_modules/typescript/package.json");
  }
  if (tsPkg?.name !== "typescript" || typeof tsPkg?.version !== "string") {
    throw new Error(
      `Invalid TypeScript package metadata: ${String(tsPkg?.name)}`
    );
  }

  // CRITICAL-1: TypeScript 7.x (tsgo) invokes @typescript/typescript-${platform}-${arch}/lib/tsc
  // via getExePath.js. Block any nested node_modules/@typescript inside typescript/ and verify
  // the authentic platform native package matches tsPkg.version and resolves inside realNodeModules.
  if (
    existsSync(path.join(realTsPkgDir, "node_modules", "@typescript")) ||
    existsSync(path.join(tsPkgDir, "node_modules", "@typescript"))
  ) {
    throw new Error(
      "Nested node_modules/@typescript inside node_modules/typescript is not allowed"
    );
  }

  const platformPkgShort = `typescript-${process.platform}-${process.arch}`;
  const platformPkgName = `@typescript/${platformPkgShort}`;
  const declaredNativePlatform =
    typeof tsPkg?.optionalDependencies?.[platformPkgName] === "string";
  // R9 LOW-2: Mirror TypeScript 7.x lib/getExePath.js full ancestor walk from realTsPkgDir
  // up to realFolder (including <folder>/node_modules/.pnpm/node_modules/@typescript/...).
  const realFolder = realpathSync(folder);
  const candidateSet = new Set<string>([
    path.join(path.dirname(realTsPkgDir), "@typescript", platformPkgShort),
    path.join(realNodeModules, "@typescript", platformPkgShort),
  ]);
  for (let cur = path.dirname(realTsPkgDir); ; ) {
    if (path.basename(cur) === "node_modules") {
      candidateSet.add(path.join(cur, "@typescript", platformPkgShort));
    } else {
      candidateSet.add(
        path.join(cur, "node_modules", "@typescript", platformPkgShort)
      );
    }
    if (cur === realFolder) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const candidateDirs = Array.from(candidateSet).filter((candidate) =>
    existsSync(candidate)
  );

  if (declaredNativePlatform && candidateDirs.length === 0) {
    throw new Error(
      `Missing TypeScript native platform package ${platformPkgName} for typescript@${tsPkg.version}`
    );
  }

  for (const candidateDir of candidateDirs) {
    const realPlatDir = assertPathInside(
      realNodeModules,
      realpathSync(candidateDir)
    );
    const platPkgPath = assertPathInside(
      realPlatDir,
      path.join(realPlatDir, "package.json")
    );
    const platBinPath = assertPathInside(
      realPlatDir,
      path.join(realPlatDir, "lib", "tsc")
    );
    if (!existsSync(platPkgPath) || !existsSync(platBinPath)) {
      throw new Error(
        `Invalid TypeScript native platform package layout: ${platformPkgName}`
      );
    }
    assertPathInside(realPlatDir, realpathSync(platBinPath));
    let platPkg: any;
    try {
      platPkg = JSON.parse(readFileSync(platPkgPath, "utf8"));
    } catch {
      throw new Error(`Invalid package.json in ${platformPkgName}`);
    }
    if (
      platPkg?.name !== platformPkgName ||
      platPkg?.version !== tsPkg.version
    ) {
      throw new Error(
        `TypeScript native platform package mismatch: expected ${platformPkgName}@${tsPkg.version}, got ${String(platPkg?.name)}@${String(platPkg?.version)}`
      );
    }
  }

  return {
    file: process.execPath,
    args: [realTsBinPath, ...tscArgs],
    projectFile,
  };
}

async function isYarnBerryV2Plus(folder: string): Promise<boolean> {
  try {
    const pkgPath = assertPathInside(folder, path.join(folder, "package.json"));
    const pkg = JSON.parse(await fs.readFile(pkgPath, "utf8"));
    if (typeof pkg?.packageManager !== "string") return false;
    const match = /^yarn@(\d+)\./.exec(pkg.packageManager);
    return match !== null && Number(match[1]) >= 2;
  } catch {
    return false;
  }
}

export async function install(params: {
  folder: string;
  packageManager: string;
  buildCommand?: string;
}) {
  const { folder, packageManager } = params;
  if (!ALLOWED_PACKAGE_MANAGERS.has(packageManager)) {
    throw new Error(`Unsupported package manager: ${packageManager}`);
  }

  // Strip untrusted pre-bundled node_modules and package-manager hook/rc files
  for (const name of STRIP_BEFORE_INSTALL) {
    const target = assertPathInside(folder, path.join(folder, name));
    await fs.rm(target, { recursive: true, force: true });
  }

  await validatePackageManifestAndLock(folder);

  const tempBuildRoot = path.join(
    process.env.TMPDIR || "/tmp",
    `.zkcw-install-${Date.now()}-${crypto.randomUUID()}`
  );
  await fs.mkdir(path.join(tempBuildRoot, "home"), { recursive: true });
  await fs.mkdir(path.join(tempBuildRoot, "corepack"), { recursive: true });
  const childEnv = buildSanitizedChildEnv(tempBuildRoot);

  try {
    process.chdir(folder);

    if (packageManager === "npm") {
      console.log("Using built-in npm...");
      await listFiles(folder, true);
      const hasLockFile = existsSync(
        assertPathInside(folder, path.join(folder, "package-lock.json"))
      );
      const npmArgs = hasLockFile
        ? ["ci", "--ignore-scripts", "--no-audit", "--no-fund"]
        : ["install", "--ignore-scripts", "--no-audit", "--no-fund"];
      console.log(`Installing dependencies with npm ${npmArgs[0]} (--ignore-scripts)...`);
      execFileSync("npm", npmArgs, {
        stdio: "inherit",
        cwd: folder,
        env: childEnv,
        timeout: INSTALL_TIMEOUT_MS,
      });
    } else if (packageManager === "pnpm") {
      console.log(
        "Installing dependencies with pnpm via corepack (--ignore-scripts)..."
      );
      await listFiles(folder, true);
      execFileSync(COREPACK_BIN, ["pnpm", "install", "--ignore-scripts"], {
        stdio: "inherit",
        cwd: folder,
        env: childEnv,
        timeout: INSTALL_TIMEOUT_MS,
      });
    } else {
      const yarnBerry = await isYarnBerryV2Plus(folder);
      const yarnArgs = yarnBerry
        ? ["yarn", "install"]
        : ["yarn", "install", "--ignore-scripts"];
      console.log(
        `Installing dependencies with yarn via corepack (scripts disabled)...`
      );
      await listFiles(folder, true);
      execFileSync(COREPACK_BIN, yarnArgs, {
        stdio: "inherit",
        cwd: folder,
        env: childEnv,
        timeout: INSTALL_TIMEOUT_MS,
      });
    }

    await listFiles(folder, true);

    // CRITICAL-2: Verify provenance of all installed packages (including transitive typescript/o1js) BEFORE running tsc
    await verifyInstalledPackageProvenance(folder, packageManager);

    console.log("Compiling...");
    console.time("compiled");
    const parsedBuild = parseBuildCommand(params.buildCommand, folder);
    await validateTsConfig(folder, parsedBuild.projectFile ?? "tsconfig.json");
    console.log("Build command:", parsedBuild.file, parsedBuild.args.join(" "));
    execFileSync(parsedBuild.file, parsedBuild.args, {
      stdio: "inherit",
      cwd: folder,
      env: childEnv,
      timeout: BUILD_TIMEOUT_MS,
    });
    console.timeEnd("compiled");
    await listFiles(folder, true);
  } finally {
    try {
      process.chdir(TASK_ROOT);
    } catch {
      // ignore if TASK_ROOT is unavailable
    }
    try {
      await fs.rm(tempBuildRoot, { recursive: true, force: true });
    } catch {
      // ignore cache cleanup errors
    }
  }
}
