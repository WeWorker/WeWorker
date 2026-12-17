import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { extractFlagArgs } from "../index.js";

const docText = readFileSync(new URL("../../docs/ADAPTER_EXAMPLES.md", import.meta.url), "utf8");
const EXPECTED_ADAPTERS = ["github.com", "news.ycombinator.com", "wikipedia.org", "arxiv.org", "36kr.com"];
const WRITE_EXAMPLE = "github.com.star-current-repository";
const NEUTRAL_HOSTS = ["example.com", "example.org", "localhost", "127.0.0.1"];

function loadManifest(adapterId) {
  return JSON.parse(readFileSync(new URL(`../../adapters/${adapterId}/manifest.json`, import.meta.url), "utf8"));
}

function tokenize(line) {
  const words = [];
  let current = "";
  let inQuote = false;
  let started = false;
  for (const ch of line) {
    if (ch === '"') {
      inQuote = !inQuote;
      started = true;
    } else if (/\s/.test(ch) && !inQuote) {
      if (started) words.push(current);
      current = "";
      started = false;
    } else {
      current += ch;
      started = true;
    }
  }
  if (inQuote) throw new Error(`unbalanced quote: ${line}`);
  if (started) words.push(current);
  return words;
}

function numericBounds(prop) {
  let lo = prop.minimum;
  let hi = prop.maximum;
  const text = prop.description || "";
  const range = text.match(/(?<!\d)(\d+)\s*[-–]\s*(\d+)(?!\d)/);
  if (range) {
    lo = lo ?? Number(range[1]);
    hi = hi ?? Number(range[2]);
  }
  const max = text.match(/\bmax\s+(\d+)/i);
  if (max) hi = hi ?? Number(max[1]);
  return { lo, hi };
}

function splitSections(text) {
  const parts = text.split(/^## /m);
  return parts.slice(1).map((part) => {
    const nl = part.indexOf("\n");
    return { title: part.slice(0, nl).trim(), body: part.slice(nl + 1) };
  });
}

function checkCommand(sectionId, manifest, line, before, errors) {
  const where = `[${sectionId}] ${line}`;
  let words;
  try {
    words = tokenize(line);
  } catch (e) {
    errors.push(`${where}: ${e.message}`);
    return null;
  }
  if (words[0] !== "webcli" || words[1] !== "call" || !words[2]) {
    errors.push(`${where}: must start with "webcli call <adapter-id>.<tool-id>"`);
    return null;
  }
  const target = words[2];
  if (!target.startsWith(`${sectionId}.`)) {
    errors.push(`${where}: command does not belong to section ${sectionId}`);
    return null;
  }
  const toolId = target.slice(sectionId.length + 1);
  const tool = manifest.commands.find((c) => c.id === toolId);
  if (!tool) {
    errors.push(`${where}: unknown tool ${toolId}`);
    return null;
  }
  const { args, rest } = extractFlagArgs(words, 3);
  if (rest.length) errors.push(`${where}: only --key=value flags are accepted, got ${JSON.stringify(rest)}`);
  const schema = tool.schema || {};
  const props = schema.properties || {};
  for (const [key, value] of Object.entries(args)) {
    const prop = props[key];
    if (!prop) {
      errors.push(`${where}: unknown flag --${key}`);
      continue;
    }
    if (prop.enum && !prop.enum.includes(value)) errors.push(`${where}: --${key}=${value} not in ${JSON.stringify(prop.enum)}`);
    if (prop.type === "integer" || prop.type === "number") {
      if (typeof value !== "string" || !/^\d+$/.test(value)) {
        errors.push(`${where}: --${key} must be a non-negative number`);
      } else {
        const { lo, hi } = numericBounds(prop);
        if (lo !== undefined && Number(value) < lo) errors.push(`${where}: --${key}=${value} below minimum ${lo}`);
        if (hi !== undefined && Number(value) > hi) errors.push(`${where}: --${key}=${value} above maximum ${hi}`);
      }
    }
    if (prop.type === "boolean" && typeof value !== "boolean") errors.push(`${where}: --${key} must be true/false`);
  }
  for (const key of schema.required || []) {
    if (!(key in args)) errors.push(`${where}: missing required --${key}`);
  }
  if (tool.safety !== "read" || tool.requires_confirmation === true) {
    if (args.confirm !== true) errors.push(`${where}: write tool must be shown with --confirm=true`);
    for (const marker of ["执行前确认", "登录", "账号"]) {
      if (!before.includes(marker)) errors.push(`${where}: text right before the command must mention "${marker}"`);
    }
  }
  return { toolId, tool, target };
}

function checkExamplesDoc(text) {
  const errors = [];
  if (/webwright/i.test(text)) errors.push('document must not contain "webwright"');
  const sections = splitSections(text);
  const adapterSections = sections.filter((s) => /^[a-z0-9.]+$/.test(s.title) && s.title.includes("."));
  const ids = adapterSections.map((s) => s.title);
  if (JSON.stringify(ids) !== JSON.stringify(EXPECTED_ADAPTERS)) {
    errors.push(`adapter sections must be exactly ${EXPECTED_ADAPTERS.join(", ")}; got ${ids.join(", ")}`);
  }
  for (const s of sections) {
    if (!adapterSections.includes(s) && /```/.test(s.body)) errors.push(`code fence outside an adapter section: ${s.title}`);
  }
  const allTargets = new Set();
  for (const { title: id, body } of adapterSections) {
    let manifest;
    try {
      manifest = loadManifest(id);
    } catch {
      errors.push(`[${id}] no adapters/${id}/manifest.json`);
      continue;
    }
    if (manifest.requires_auth !== false) errors.push(`[${id}] requires_auth must be false`);

    const used = new Map();
    const fenceRe = /```([^\n]*)\n([\s\S]*?)```/g;
    let cursor = 0;
    let m;
    while ((m = fenceRe.exec(body))) {
      const before = body.slice(cursor, m.index);
      cursor = m.index + m[0].length;
      const lines = m[2].split("\n").map((l) => l.trim()).filter(Boolean);
      if (m[1].trim() !== "bash" || lines.length !== 1) {
        errors.push(`[${id}] each fence must be a bash block with exactly one command`);
        continue;
      }
      const res = checkCommand(id, manifest, lines[0], before, errors);
      if (res) {
        used.set(res.toolId, res.tool);
        allTargets.add(res.target);
      }
    }

    const rows = [...body.matchAll(/^\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|[^|]*\|\s*([^|\s]+)\s*\|\s*$/gm)];
    if (rows.length !== (body.match(/^\| `/gm) || []).length) errors.push(`[${id}] malformed table row`);
    const rowTools = rows.map((r) => r[2]);
    if (rows.some((r) => r[1] !== id)) errors.push(`[${id}] table Adapter ID column must be ${id}`);
    if (JSON.stringify([...rowTools].sort()) !== JSON.stringify([...used.keys()].sort())) {
      errors.push(`[${id}] table tools ${rowTools.join(",")} do not match example tools ${[...used.keys()].join(",")}`);
    }
    for (const r of rows) {
      const tool = manifest.commands.find((c) => c.id === r[2]);
      if (tool && tool.safety !== r[3]) errors.push(`[${id}] table safety for ${r[2]} is ${r[3]}, manifest says ${tool.safety}`);
    }

    const hosts = [...body.matchAll(/https?:\/\/([^\s/)`"']+)/g)].map((h) => h[1].replace(/:\d+$/, ""));
    for (const host of hosts) {
      const ok = NEUTRAL_HOSTS.includes(host) || host === id || host === `www.${id}`;
      if (!ok) errors.push(`[${id}] URL host not allowed: ${host}`);
    }
  }
  if (!allTargets.has(WRITE_EXAMPLE)) errors.push(`missing write example ${WRITE_EXAMPLE}`);
  const outside = [...text.matchAll(/https?:\/\/([^\s/)`"']+)/g)].map((h) => h[1]).filter((h) => !NEUTRAL_HOSTS.includes(h) && !EXPECTED_ADAPTERS.some((a) => h === a || h === `www.${a}`));
  for (const host of outside) errors.push(`URL host not allowed: ${host}`);
  return errors;
}

const without = (needle, replacement = "") => {
  expect(docText).toContain(needle);
  return docText.replace(needle, replacement);
};

describe("docs/ADAPTER_EXAMPLES.md", () => {
  it("is consistent with the adapter manifests", () => {
    expect(checkExamplesDoc(docText)).toEqual([]);
  });

  it("keeps quoted values with spaces as one word", () => {
    expect(tokenize('webcli call a.b --query="x y z" --n=1')).toEqual(["webcli", "call", "a.b", "--query=x y z", "--n=1"]);
  });

  describe("detects drift (run on in-memory copies)", () => {
    const failing = (text, fragment) => expect(checkExamplesDoc(text).join("\n")).toContain(fragment);

    it("unknown flag", () => failing(without("--since=weekly", "--sinse=weekly"), "unknown flag --sinse"));
    it("missing required flag", () => failing(without('--query="attention is all you need" ', ""), "missing required --query"));
    it("enum violation", () => failing(without("--since=weekly", "--since=yearly"), "not in"));
    it("above maximum", () => failing(without("--limit=5\n```\n\n搜索仓库", "--limit=99\n```\n\n搜索仓库"), "above maximum"));
    it("below minimum", () => failing(without("--query=markdown --limit=5", "--query=markdown --limit=0"), "below minimum"));
    it("positional argument", () => failing(without("webcli call arxiv.org.paper --id=1706.03762", "webcli call arxiv.org.paper 1706.03762"), "only --key=value flags are accepted"));
    it("write example without --confirm=true", () => failing(without(" --confirm=true\n```", "\n```"), "--confirm=true"));
    it("write example without adjacent warning", () => failing(without("**执行前确认：**", "**注意：**"), "执行前确认"));
    it("write example removed", () => failing(without("webcli call github.com.star-current-repository --repository_url=WeWorker/WeWorker --confirm=true", "webcli call github.com.repos"), "missing write example"));
    it("fence with two commands", () => failing(without("webcli call 36kr.com.news --limit=10\n", "webcli call 36kr.com.news --limit=10\nwebcli call 36kr.com.news --limit=5\n"), "exactly one command"));
    it("misspelled prefix", () => failing(without("webcli call 36kr.com.news", "webcl call 36kr.com.news"), 'must start with "webcli call'));
    it("command under the wrong heading", () => failing(without("webcli call arxiv.org.paper --id=1706.03762", "webcli call wikipedia.org.random --lang=en"), "does not belong"));
    it("table safety mismatch", () => failing(without("| `star-current-repository` | Star 指定仓库 | write |", "| `star-current-repository` | Star 指定仓库 | read |"), "manifest says write"));
    it("table lists a tool with no example", () => failing(without("| `arxiv.org` | `paper` | 读取单篇论文元数据 | read |", "| `arxiv.org` | `paper` | 读取单篇论文元数据 | read |\n| `arxiv.org` | `author` | 作者论文 | read |"), "do not match example tools"));
    it("malformed table row", () => failing(without("| `arxiv.org` | `paper` | 读取单篇论文元数据 | read |", "| `paper` | 读取单篇论文元数据 | read |"), "malformed table row"));
    it("forbidden word", () => failing(`${docText}\nwebwright`, "webwright"));
    it("foreign URL host", () => failing(`${docText}\nhttps://intranet.invalid/x`, "URL host not allowed"));
  });
});
