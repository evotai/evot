---
name: sandbox
description: Create, manage, or delete personal Bendbox cloud Linux sandboxes. Run remote commands, claim exclusive locks, transfer files, publish preview URLs, connect machines over the internal mesh, accelerate remote builds, and use built-in persistent AWS S3 storage.
metadata:
  evot:
    requires:
      bins: [bendbox]
---

## Evot host rules

Use the native host tools for machine creation and deletion. For all other Bendbox operations, run `evot tool bendbox <args...>` via Bash (replaces standalone `bendbox ...` commands below; installs and updates `bendbox@latest` automatically using the current evot login). Never install `bendbox` globally, run `bendbox login`/`logout`, pass `--url`, or switch accounts to work around an error.

- **Create**: When explicitly asked for a new retained machine, call `sandbox_propose` immediately (pass a suggested name only if implied; the host asks for name, spec and confirmation; do not ask twice; create multiple machines sequentially). Never run `bendbox create`.
- **Delete**: When explicitly asked to delete a machine, call `sandbox_delete` with its exact name. Never delete to make room, and never replay cancelled, interrupted or failed requests. Never run `bendbox rm`. If the host tools are unavailable, direct the user to `/sandbox` (`n` creates, `d` twice deletes).
- **Inspect**: `/sandbox` shows current machines (`s` suspends the selection). If live Bendbox reference details are not attached below yet, run `evot tool bendbox --help` or `evot tool bendbox skill print`.
