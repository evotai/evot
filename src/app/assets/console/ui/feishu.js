/* Feishu page: link a bot so the agent can be reached from chat.
 *
 * Server contract (GET/POST /api/channels/feishu): the secret is never sent
 * down, only `app_secret_set` and a masked hint, so a blank field on save means
 * "keep what is stored". Clearing the app id unlinks the channel.
 *
 * The gateway supervisor hot-loads saved transport settings.
 */
import {
  esc,
  getJson,
  mountShell,
  postJson,
  setShellCwd,
  skeletonHtml,
  toast,
} from "./app.js";

let state = null;

function feishu() {
  return (state && state.feishu) || null;
}

function render() {
  const f = feishu();
  const linked = f !== null;
  const secretPlaceholder = linked && f.app_secret_set
    ? "stored " + f.app_secret_hint + " — leave blank to keep"
    : "not set";

  document.getElementById("content").innerHTML =
    '<div class="panel">' +
    '<div class="panel-head"><h3>Bot credentials</h3>' +
    '<div class="right"><span class="dot ' + (linked ? "on" : "off") + '"></span>' +
    '<span class="badge' + (linked ? " green" : "") + '">' +
    (linked ? "configured" : "not configured") +
    "</span></div></div>" +
    '<div class="panel-body"><div class="form">' +
    '<div class="field"><label for="f-appid">App ID</label>' +
    '<input id="f-appid" spellcheck="false" placeholder="cli_..." />' +
    '</div>' +
    '<div class="field"><label for="f-secret">App secret</label>' +
    '<input id="f-secret" type="password" autocomplete="off" />' +
    '</div></div>' +
    '<p class="help">Notifications do not grant agent access. To accept inbound requests, list trusted sender open IDs in <code>EVOT_CHANNEL_FEISHU_ALLOW_FROM</code> in your env file. Without a list, the bot only delivers notifications.</p>' +
    '<details class="advanced"><summary>Advanced options</summary><div class="form">' +
    '<div class="field full"><label for="f-default-chat">Default notification chat ID</label>' +
    '<input id="f-default-chat" spellcheck="false" placeholder="oc_..." />' +
    '</div>' +
    '<div class="field full"><label class="check">' +
    '<input type="checkbox" id="f-mention"' +
    (!linked || f.mention_only ? " checked" : "") + " />" +
    "<span>Only reply when mentioned</span></label>" +
    '</div></div></details></div></div>';
  document.getElementById("f-appid").value = f?.app_id || "";
  document.getElementById("f-secret").placeholder = secretPlaceholder;
  document.getElementById("f-default-chat").value = f?.default_chat_id || "";
}

function buildPayload() {
  const secret = document.getElementById("f-secret").value;
  return {
    app_id: document.getElementById("f-appid").value.trim(),
    app_secret: secret.length ? secret : null,
    default_chat_id: document.getElementById("f-default-chat").value.trim(),
    mention_only: document.getElementById("f-mention").checked,
  };
}

async function save() {
  const btn = document.getElementById("save");
  btn.disabled = true;
  try {
    const res = await postJson("/api/channels/feishu", buildPayload());
    // The response carries a fresh snapshot in the same shape as the GET.
    state = res.channel;
    render();
    toast("Saved · applying automatically");
  } catch (err) {
    toast(String(err.message || err), "err");
  } finally {
    const live = document.getElementById("save");
    if (live) live.disabled = false;
  }
}

async function load() {
  const root = mountShell({
    title: "Feishu",
    lede: "",
    actions: '<button class="btn primary" id="save">Save changes</button>',
  });
  root.innerHTML = skeletonHtml(3, "form");
  document.getElementById("save").addEventListener("click", save);
  try {
    state = await getJson("/api/channels/feishu");
    setShellCwd(state.env_file_path);
    render();
  } catch (err) {
    root.innerHTML =
      '<div class="empty">Could not load channel config: ' +
      esc(String(err.message || err)) + "</div>";
  }
}

void load();
