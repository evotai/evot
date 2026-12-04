//! Adapt the trusted ACP client's session-scoped MCP servers to ordinary evot tools.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use agent_client_protocol_schema::v1 as acp;
use evot_engine::AgentTool;
use evot_engine::Content;
use evot_engine::ImageSource;
use evot_engine::ToolContext;
use evot_engine::ToolError;
use evot_engine::ToolResult;
use mcp_http::header::HeaderMap;
use mcp_http::header::HeaderName;
use mcp_http::header::HeaderValue;
use rmcp::model::CallToolRequest;
use rmcp::model::CallToolRequestParams;
use rmcp::model::CallToolResult;
use rmcp::model::RawContent;
use rmcp::model::ServerResult;
use rmcp::model::Tool;
use rmcp::service::RunningService;
use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;
use rmcp::transport::StreamableHttpClientTransport;
use rmcp::transport::TokioChildProcess;
use rmcp::RoleClient;
use rmcp::ServiceExt;
use serde_json::Value;
use sha2::Digest;
use sha2::Sha256;
use tokio::process::Command;

pub(super) type Tools = Vec<Arc<dyn AgentTool>>;
type Client = RunningService<RoleClient, ()>;

fn invalid(message: impl Into<String>) -> acp::Error {
    acp::Error::invalid_params().data(Value::String(message.into()))
}

/// All or nothing: a failed reopen leaves the previous registration untouched.
/// Bound the entire setup (including paginated tools/list), not long-lived calls.
pub(super) async fn connect(
    servers: Vec<acp::McpServer>,
    cwd: &str,
    enabled: bool,
) -> Result<Tools, acp::Error> {
    if !enabled && !servers.is_empty() {
        return Err(invalid(
            "external MCP servers require full tools and a disabled sandbox",
        ));
    }
    tokio::time::timeout(Duration::from_secs(30), async {
        let mut tools = Tools::new();
        let mut names = HashSet::new();
        for server in servers {
            let (name, client) = open(server, cwd).await?;
            if client
                .peer_info()
                .is_none_or(|info| info.capabilities.tools.is_none())
            {
                continue;
            }
            let client = Arc::new(client);
            let catalog = client
                .list_all_tools()
                .await
                .map_err(|_| invalid(format!("MCP server '{name}': tools/list failed")))?;
            for tool in catalog {
                let exposed = model_name(&name, &tool.name);
                if !names.insert(exposed.to_ascii_lowercase()) {
                    return Err(invalid(format!("conflicting MCP tool name '{exposed}'")));
                }
                tools.push(Arc::new(RemoteTool {
                    client: client.clone(),
                    exposed,
                    tool,
                }));
            }
        }
        Ok(tools)
    })
    .await
    .map_err(|_| invalid("MCP server setup timed out"))?
}

async fn open(server: acp::McpServer, cwd: &str) -> Result<(String, Client), acp::Error> {
    let (name, result) = match server {
        acp::McpServer::Stdio(s) => {
            // Do not invoke a shell or pass the agent's provider credentials through.
            let mut cmd = Command::new(s.command);
            cmd.current_dir(cwd).args(s.args).env_clear();
            for key in [
                "PATH",
                "HOME",
                "USERPROFILE",
                "SystemRoot",
                "TEMP",
                "TMP",
                "TMPDIR",
                "LANG",
            ] {
                if let Some(value) = std::env::var_os(key) {
                    cmd.env(key, value);
                }
            }
            cmd.envs(s.env.into_iter().map(|v| (v.name, v.value)));
            let transport = TokioChildProcess::new(cmd).map_err(|e| {
                invalid(format!(
                    "cannot launch MCP server '{}': {}",
                    s.name,
                    e.kind()
                ))
            })?;
            (s.name, ().serve(transport).await)
        }
        acp::McpServer::Http(s) => {
            let mut headers = HeaderMap::new();
            for h in s.headers {
                let key = HeaderName::from_bytes(h.name.as_bytes())
                    .map_err(|_| invalid("invalid MCP header name"))?;
                let mut value = HeaderValue::from_str(&h.value)
                    .map_err(|_| invalid("invalid MCP header value"))?;
                value.set_sensitive(true);
                headers.append(key, value);
            }
            // Share the workspace's ring provider rather than linking a second TLS backend.
            // install_default leaves an embedding application's existing provider unchanged.
            if rustls::crypto::CryptoProvider::get_default().is_none() {
                let _ = rustls::crypto::ring::default_provider().install_default();
            }
            let http = mcp_http::Client::builder()
                .default_headers(headers)
                .redirect(mcp_http::redirect::Policy::none())
                .build()
                .map_err(|_| invalid("cannot create MCP HTTP client"))?;
            let transport = StreamableHttpClientTransport::with_client(
                http,
                StreamableHttpClientTransportConfig::with_uri(s.url),
            );
            (s.name, ().serve(transport).await)
        }
        _ => {
            return Err(invalid(
                "unsupported MCP transport; use stdio or streamable HTTP",
            ))
        }
    };
    // Transport errors may contain a URL with a secret query string.
    let client = result.map_err(|_| invalid(format!("MCP server '{name}': initialize failed")))?;
    Ok((name, client))
}

/// Provider-safe, namespaced names; tools/call always uses the original name.
fn model_name(server: &str, tool: &str) -> String {
    let raw = format!("mcp__{server}__{tool}");
    let mut alias: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if alias.len() > 64 || alias != raw {
        alias.truncate(51);
        alias.push('_');
        alias.push_str(&format!("{:x}", Sha256::digest(raw.as_bytes()))[..12]);
    }
    alias
}

struct RemoteTool {
    client: Arc<Client>,
    exposed: String,
    tool: Tool,
}

#[async_trait::async_trait]
impl AgentTool for RemoteTool {
    fn name(&self) -> &str {
        &self.exposed
    }
    fn label(&self) -> &str {
        &self.exposed
    }
    fn description(&self) -> &str {
        self.tool.description.as_deref().unwrap_or(&self.tool.name)
    }
    fn parameters_schema(&self) -> Value {
        Value::Object((*self.tool.input_schema).clone())
    }

    async fn execute(&self, params: Value, ctx: ToolContext) -> Result<ToolResult, ToolError> {
        let Value::Object(arguments) = params else {
            return Err(ToolError::InvalidArgs("expected an object".into()));
        };
        let request = CallToolRequest::new(
            CallToolRequestParams::new(self.tool.name.clone()).with_arguments(arguments),
        );
        let mut handle = self
            .client
            .send_request_with_option(request.into(), Default::default())
            .await
            .map_err(|_| ToolError::Failed("MCP connection unavailable".into()))?;
        let result = tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => {
                // A peer that stopped reading must not block ACP cancellation.
                let _ = tokio::time::timeout(Duration::from_secs(1), handle.cancel(Some("ACP prompt cancelled".into()))).await;
                return Err(ToolError::Cancelled);
            }
            response = &mut handle.rx => response.map_err(|_| ToolError::Failed("MCP connection closed".into()))?,
        };
        match result {
            Ok(ServerResult::CallToolResult(result)) => convert_result(result),
            Err(rmcp::ServiceError::McpError(error)) => {
                Err(ToolError::Failed(error.message.into_owned()))
            }
            _ => Err(ToolError::Failed("MCP tools/call failed".into())),
        }
    }
}

fn convert_result(result: CallToolResult) -> Result<ToolResult, ToolError> {
    let mut content = Vec::new();
    for block in result.content {
        content.push(match block.raw {
            RawContent::Text(text) => Content::Text { text: text.text },
            RawContent::Image(image) => Content::Image {
                mime_type: image.mime_type,
                source: ImageSource::Base64 { data: image.data },
            },
            other => Content::Text {
                text: serde_json::to_string(&other)
                    .map_err(|e| ToolError::Failed(e.to_string()))?,
            },
        });
    }
    if let Some(value) = result.structured_content {
        content.push(Content::Text {
            text: value.to_string(),
        });
    }
    if result.is_error == Some(true) {
        let messages: Vec<_> = content
            .iter()
            .filter_map(|block| match block {
                Content::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        return Err(ToolError::Failed(format!(
            "MCP tool failed: {}",
            messages.join("\n")
        )));
    }
    Ok(ToolResult {
        content,
        details: Value::Null,
        retention: Default::default(),
    })
}
