---
name: sandbox
description: Create, manage, or delete personal Bendbox cloud Linux sandboxes. Run remote commands, claim exclusive locks, transfer files, publish preview URLs, connect machines over the internal mesh, accelerate Rust/Databend builds, and use built-in persistent AWS S3 storage.
metadata:
  evot:
    requires:
      bins: [bendbox]
---

Use the native host tools for machine creation and deletion. For all other operations use Bash with `evot tool bendbox` as below. It installs the managed CLI on first use with Node.js/npm and uses the current evot login. Never install globally, change login or use another account to work around an error.

- When explicitly asked for a new retained machine, call `sandbox_propose` immediately. Pass a suggested name only if implied. The host asks for name, spec and confirmation. Do not ask twice. Create multiple machines sequentially.
- When explicitly asked to delete a machine, call `sandbox_delete` with its exact name. Never delete to make room. Do not replay cancelled, interrupted or failed requests. If the host tools are unavailable, direct the user to `/sandbox` (`n` creates, `d` twice deletes); never substitute a shell command.
- `/sandbox` also shows the current machines; `s` suspends the selection. Newly created machines have outbound internet, no internal network, and a fixed 5-minute idle auto-suspend (cannot be changed or disabled). Active CPU, SSH sessions, and preview traffic keep them awake.

## Commands

```sh
evot tool bendbox ls --fresh
evot tool bendbox info NAME --json
evot tool bendbox lock NAME --ttl 30m --reason "TASK"
evot tool bendbox unlock NAME
evot tool bendbox exec NAME -- 'uname -a'
evot tool bendbox exec --net default -- 'hostname -i'
evot tool bendbox put NAME LOCAL REMOTE
evot tool bendbox get NAME REMOTE LOCAL
evot tool bendbox note NAME "PURPOSE"
evot tool bendbox resize NAME SPEC
evot tool bendbox images
evot tool bendbox volume ls
evot tool bendbox suspend NAME
evot tool bendbox stop NAME
evot tool bendbox resume NAME
evot tool bendbox resume --net default
evot tool bendbox publish NAME PORT workspace
evot tool bendbox unpublish NAME PORT
evot tool bendbox net NAME default
evot tool bendbox net NAME none
```

- **Personal workspace & exclusive locks**: Every machine belongs exclusively to the user's personal workspace (never shared with other users; existing repos/artifacts come from earlier sessions). Run `evot tool bendbox ls --fresh` first and check `LOCKED(...)`, `disk=...`, `activity=...`, and `# <note>`. Always claim `evot tool bendbox lock NAME --ttl 30m --reason "TASK"` before stateful work and `unlock` when finished; conflicting calls return `409` (pick another machine or wait with `--wait 120`, never pass `--force` unless explicitly asked).
- **Commands & guest runtime**: Quote a remote command as one argument. Each call starts fresh; chain `cd` and env setup in one command. Use a background Bash task for long builds. Exit `255` means transport failure (remote outcome unknown)—verify state before retrying non-idempotent commands. Suspended machines save disk only (no RAM dump; processes end) and auto-wake in a few seconds on exec/SSH. Stopped machines also keep disk and require `resume`. Neither frees a slot.
- **Background services (no systemd)**: Sandboxes are Firecracker Linux VMs with passwordless `sudo` and no `systemd`. Use pre-installed `tmux` (`tmux new -d -s app 'cd ~/app && ./server 2>&1 | tee ~/app.log'`, inspect with `tmux capture-pane -pt app -S -50`) or `cd ~; setsid -f ./cmd >~/app.log 2>&1 </dev/null`. Never write `cd ... && nohup ... &` over SSH.
- **Ports & internal mesh**: Listen on `0.0.0.0` for published ports (`workspace` for signed-in console users, `public` for anyone, `private` for connected private networks). Join `default` on peers to reach each other as `NAME.internal` (`$BENDBOX_INTERNAL_IP` on `eth0` with transparent inbound DNAT). Mesh forwards **TCP, UDP, and ICMP** over kernel TC eBPF (`ping`, `nc -zv`, `curl`); active cluster peers co-extend their run window and auto-suspend together 5 minutes after the whole cluster goes idle. Traffic does not wake sleeping peers—run `evot tool bendbox resume --net default` first.

## Fast Rust / large-workspace compilation (e.g. Databend)

Guest shells default to `CARGO_INCREMENTAL=1`, `CARGO_PROFILE_DEV_DEBUG=line-tables-only`, `CARGO_PROFILE_TEST_DEBUG=line-tables-only`, and workspace S3 `sccache` (fresh incremental caches survive auto-suspend; stale caches prune automatically before suspend). Keep incremental rebuilds in the 10–30s range:
- Reuse one persistent checkout and `CARGO_TARGET_DIR` (never share `target/` across different worktree paths).
- Sync only changed files incrementally rather than running `git reset --hard` / full-patch churn that invalidates upstream mtimes.
- Combine multi-crate checks/tests into a single Cargo invocation to avoid recompiling shared crates across feature sets. Prefer `dev`/`test` or `--profile ci` over `--release` unless benchmarking release performance.

## Built-in persistent S3 storage

Workspace S3 storage is preconfigured in `~/.aws/config` via an auto-refreshed OIDC token (shared across the workspace, survives machine deletion, mounted at `/mnt/s3` and symlinked at `~/s3`; read `evot tool bendbox info NAME --json` or `~/MACHINE.md` for `bucket`, `prefix`, and `region`; never extract tokens or set static AWS keys; check `command -v aws` before assuming `aws` CLI is installed).
- **Performance**: For high-concurrency benchmarks and Databend queries (`[storage.s3]` needs only `bucket`, `root`, `region`), use the native S3 API (`s3://<bucket>/<prefix>`) rather than the `~/s3` FUSE mount (~2× higher throughput, ~12–14 Gbps). For sustained multi-minute heavy S3 scans, prefer `medium` (7.5 Gbps EC2 baseline) or `large` (15 Gbps baseline) over `small` (3.75 Gbps baseline / 15 Gbps burst).
