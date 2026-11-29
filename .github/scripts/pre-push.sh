#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.bun/bin:$HOME/.cargo/bin:$PATH"
# /usr/bin/git on macOS can inject Xcode's SDKROOT into hooks, which clashes
# with Makefile's CommandLineTools DEVELOPER_DIR override.
unset SDKROOT

zero="0000000000000000000000000000000000000000"
pushing_main=0
changed_files=""
saw_ref=0

while read -r local_ref local_sha remote_ref remote_sha; do
  [ -z "${local_ref:-}" ] && continue
  saw_ref=1
  [ "$local_sha" = "$zero" ] && continue

  if [ "$remote_ref" = "refs/heads/main" ]; then
    pushing_main=1
  fi

  if [ "$remote_sha" = "$zero" ]; then
    base="$(git merge-base origin/main "$local_sha" 2>/dev/null || true)"
    if [ -n "$base" ]; then
      diff_out="$(git diff --name-only "$base..$local_sha")"
    else
      diff_out="$(git diff-tree --no-commit-id --name-only -r "$local_sha")"
    fi
  else
    diff_out="$(git diff --name-only "$remote_sha..$local_sha")"
  fi

  if [ -n "$diff_out" ]; then
    changed_files="${changed_files}${changed_files:+$'\n'}${diff_out}"
  fi
done

if [ "$saw_ref" -eq 0 ]; then
  exec make ci
fi

if [ -z "$changed_files" ]; then
  exit 0
fi

run_rust=0
run_cli=0
run_tui=0

while IFS= read -r file; do
  [ -z "$file" ] && continue
  case "$file" in
    *.md|LICENSE)
      continue
      ;;
  esac

  case "$file" in
    src/*|cli/addon/*|Cargo.toml|Cargo.lock|rust-toolchain.toml|.config/nextest.toml|.github/*|Makefile)
      run_rust=1
      ;;
  esac

  case "$file" in
    cli/*|src/*|.github/*|Makefile|install.sh)
      run_cli=1
      ;;
  esac

  if [ "$pushing_main" -eq 1 ]; then
    case "$file" in
      src/*|cli/src/*|cli/addon/*|cli/package.json|cli/bun.lock|cli/tests/tui/*|cli/tests/native/*|.github/*|Makefile)
        run_tui=1
        ;;
    esac
  fi
done <<< "$changed_files"

if [ "$run_rust" -eq 1 ]; then
  echo "==> pre-push: Rust fmt, clippy, and tests"
  make check
fi

if [ "$run_cli" -eq 1 ]; then
  echo "==> pre-push: CLI typecheck and unit tests"
  make check-cli
fi

if [ "$run_tui" -eq 1 ]; then
  echo "==> pre-push (main): native contract and PTY TUI smoke tests"
  make test-native test-tui
fi
