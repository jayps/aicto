# AI CTO

A desk for running Claude agents on an Azure DevOps board. It lives on your Mac. Agents pick up the tickets you tagged, build and test them in their own copy of the code, and come back with a short report and a demo. Nothing is merged until you approve it.

## Set it up

In the Claude desktop app, open a Code session in your projects folder and paste this:

> Clone https://github.com/jayps/aicto into a folder called aicto here, then set it up by following its CLAUDE.md.

It installs what's needed, runs the checks, builds **AI CTO** and opens it. After that, open **AI CTO** from the aicto folder like any other app.

You need a Mac, Node 22.13 or newer, Claude Code signed in with a Claude plan, and a GitHub sign-in that can push to your project.

## Good to know

- **Your data** is in `~/Library/Application Support/AI CTO`, on this Mac only.
- **It uses your Claude plan**, never paid API access, and stops when the plan's limit is reached.
- **What agents can't do:** push, merge, deploy, or see your sign-ins. The app does those steps itself, and only after its own checks.
- **What they can see:** the local settings files (`.env`) in their copy of the project, because the project needs them to run. Keep live keys out of those.
- **Look around with samples:** `npm run sample`
- **After changing the code:** `npm test`, then `npm run app`.
