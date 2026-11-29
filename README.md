# Evot

A lightweight, secure coding agent for your terminal.

<a href="https://evot.ai/"><img src=".github/assets/demo.gif" width="960" alt="Evot Remote: pair a phone with your terminal, review a diff, run a test, and revoke access." /></a>

## Install

```sh
curl -fsSL https://evot.ai/install | sh
```

On macOS or Linux, open a new terminal and run `evot login`. No API key is required.

## Local security settings

- The settings Console listens only on loopback. In the browser login dialog use `evot` as the username and the contents of `~/.evotai/console-<port>.token` as the password (`console-v6-<port>.token` for IPv6). The password changes on server startup. Do not publish this file or proxy the Console to the network.
- Feishu notification delivery and agent access are separate. To allow inbound agent runs, set `EVOT_CHANNEL_FEISHU_ALLOW_FROM` to a comma-separated list of trusted sender open IDs in `evot.env`. Missing or empty means notification-only, including for existing installations. `*` explicitly trusts everyone who can message the bot with local tool access. Binding a notification chat never authorizes its members.
- In sandbox mode, `read`, `edit` and `write` open files relative to authorized directories. On macOS the shell policy protects the home directory except for allowed directories; it is **not** whole-system or network isolation. Interactive `web_fetch` supports local development URLs; do not treat it as a public-Internet-only tool.
- Automatic installation requires the release SHA-256 checksum and a local verification tool (`sha256sum` or `shasum`). A missing checksum stops installation rather than silently installing an unverified archive.

## Why we built Evot

We want a lightweight, secure agent that does exceptional work on hard engineering problems. We use Evot in our own team to explore how top engineering teams can work with coding agents.

Evot starts with about 1,000 prompt tokens and four core tools: `read`, `bash`, `edit`, and `write`. You decide which devices can reach your terminal and can revoke access at any time.

[evot.ai](https://evot.ai/) · [Performance comparisons](https://trace.evot.ai/performance.html) · Apache-2.0
