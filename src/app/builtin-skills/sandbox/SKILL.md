---
name: sandbox
description: Create, manage or delete personal Bendbox cloud sandboxes. Run remote commands, transfer files, publish preview URLs, connect machines over an internal network and use workspace S3 storage.
metadata:
  evot:
    requires:
      bins: [bendbox]
---

Use the native host tools for machine creation and deletion. For all other operations use Bash with `evot tool bendbox` as below. It installs the managed CLI on first use with Node.js/npm and uses the current evot login. Never install globally, change login or use another account to work around an error.

- When explicitly asked for a new retained machine, call `sandbox_propose` immediately. Pass a suggested name only if implied. The host asks for name, spec and confirmation. Do not ask twice. Create multiple machines sequentially.
- When explicitly asked to delete a machine, call `sandbox_delete` with its exact name. Never delete to make room. Do not replay cancelled, interrupted or failed requests. If the host tools are unavailable, direct the user to `/sandbox` (`n` creates, `d` twice deletes); never substitute a shell command.
- `/sandbox` also shows the current machines; `s` suspends the selection. Newly created machines have outbound internet, no internal network and a 5-minute idle timeout. Active CPU, SSH sessions and preview traffic can keep them awake.

## Commands

```sh
evot tool bendbox ls --fresh
evot tool bendbox info NAME --json
evot tool bendbox exec NAME -- 'uname -a'
evot tool bendbox put NAME LOCAL REMOTE
evot tool bendbox get NAME REMOTE LOCAL
evot tool bendbox suspend NAME
evot tool bendbox stop NAME
evot tool bendbox resume NAME
evot tool bendbox publish NAME PORT workspace
evot tool bendbox unpublish NAME PORT
evot tool bendbox net NAME default
evot tool bendbox net NAME none
evot tool bendbox snapshots
```

Quote a remote command as one argument. Each call starts fresh; chain `cd`, environment setup and the command. Use a background Bash task for long builds. A transport failure can leave the result unknown: verify state before any retry. Suspended machines retain memory and disk and wake on SSH. Stopped machines lose processes and need `resume`. Neither frees a slot.

Use `tmux new -d -s app 'cd ~/app && npm start'` inside the VM for services, `tmux capture-pane -pt app -S -50` for logs. No systemd. Listen on `0.0.0.0` for published ports. Default to `workspace` (signed-in console users); `public` exposes the service to anyone with the URL, `private` requires a connected private network. To reach peers by NAME.internal, join both to `default`; traffic does not wake sleeping peers.

For workspace S3 storage read `info NAME --json` or `~/MACHINE.md`. Use the exact bucket prefix and region from inside the guest. Credentials refresh automatically via the AWS profile; never extract tokens. Storage is shared across the workspace and survives machine deletion. Check `command -v aws` before using AWS CLI.
