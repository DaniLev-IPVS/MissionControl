#!/usr/bin/env node
// Drive the open Mission Control board from the terminal (Claude Code uses this): the board
// tab picks the command up within ~2 seconds and shows it; the answer is printed as JSON.
//
//   npm run screen -- recommend [--fresh]              open the recommendations (same list for everyone)
//   npm run screen -- show --view plan                 switch view: focus plan calendar database timeline knowhow days tokens company worries
//   npm run screen -- show --highlight "Name" "Other"  point at items (name, part of a name, or Notion page id)
//   npm run screen -- show --open "Name"               open an item's details   (--close to close them, --profile for the profile sheet)
//   npm run screen -- show --dept Sales --type noise --level task --search bank --sort due --show-done --clear
//   npm run screen -- stage "First" "Second" "Third"  lay out a plan draft in the Plan view (not saved)
//   npm run screen -- '{"action":"show","view":"focus"}'   any command as JSON
//
// Needs MC_SCREEN_TOKEN (in .env.local or the environment). MC_URL defaults to the live site.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const env = { ...readEnv(join(root, ".env.local")), ...process.env };
const base = (env.MC_URL || "https://missioncontrol.ipventures.io").replace(/\/$/, "");
const token = env.MC_SCREEN_TOKEN;

const args = process.argv.slice(2);
if (!args.length || args[0] === "--help") {
  console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 14).join("\n").replace(/^\/\/ ?/gm, ""));
  process.exit(0);
}
if (!token) fail("MC_SCREEN_TOKEN isn't set. Put it in .env.local (same value as on Vercel).");

const cmd = parse(args);
const res = await fetch(`${base}/api/screen`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
  body: JSON.stringify({ cmd, wait: 20, source: "claude-code" }),
}).catch((e) => fail(`Couldn't reach ${base}: ${e.message}`));
const text = await res.text();
if (!res.ok) fail(`${res.status} ${text}`);
console.log(JSON.stringify(JSON.parse(text), null, 2));

function parse(a) {
  if (a[0].trim().startsWith("{")) return JSON.parse(a[0]);
  const [action, ...rest] = a;
  if (action === "recommend") return { action, fresh: rest.includes("--fresh") };
  if (action === "stage" || action === "stage_plan") return { action: "stage_plan", tasks: rest };
  if (action !== "show") fail(`Unknown command "${action}". Use recommend, show or stage.`);
  const cmd = { action: "show" };
  const filters = {};
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    const many = () => {
      const out = [];
      while (rest[i + 1] && !rest[i + 1].startsWith("--")) out.push(rest[++i]);
      return out;
    };
    const one = () => rest[++i] ?? "";
    if (flag === "--view") cmd.view = one();
    else if (flag === "--highlight") cmd.highlight = many();
    else if (flag === "--open") cmd.open = one();
    else if (flag === "--close") cmd.close_details = true;
    else if (flag === "--profile") cmd.profile = true;
    else if (flag === "--clear") cmd.clear_filters = true;
    else if (flag === "--dept") filters.departments = many();
    else if (flag === "--type") filters.type = one();
    else if (flag === "--level") filters.level = one();
    else if (flag === "--search") filters.search = one();
    else if (flag === "--sort") filters.sort = one();
    else if (flag === "--show-done") filters.show_done = true;
    else if (flag === "--hide-done") filters.show_done = false;
    else fail(`Unknown flag ${flag}`);
  }
  if (Object.keys(filters).length) cmd.filters = filters;
  return cmd;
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
