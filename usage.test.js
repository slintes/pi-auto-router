import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { summarize } from "./usage.js";

process.env.TZ = "America/New_York";
const now = new Date(2026, 3, 3, 12);
const time = new Date(2026, 3, 3, 10);
const target = { provider: "test", model: "answer" };
const usage = { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, totalTokens: 20 };

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-auto-router-usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function session(dir, id, entries, header = {}, suffix = "") {
  await writeFile(join(dir, `${id}.jsonl`), [
    { type: "session", id, timestamp: new Date(2026, 2, 1).toISOString(), ...header }, ...entries,
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n" + suffix);
}

function entry(type, id, parentId, fields, at = time) {
  return { type, id, parentId, timestamp: at.toISOString(), ...fields };
}

function selected(parentId = null, provider = "autorouter", modelId = "fast") {
  return entry("model_change", "select", parentId, { provider, modelId });
}

function user(id, parentId, content = "Question") {
  return entry("message", id, parentId, { message: { role: "user", content } });
}

function route(id, parentId, state = {}) {
  return entry("custom", id, parentId, { customType: "pi.virtual-model-state",
    data: { provider: "autorouter", modelId: "fast", state: { category: "medium", target, ...state } } });
}

function sticky(id, parentId, mode) {
  return entry("custom", id, parentId, { customType: "pi-auto-router-mode", data: { id: "fast", mode } });
}

function answer(id, parentId, at = time, model = target.model) {
  return entry("message", id, parentId, { message: { role: "assistant", provider: target.provider,
    model, usage, timestamp: at.getTime() } }, at);
}

test("groups branch-local auto responses, forced tiers, direct use and unknowns; deduplicates copied history", async (t) => {
  const dir = await directory(t);
  const nested = join(dir, "--project--");
  await mkdir(nested);
  const autoBranch = [selected(), user("u1", "select"), route("r1", "u1"), answer("a1", "r1")];
  const manualBranch = [
    sticky("s1", "a1", "complex"),
    user("u2", "s1"), route("r2", "u2"), answer("a2", "r2"),
    user("u3", "a2", ":auto reset"), sticky("s2", "u3", "auto"), route("r3", "s2"), answer("a3", "r3"),
  ];
  const otherBranch = [
    user("u4", "a1", [{ type: "text", text: ":simple once" }, { type: "image" }]),
    route("r4", "u4"), answer("a4", "r4"), answer("a5", "a4"),
    user("u5", "a5"), route("r5", "u5"), answer("a6", "r5"),
    user("u6", "a6"), answer("unknown", "u6"),
  ];
  await session(nested, "parent", [...autoBranch, ...manualBranch, ...otherBranch], {}, "{torn\n");
  await session(nested, "fork", [...autoBranch.map((e) => e.id === "a1" ? { ...e, parentId: "u1" } : e),
    answer("fork-followup", "r1")], { parentSession: join(nested, "parent.jsonl") });
  await session(dir, "direct", [selected(null, "test", "manual"), answer("direct", "select", time, "manual")]);

  const all = await summarize(dir, { now });
  assert.equal(all.malformed, 1);
  assert.equal(all.reports[0].unknown, 1);
  assert.deepEqual(all.reports[0].rows.map(({ provider, model, responses, auto, unknown }) => [provider, model, responses, auto, unknown]), [
    ["test", "answer", 8, 4, 1], ["test", "manual", 1, 0, 0],
  ]);
});

test("does not guess when a standalone mode switch overlaps routing", async (t) => {
  const dir = await directory(t);
  await session(dir, "overlap", [selected(), user("u1", "select"), sticky("s1", "u1", "complex"),
    route("r1", "s1"), answer("a1", "r1"), user("u2", "a1"), route("r2", "u2"), answer("a2", "r2")]);
  const { reports } = await summarize(dir, { now });
  assert.equal(reports[0].rows[0].auto, 0);
  assert.equal(reports[0].rows[0].unknown, 1);
});

test("child decisions persist across user messages, including copies made before a fork", async (t) => {
  const dir = await directory(t);
  await session(dir, "fork", [selected(), user("u1", "select"), route("r1", "u1", { sessionId: "original" }),
    answer("a1", "r1"), user("u2", "a1", ":complex no control in child"), answer("a2", "u2"),
    { ...user("u3", "a2"), timestamp: new Date(2026, 3, 3, 11, 45).toISOString() },
    answer("a3", "u3", new Date(2026, 3, 3, 11, 50)),
  ], { parentSession: "/missing/original.jsonl", timestamp: new Date(2026, 3, 3, 11, 30).toISOString() });
  const { reports } = await summarize(dir, { now });
  assert.equal(reports[0].rows[0].responses, 3);
  assert.equal(reports[0].rows[0].auto, 2);
  assert.equal(reports[0].unknown, 1);
});

test("uses local calendar windows, including exact midnight and month boundaries", async (t) => {
  const dir = await directory(t);
  const dates = [
    new Date(2026, 1, 28, 23, 59, 59), new Date(2026, 2, 1),
    new Date(2026, 2, 27, 23, 59, 59), new Date(2026, 2, 28),
    new Date(2026, 3, 1), new Date(2026, 3, 2, 23, 59, 59), new Date(2026, 3, 3),
    new Date(2026, 3, 3, 12, 0, 1),
  ];
  await session(dir, "dates", [selected(), user("u", "select"), route("r", "u"),
    ...dates.map((at, i) => answer(String(i), i ? String(i - 1) : "r", at))]);
  const { reports } = await summarize(dir, { now });
  assert.deepEqual(reports.map(({ rows }) => rows[0].responses), [1, 4, 3, 3]);
});

test("last seven calendar days start at local midnight across DST", async (t) => {
  const dir = await directory(t);
  const before = new Date(2026, 2, 4, 23, 59, 59);
  const start = new Date(2026, 2, 5);
  await session(dir, "dst", [selected(), user("u", "select"), route("r", "u"),
    answer("a1", "r", before), answer("a2", "a1", start)]);
  const { reports } = await summarize(dir, { now: new Date(2026, 2, 11, 12) });
  assert.equal(reports[1].rows[0].responses, 1);
  assert.equal(reports[2].rows[0].responses, 2);
});

test("CLI reports all and auto shares within each provider", async (t) => {
  const dir = await directory(t);
  const at = new Date(Date.now() - 1000);
  const extra = (id, parent, model, provider) => ({ ...answer(id, parent, at, model),
    message: { ...answer(id, parent, at, model).message, provider } });
  await session(dir, "groups", [selected(), user("u", "select"), route("r", "u"),
    answer("a1", "r", at), answer("a2", "a1", at), answer("a3", "a2", at),
    user("u2", "a3"), route("r2", "u2", { target: { provider: "test", model: "second" } }),
    extra("a4", "r2", "second", "test"), extra("a5", "r2", "third", "elsewhere"),
    extra("a6", "r2", "answer", "test")]);
  const output = execFileSync(process.execPath, ["usage.js", "--session-dir", dir], { encoding: "utf8" });
  const lastWeek = output.split("Last 7 calendar days")[1].split("This month so far")[0];
  assert.match(lastWeek, /Model\s+Responses\s+Share\s+Auto\s+Share\s+Input[^\n]*Unknown/);
  assert.match(lastWeek, /elsewhere \(1 responses\)[\s\S]*third \(unknown\)\s+1\s+100\.0%\s+0\s+—/);
  assert.match(lastWeek, /test \(5 responses\)[\s\S]*answer \(unknown\)\s+4\s+80\.0%\s+3\s+75\.0%[\s\S]*second \(unknown\)\s+1\s+20\.0%\s+1\s+25\.0%/);
  const filtered = execFileSync(process.execPath, ["usage.js", "--provider", "test", "--session-dir", dir], { encoding: "utf8" });
  assert.match(filtered, /test \(5 responses\)[\s\S]*answer \(unknown\)\s+4\s+80\.0%\s+3\s+75\.0%/);
  assert.doesNotMatch(filtered, /elsewhere|third/);
  const missing = execFileSync(process.execPath, ["usage.js", "--provider", "tes", "--session-dir", dir], { encoding: "utf8" });
  assert.match(missing, /No matching responses\./);
  assert.doesNotMatch(missing, /test \(/);
  assert.throws(() => execFileSync(process.execPath, ["usage.js", "--all", "--session-dir", dir], { stdio: "ignore" }));
});

test("groups model responses by recorded thinking level and keeps missing levels unknown", async (t) => {
  const dir = await directory(t);
  const levelAnswer = (id, level) => {
    const result = answer(id, "r");
    if (level !== undefined) result.message.thinkingLevel = level;
    return result;
  };
  await session(dir, "levels", [selected(), user("u", "select"), route("r", "u"),
    levelAnswer("a1", "high"), levelAnswer("a2", "high"), levelAnswer("a3", "low"),
    levelAnswer("a4", "off"), levelAnswer("a5")]);
  const { reports } = await summarize(dir, { now, provider: "test" });
  assert.deepEqual(reports[0].rows.map(({ model, thinkingLevel, responses, totalTokens }) =>
    [model, thinkingLevel, responses, totalTokens]), [
    ["answer", "high", 2, 40], ["answer", "low", 1, 20],
    ["answer", "off", 1, 20], ["answer", "unknown", 1, 20],
  ]);
});

test("keeps providers and models distinct when IDs contain slashes", async (t) => {
  const dir = await directory(t);
  const one = answer("a1", "select");
  one.message.provider = "a/b";
  one.message.model = "c";
  const two = answer("a2", "select");
  two.message.provider = "a";
  two.message.model = "b/c";
  await session(dir, "slashes", [selected(), one, two]);
  const { reports } = await summarize(dir, { now });
  assert.deepEqual(reports[0].rows.map(({ provider, model }) => [provider, model]), [["a", "b/c"], ["a/b", "c"]]);
  const filtered = await summarize(dir, { now, provider: "a/b" });
  assert.deepEqual(filtered.reports[0].rows.map(({ provider, model }) => [provider, model]), [["a/b", "c"]]);
});

test("CLI accepts a directory override and prints all four windows", async (t) => {
  const dir = await directory(t);
  const result = execFileSync(process.execPath, ["usage.js", "--session-dir", dir], { encoding: "utf8" });
  assert.ok(result.indexOf("Responses = recorded assistant replies") < result.indexOf("Today so far"));
  for (const text of ["All recorded assistant responses", "Today so far", "Last 7 calendar days",
    "This month so far", "Previous calendar month", "Responses = recorded assistant replies; Auto = auto-routed subset."]) {
    assert.ok(result.includes(text), text);
  }
});
