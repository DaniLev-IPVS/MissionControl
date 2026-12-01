<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:company -->
## Company context

Mission Control holds the company master: legal entities, each project's goal and rough roadmap, the priority order between projects, and the pivot log. It lives in Neon (tables `company_*`, code in `lib/company.ts`), is edited in the site's Company view, and feeds the AI planner so it can tell signal from noise across projects.

Read `company/PORTFOLIO.md` for the current goals, roadmaps and priority order before planning or recommending work. It is generated and git-ignored (this repo is public): if it's missing or stale, run `npm run company:sync`, which also refreshes every project folder's `company/` files and CLAUDE.md block. Never write company data (goals, numbers, names, ownership) into a tracked file here.
<!-- END:company -->

## Showing things on the live board

When Dani asks to "pull up", "show", "open" or "point at" something, put it on the open Mission Control tab, not only in the chat: `npm run screen -- …` (see `scripts/screen.mjs`). The tab picks it up within about 2 seconds and the command prints what it showed. It never changes a task.

- `npm run screen -- recommend`: opens the Plan view's recommendations and prints them. This is the same list GPT Live and the panel show (add `--fresh` only when he asks for new ones)
- `npm run screen -- show --view plan|focus|calendar|database|timeline|knowhow|days|tokens|company|worries`, or `show --profile` for the Profile & integrations sheet
- `npm run screen -- show --highlight "Name" …`: scroll to items and light them up. `--open "Name"` opens details. Filters: `--dept Sales --type noise --level task --search … --sort due --clear`
- `npm run screen -- stage "First" "Second" …`: lays out a plan draft in the Plan view, not saved

Items go by name, part of a name, or Notion page id.

Board rules (enforced by triggers in Neon, so every path obeys: the site, `npm run board`, GPT Live, MCP, scripts; spec and TypeScript twin in `lib/boardRules.ts`, SQL in `lib/boardRulesSql.ts`, tests with `npm test`): project > mission > task, a task under a mission (5 to 240 minutes), a mission under a project (1 to 6 days); only tasks have a priority; at most 3 open P0 and 3 open P1 tasks (blocked count); closing a P0/P1 moves the next unblocked task up; statuses move through the tree. A refused edit comes back with the reason. When changing the rules, bump `BOARD_RULES_VERSION`.

To change tasks (the personal board runs on Neon), use `npm run board -- …` (see `scripts/board.mjs`), never Notion: `list [--q text] [--done]`, `done|blocked|unblock|main "Name"` (the board's own moves), `set "Name" --status … --due … --parent … --dept … --focus …`, `add "Name" --level task --parent "Mission"`, `delete "Name"`. Same checks as the site. The block plan (N blocks of H hours, a kind per block; plan blocks shrink around Google meetings): `npm run board -- blocks` to read it, `blocks '{"plan":{…},"recommend":true,"save":true,"apply":{"days":7}}'` to change, AI-fill or put it on the calendar. It needs `MC_SCREEN_TOKEN` in `.env.local` (the same value as on Vercel). GPT Live uses the same runner (`lib/screenRunner.ts`), so both show things the same way.
