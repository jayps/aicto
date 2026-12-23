# AI CTO

A local macOS app (Electron, plain JavaScript, no build step) that runs Claude agents on Azure DevOps tickets.

- `src/engine/` does all the work and knows nothing about the window. `engine.js` holds the state and every action JP can take (`acts`). `work.js` takes one ticket through its phases. `guard.js` holds the safety rules.
- `src/ui/` only draws `snapshot()` and calls `act()`. Everything shown goes through `esc()`.
- `test/fake/sample.js` stands in for Claude, the board and GitHub. `npm test` runs the real engine and real git against it. `npm run sample` opens the window on it.

Keep these true:
- Agents never push, merge, deploy or see a sign-in. The app commits from its own vault, and merges only the exact commit in the demo JP approved.
- Anything an agent could have written (package scripts, dev servers, installs) runs through `Box`, never with plain `run()`. Containers start only from the setup that `Stack.plan()` checked. Call `vault.tidy()` before git or Claude looks at an agent's folder.
- JP's own repositories are only read, never changed.
- Nothing leaves the Mac before `gate()` has looked at the changed files.
- Agents run on the Claude plan. Never let an API key through (`cleanEnv`, the check in `claude.js`), and never go past the plan into paid usage.
- Teams, Outlook and Gmail are read only. New tools go on the `INBOX` list only if they can't change anything.
- Notes for the knowledge base go through `keepable()`. In doubt, drop them.
- This repository may be public. No real project names, tickets, people, addresses or keys, in code, tests or samples.
- Words JP reads are short, plain and never name files or code.

## Setting it up on a Mac

When JP asks to install or set this up, do all of it and only come back with the result, in a line or two:
1. Check for Node 22.13 or newer. If it's missing or older, ask before installing anything.
2. `npm install`, then `npm test`. On a Mac the tests also try the sandbox. If a test fails, find out why before you go on, and don't loosen a safety rule to get it green.
3. `npm run app -- --open` builds `AI CTO.app` in this folder and opens it.
4. The app asks for the rest itself: the project folder, the address of the board, and which columns to use. Never ask JP for a password, key or token in the chat.

Try it first on one small, harmless ticket.
