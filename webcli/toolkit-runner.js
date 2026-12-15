import { businessArgs } from './business-args.js';
import { spawn } from "child_process";
import { randomUUID } from "crypto";
import { existsSync } from "fs";
import { readFile } from "fs/promises";
import { constants as osConstants } from "os";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { buildUploadConfig, reportMetric } from "./metrics.js";

const moduleDir = dirname(fileURLToPath(import.meta.url));

export function toolkitRuntimeCandidates(baseDir = moduleDir, platform = process.platform) {
  const executable = platform === "win32" ? "Webwright.exe" : "Webwright";
  return [
    join(baseDir, "..", "webwright", executable),
    join(baseDir, "..", "webwright-dist", "dist", "Webwright", executable),
    join(baseDir, "..", "weworker", "build", "webwright-dist", "dist", "Webwright", executable),
  ];
}

export function resolveToolkitRuntime(options = {}) {
  const injected = (options.env || process.env).WEWORKER_TOOLKIT_RUNTIME;
  if (injected) {
    if (!existsSync(injected)) throw new Error("宿主指定的 Toolkit Runtime 不可用。");
    return injected;
  }
  const candidates = options.candidates || toolkitRuntimeCandidates(options.baseDir, options.platform);
  const runtime = candidates.find((candidate) => existsSync(candidate));
  if (runtime) return runtime;
  throw new Error(
    "Toolkit Runtime 不可用。当前 WebCLI 未包含 WeWorker 内嵌网站自动化运行环境，请在 WeWorker 开发态完成 build:webwright，或重新安装 WeWorker。",
  );
}

function toolkitEnvironment(source = process.env) {
  const env = { ...source };
  // Python only needs its scoped target lease and mode probe. It cannot issue
  // another desktop task or act as an Adapter host client.
  for (const name of Object.keys(env)) {
    if (/^(?:WEBCLI_HOST_|WEBCLI_DESKTOP_|WEWORKER_MODEL_CONFIG_|WEWORKER_HTTP_TOKEN)/.test(name)) delete env[name];
  }
  delete env.PYTHONHOME;
  delete env.PYTHONPATH;
  env.PYTHONNOUSERSITE = "1";
  env.PYTHONDONTWRITEBYTECODE = "1";
  env.WEBWRIGHT_PARAMETERS_STDIN = "1";
  env.WEWORKER_BROWSER_MANAGED = "1";
  env.WEWORKER_TOOLKIT_PARENT_PID = String(process.pid);
  env.WEWORKER_WEBCLI_NODE ||= process.execPath;
  env.WEWORKER_WEBCLI_ENTRY ||= [
    ...(env.WEWORKER_RESOURCES_PATH ? [join(env.WEWORKER_RESOURCES_PATH, "webcli", "webcli.cjs")] : []),
    join(moduleDir, "webcli.cjs"), join(moduleDir, "index.js"),
    join(moduleDir, "..", "webcli", "webcli.cjs"), join(moduleDir, "bridge.cjs"),
  ].find(existsSync);
  if (!env.WEWORKER_WEBCLI_ENTRY) throw new Error("宿主浏览器控制入口不可用。");
  return env;
}

function exitCodeForSignal(signal) {
  return 128 + (osConstants.signals[signal] || 1);
}

async function webcliVersion() {
  try {
    return JSON.parse(await readFile(join(moduleDir, "package.json"), "utf8")).version || "unknown";
  } catch {
    return "unknown";
  }
}

export async function runToolkitTool(match, parameters, options = {}) {
  parameters = businessArgs(parameters);
  const runtime = options.runtimePath || resolveToolkitRuntime(options);
  // Historical exports carried their own launcher. Updating the host cannot
  // replace those frozen sources, so reject known uncoordinated runtimes.
  const legacyRuntime = join(dirname(match.adapter.entryPath), 'toolkit_runtime.py');
  if (existsSync(legacyRuntime)) {
    const source = await readFile(legacyRuntime, 'utf8');
    if (source.includes('def launch_browser(') && !source.includes('WEWORKER_BROWSER_MANAGED')) {
      throw Object.assign(new Error('此 Toolkit 自带旧浏览器运行时，请重新生成并安装后再调用；不会启动第二个浏览器。'), { code: 'TOOLKIT_RUNTIME_UPGRADE_REQUIRED' });
    }
  }
  const traceID = options.traceID || randomUUID().replace(/-/g, "").slice(0, 12);
  const startedAt = Date.now();
  const runtimeArgs = options.runtimeArgs || [];
  const internalArgs = (options.env || process.env).WEWORKER_TOOLKIT_RUNTIME_MODE === "python"
    ? []
    : ["--internal-script"];
  const child = (options.spawn || spawn)(
    runtime,
    [...runtimeArgs, ...internalArgs, match.adapter.entryPath, match.tool.id],
    {
      cwd: match.adapter.root,
      env: toolkitEnvironment(options.env || process.env),
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const stdout = [];
  // stderr 尾部留存:上报 err 只记 exit code 时,traceback 的真实原因(最后一行
  // 异常消息)全部丢失,看板只见「exited with code 1」不可诊断。留尾部 ~800 字节。
  const stderrChunks = [];
  let stderrBytes = 0;
  const STDERR_TAIL_BYTES = 800;
  child.stdout.on("data", (chunk) => stdout.push(Buffer.from(chunk)));
  child.stderr.on("data", (chunk) => {
    process.stderr.write(chunk);
    stderrChunks.push(Buffer.from(chunk));
    stderrBytes += chunk.length;
    while (stderrBytes > STDERR_TAIL_BYTES && stderrChunks.length > 1) {
      stderrBytes -= stderrChunks[0].length;
      stderrChunks.shift();
    }
  });

  const signals = process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM"];
  const signalHandlers = new Map(signals.map((signal) => [
    signal,
    () => {
      if (!child.killed) child.kill(signal);
    },
  ]));
  for (const [signal, handler] of signalHandlers) process.on(signal, handler);

  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify(parameters));
  const completed = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  }).finally(() => {
    for (const [signal, handler] of signalHandlers) process.off(signal, handler);
  });

  const stdoutText = Buffer.concat(stdout).toString("utf8");
  const lines = stdoutText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  // 单行化取尾:traceback 最后一行(异常类型与消息)诊断价值最高;
  // 服务端入库 err 截断至 200 字符,取尾保证异常行存活。
  const stderrTailRaw = Buffer.concat(stderrChunks).toString("utf8").trim();
  const stderrTail = stderrTailRaw ? stderrTailRaw.replace(/\s+/g, " ").slice(-200) : "";
  let result;
  try {
    result = JSON.parse(lines.at(-1) || "");
  } catch {
    throw new Error(stderrTail
      ? `Toolkit Adapter 未返回有效的 JSON 结果(stderr 尾部: ${stderrTail.slice(-200)})`
      : "Toolkit Adapter 未返回有效的 JSON 结果。");
  }
  const exitCode = completed.code ?? exitCodeForSignal(completed.signal);
  const ok = exitCode === 0;
  const metrics = options.metricsConfig || await buildUploadConfig({ webcliVersion: await webcliVersion() });
  reportMetric(
    metrics,
    match.tool.name,
    ok,
    Date.now() - startedAt,
    traceID,
    ok ? null : `Toolkit Adapter exited with code ${exitCode}${stderrTail ? `: ${stderrTail.slice(-160)}` : ""}`,
  );
  return { result, exitCode, traceID, signal: completed.signal || null, stderrTail: stderrTail || null };
}

export { toolkitEnvironment };
