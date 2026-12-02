#!/usr/bin/env node
import { createReadStream, realpathSync } from "node:fs";
import { opendir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CATEGORIES, MODE_ENTRY, parseTierPrefix } from "./router.js";

const usageFields = ["input", "output", "cacheRead", "cacheWrite", "totalTokens"];

function windows(now) {
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();
  return [
    ["Today so far", new Date(year, month, day), now],
    ["Last 7 calendar days", new Date(year, month, day - 6), now],
    ["This month so far", new Date(year, month, 1), now],
    ["Previous calendar month", new Date(year, month - 1, 1), new Date(year, month, 1)],
  ];
}

async function* sessionFiles(dir) {
  for await (const entry of await opendir(dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sessionFiles(path);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) yield path;
  }
}

function userMode(message) {
  const blocks = Array.isArray(message.content) ? message.content : [];
  const text = typeof message.content === "string" ? message.content : blocks
    .filter((block) => block?.type === "text").map((block) => block.text).join("\n");
  try {
    return parseTierPrefix(text)?.mode;
  } catch {
    return "unknown";
  }
}

function nextState(state, entry, header) {
  const { type, message, data } = entry;
  if (type === "model_change") {
    const sameModel = state.provider === entry.provider && state.modelId === entry.modelId;
    return { ...state, provider: entry.provider, modelId: entry.modelId, route: sameModel ? state.route : undefined };
  }
  if (type === "message" && message?.role === "user") {
    const child = state.route?.sessionId;
    const keepRoute = child && (child === header.id || entry.timestamp < header.timestamp);
    const prefix = userMode(message);
    return { ...state, route: keepRoute ? state.route : undefined, pendingUser: true,
      pendingSticky: state.pendingUser ? state.pendingSticky : state.sticky,
      prefix: state.prefix === "unknown" ? state.prefix : prefix ?? state.prefix };
  }
  if (type === "message" && message?.role === "assistant") {
    return { ...state, pendingUser: false, pendingSticky: undefined, prefix: undefined };
  }
  if (type !== "custom" || !data) return state;
  if (entry.customType === MODE_ENTRY) {
    return { ...state, sticky: new Map(state.sticky).set(data.id, data.mode) };
  }
  if (entry.customType === "pi.virtual-model-state" && data.provider === "autorouter" &&
      state.provider === data.provider && state.modelId === data.modelId && data.state?.target) {
    // shortcut: infer old routes from branch history; leave ambiguous calls unknown until dispatch records mode.
    const { target, sessionId } = data.state;
    const stickyBefore = state.pendingSticky?.get(data.modelId) ?? "auto";
    const stickyNow = state.sticky?.get(data.modelId) ?? "auto";
    const mode = sessionId ? "auto" : state.pendingUser
      ? state.prefix ?? (stickyBefore === stickyNow ? stickyNow : "unknown") : "unknown";
    return { ...state, route: { target, sessionId, mode } };
  }
  return state;
}

function responseMode(state, message) {
  if (state.provider && state.provider !== "autorouter") {
    return state.provider === message.provider && state.modelId === message.model ? "direct" : "unknown";
  }
  const route = state.route;
  if (route?.target.provider === message.provider && route.target.model === message.model) {
    return route.mode === "auto" || CATEGORIES.includes(route.mode) ? route.mode : "unknown";
  }
  return "unknown";
}

async function collect(path, since, until, records) {
  const branches = new Map();
  const empty = {};
  let header;
  let malformed = 0;
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      malformed++;
      continue;
    }
    if (entry?.type === "session") {
      header = entry;
      continue;
    }
    if (!header || !entry?.id) continue;
    const state = branches.get(entry.parentId) ?? empty;
    branches.set(entry.id, nextState(state, entry, header));
    const message = entry.message;
    if (entry.type !== "message" || message?.role !== "assistant" || !message.provider || !message.model) continue;
    const time = typeof message.timestamp === "number" ? message.timestamp : Date.parse(entry.timestamp);
    if (!Number.isFinite(time) || time < since || time >= until) continue;
    // Pi preserves entry ID and timestamp when copying history, but can change parentId.
    const key = JSON.stringify([entry.id, entry.timestamp, time, message.provider, message.model]);
    const mode = responseMode(state, message);
    const record = records.get(key);
    if (record) {
      if (mode !== "unknown") record.modes.add(mode);
    } else {
      records.set(key, { time, provider: message.provider, model: message.model,
        thinkingLevel: typeof message.thinkingLevel === "string" && message.thinkingLevel ? message.thinkingLevel : "unknown",
        usage: message.usage, modes: new Set(mode === "unknown" ? [] : [mode]) });
    }
  }
  return malformed;
}

export async function summarize(dir, { now = new Date(), provider } = {}) {
  const periods = windows(now);
  const records = new Map();
  let malformed = 0;
  for await (const path of sessionFiles(dir)) {
    malformed += await collect(path, periods.at(-1)[1], now, records);
  }
  const reports = periods.map(([name, start, end]) => {
    const models = new Map();
    let unknown = 0;
    for (const record of records.values()) {
      if (record.time < start || record.time >= end || (provider !== undefined && record.provider !== provider)) continue;
      const mode = record.modes.size === 1 ? record.modes.values().next().value : "unknown";
      if (mode === "unknown") unknown++;
      const key = JSON.stringify([record.provider, record.model, record.thinkingLevel]);
      let row = models.get(key);
      if (!row) {
        row = { provider: record.provider, model: record.model, thinkingLevel: record.thinkingLevel, responses: 0, auto: 0, unknown: 0,
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
        models.set(key, row);
      }
      row.responses++;
      if (mode === "auto") row.auto++;
      if (mode === "unknown") row.unknown++;
      for (const field of usageFields) {
        const value = record.usage?.[field];
        if (Number.isFinite(value)) row[field] += value;
      }
    }
    const rows = [...models.values()].sort((a, b) => b.responses - a.responses ||
      a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model) || a.thinkingLevel.localeCompare(b.thinkingLevel));
    return { name, rows, unknown };
  });
  return { reports, malformed };
}

export function defaultSessionRoot() {
  return join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "sessions");
}

export function formatReport({ reports, malformed }, provider) {
  const lines = [
    `All recorded assistant responses${provider ? ` (provider: ${provider})` : ""}`,
    "Responses = recorded assistant replies; Auto = auto-routed subset. Counts are replies, not API requests.",
  ];
  for (const { name, rows } of reports) {
    lines.push(`\n${name}`);
    if (rows.length === 0) lines.push("No matching responses.");
    else {
      const providers = new Map();
      for (const row of rows) {
        const provider = row.provider;
        if (!providers.has(provider)) providers.set(provider, []);
        providers.get(provider).push(row);
      }
      for (const [provider, group] of [...providers].sort(([a], [b]) => a.localeCompare(b))) {
        group.sort((a, b) => b.responses - a.responses || a.model.localeCompare(b.model) ||
          a.thinkingLevel.localeCompare(b.thinkingLevel));
        const total = group.reduce((sum, row) => sum + row.responses, 0);
        const autoTotal = group.reduce((sum, row) => sum + row.auto, 0);
        const columns = ["Model", "Responses", "Share", "Auto", "Share", "Input", "Output", "Cache read", "Cache write", "Total tokens", "Unknown"];
        const table = [columns, ...group.map((row) => [
          `${row.model} (${row.thinkingLevel})`, row.responses, `${(100 * row.responses / total).toFixed(1)}%`, row.auto,
          autoTotal ? `${(100 * row.auto / autoTotal).toFixed(1)}%` : "—",
          ...usageFields.map((field) => row[field]), row.unknown,
        ].map(String))];
        const widths = columns.map((_, i) => table.reduce((max, row) => Math.max(max, row[i].length), 0));
        lines.push(`\n${provider} (${total} responses)`);
        for (const row of table) {
          lines.push(row.map((cell, i) => i ? cell.padStart(widths[i]) : cell.padEnd(widths[i])).join("  "));
        }
      }
    }
  }
  if (malformed) lines.push(`\nSkipped ${malformed} malformed JSONL line(s).`);
  return lines.join("\n");
}

async function main() {
  const { values } = parseArgs({ options: {
    provider: { type: "string" }, "session-dir": { type: "string" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log("Usage: pi-auto-router-usage [--provider PROVIDER] [--session-dir DIR]\nShow recorded assistant responses and tokens by model and thinking level.");
    return;
  }
  const dir = values["session-dir"] ?? (process.env.PI_CODING_AGENT_SESSION_DIR || defaultSessionRoot());
  if (values.provider !== undefined && !values.provider.trim()) throw new Error("--provider must not be empty");
  const { reports, malformed } = await summarize(dir, { provider: values.provider });
  console.log(formatReport({ reports, malformed: 0 }, values.provider));
  if (malformed) console.error(`Skipped ${malformed} malformed JSONL line(s).`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`pi-auto-router-usage: ${error.message}`);
    process.exitCode = 1;
  });
}
