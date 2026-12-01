#!/usr/bin/env node
// Read and edit the task database from the terminal (Claude Code uses this). Same checks as the site.
//
//   npm run board -- list [--q text] [--done]               open tasks as JSON (--done adds recently finished)
//   npm run board -- done "Name"                            finish it the board's way (sub-items, signal or noise)
//   npm run board -- blocked|unblock|main "Name"            the board's other moves
//   npm run board -- set "Name" --status "Working on it" --due 2026-12-03 --priority P1 --level task
//                    --parent "Mission" --sprint "Sprint 12" --dept Sales Influity --est 45
//                    --focus today|main|dashboard|detour|none --order 2 --noise true --rename "New name"
//   npm run board -- add "Name" --level task --parent "Mission" --dept Sales --due 2026-12-03 --focus today
//   npm run board -- delete "Name"
//   npm run board -- estimate                              AI guesses a length for every open task without one
//   npm run board -- '{"update":[{"task":"Name","patch":{"status":"Done"}}]}'   any request as JSON
//   npm run board -- blocks                                the block plan and blocks held
//   npm run board -- blocks '{"plan":{"perDay":4,"hours":2},"apply":{"days":7}}'   change / recommend / apply
//
// Items go by id, exact name or a unique part of a name. Needs MC_SCREEN_TOKEN (.env.local).
//
// The board's rules hold here too (the database enforces them; see lib/boardRules.ts): a task
// sits under a mission and a mission under a project; only tasks have a priority; at most 3 open
// P0 and 3 open P1 tasks; finishing a P0/P1 moves the next unblocked task up on its own.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const env = { ...readEnv(join(root, ".env.local")), ...process.env };
const base = (env.MC_URL || "https://missioncontrol.ipventures.io").replace(/\/$/, "");
const token = env.MC_SCREEN_TOKEN;

const args = process.argv.slice(2);
if (!args.length || args[0] === "--help") {
  console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 18).join("\n").replace(/^\/\/ ?/gm, ""));
  process.exit(0);
}
if (!token) fail("MC_SCREEN_TOKEN isn't set. Put it in .env.local (same value as on Vercel).");
const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

const [cmd, ...rest] = args;
if (cmd === "blocks") {
  print(rest[0] ? await call(`${base}/api/blocks`, { method: "POST", headers, body: rest[0] }) : await call(`${base}/api/blocks`, { headers }));
} else if (cmd === "list") {
  const q = flagValue(rest, "--q");
  const url = new URL(`${base}/api/tasks`);
  if (q) url.searchParams.set("q", q);
  if (rest.includes("--done")) url.searchParams.set("done", "1");
  print(await call(url, { headers }));
} else {
  let body;
  if (cmd.trim().startsWith("{")) body = JSON.parse(cmd);
  else if (["done", "blocked", "unblock", "main"].includes(cmd)) body = { do: rest.filter((x) => !x.startsWith("--")).map((task) => ({ op: cmd, task })) };
  else if (cmd === "delete") body = { delete: rest };
  else if (cmd === "estimate") body = { estimate: "missing" };
  else if (cmd === "set") body = { update: [{ task: rest[0], patch: fields(rest.slice(1), true) }] };
  else if (cmd === "add") body = { create: [{ name: rest[0], ...fields(rest.slice(1), false) }] };
  else fail(`Unknown command "${cmd}". Use list, done, blocked, unblock, main, set, add or delete.`);
  print(await call(`${base}/api/tasks`, { method: "POST", headers, body: JSON.stringify(body) }));
}

function fields(a, isPatch) {
  const out = {};
  for (let i = 0; i < a.length; i++) {
    const flag = a[i];
    const one = () => a[++i] ?? "";
    const many = () => {
      const list = [];
      while (a[i + 1] && !a[i + 1].startsWith("--")) list.push(a[++i]);
      return list;
    };
    const orNull = (v) => (v === "none" || v === "" ? null : v);
    if (flag === "--status") out.status = one();
    else if (flag === "--due") out.due = orNull(one());
    else if (flag === "--start") out.start = orNull(one());
    else if (flag === "--priority") out.priority = orNull(one());
    else if (flag === "--level") out.level = one();
    else if (flag === "--parent") out.parent = orNull(one());
    else if (flag === "--sprint") out.sprint = orNull(one());
    else if (flag === "--dept") out.departments = many();
    else if (flag === "--est") out.estMin = orNull(one()) === null ? null : Number(a[i]);
    else if (flag === "--focus") out.focus = orNull(one());
    else if (flag === "--order") out.focusOrder = Number(one());
    else if (flag === "--noise") out.noise = one() !== "false";
    else if (flag === "--rename" && isPatch) out.name = one();
    else if (flag === "--done-at" && isPatch) out.doneAt = orNull(one());
    else fail(`Unknown flag ${flag}`);
  }
  return out;
}

async function call(url, init) {
  const res = await fetch(url, init).catch((e) => fail(`Couldn't reach ${base}: ${e.message}`));
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    fail(`${res.status} ${text.slice(0, 300)}`);
  }
  if (!res.ok && !json.done?.length) fail(JSON.stringify(json, null, 2));
  return json;
}

function print(x) {
  console.log(JSON.stringify(x, null, 2));
}

function flagValue(a, flag) {
  const i = a.indexOf(flag);
  return i >= 0 ? a[i + 1] : null;
}

function readEnv(path) {
  try {
    return Object.fromEntries(
      readFileSync(path, "utf8")
        .split("\n")
        .map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/))
        .filter(Boolean)
        .map(([, k, v]) => [k, v.replace(/^["']|["']$/g, "")]),
    );
  } catch {
    return {};
  }
}

function fail(msg) {
  console.error(msg);
  process.exit(1);
}
