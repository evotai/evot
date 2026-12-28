//! Prompt failures reach ACP clients as text they can show: evot's reason in
//! `error.message`, terminal commands instead of REPL ones, and ACP's
//! `auth_required` when the cloud login is missing.

use evot::agent::ToolMode;
use evot_engine::provider::ProviderError;
use evot_engine::provider::StreamConfig;
use evot_engine::provider::StreamEvent;
use evot_engine::provider::StreamOutcome;
use evot_engine::provider::StreamProvider;
use serde_json::Value;
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

use super::acp_test::config;
use super::acp_test::text_prompt;
use super::acp_test::Client;
use super::acp_test::TestResult;

const AUTH_REQUIRED: i64 = -32000;
const INTERNAL_ERROR: i64 = -32603;

/// Fails every call with the error `fail` builds.
struct FailingProvider(fn() -> ProviderError);

#[async_trait::async_trait]
impl StreamProvider for FailingProvider {
    async fn stream(
        &self,
        _config: StreamConfig,
        _tx: tokio::sync::mpsc::Sender<StreamEvent>,
        _cancel: CancellationToken,
    ) -> Result<StreamOutcome, ProviderError> {
        Err((self.0)())
    }
}

async fn prompt_error(fail: fn() -> ProviderError) -> Result<Value, Box<dyn std::error::Error>> {
    let tmp = TempDir::new()?;
    let (mut client, _) = Client::start(&tmp, ToolMode::Chat, FailingProvider(fail))?;
    let session_id = client.new_session(tmp.path()).await?;
    let (response, _) = client
        .request("session/prompt", text_prompt(&session_id, "hello"))
        .await?;
    client.close().await?;
    Ok(response["error"].clone())
}

#[tokio::test]
async fn revoked_cloud_login_asks_to_sign_in() -> TestResult {
    let error = prompt_error(|| {
        ProviderError::Auth("session_revoked: cloud login required; run /login".into())
    })
    .await?;
    assert_eq!(error["code"], AUTH_REQUIRED, "{error}");
    let message = error["message"].as_str().ok_or("message")?;
    assert!(message.contains("`evot login`"), "{error}");
    assert!(
        error["data"]
            .as_str()
            .is_some_and(|data| data.contains("session_revoked")),
        "{error}"
    );
    Ok(())
}

#[tokio::test]
async fn provider_failure_shows_its_reason_with_terminal_commands() -> TestResult {
    let error = prompt_error(|| {
        ProviderError::InvalidRequest(
            "this evot is too old for the cloud session format; run /update".into(),
        )
    })
    .await?;
    assert_eq!(error["code"], INTERNAL_ERROR, "{error}");
    assert_eq!(
        error["message"],
        "Invalid request: this evot is too old for the cloud session format; run `evot update`",
        "{error}"
    );
    assert_eq!(
        error["data"],
        "Invalid request: this evot is too old for the cloud session format; run /update",
        "{error}"
    );
    Ok(())
}

#[tokio::test]
async fn wrong_provider_key_is_not_a_sign_in_problem() -> TestResult {
    let error = prompt_error(|| ProviderError::Auth("invalid api key".into())).await?;
    assert_eq!(error["code"], INTERNAL_ERROR, "{error}");
    assert_eq!(error["message"], "Auth error: invalid api key", "{error}");
    Ok(())
}

#[tokio::test]
async fn no_configured_model_asks_to_sign_in() -> TestResult {
    let tmp = TempDir::new()?;
    let mut config = config(&tmp);
    config.providers.clear();
    config.llm.provider.clear();
    let (mut client, _) = Client::start_config(
        &tmp,
        config,
        ToolMode::Chat,
        false,
        FailingProvider(|| ProviderError::Api("must not be called".into())),
    )?;
    let session_id = client.new_session(tmp.path()).await?;
    let (response, _) = client
        .request("session/prompt", text_prompt(&session_id, "hello"))
        .await?;
    assert_eq!(response["error"]["code"], AUTH_REQUIRED, "{response}");
    assert!(
        response["error"]["message"]
            .as_str()
            .is_some_and(|message| message.contains("`evot login`")),
        "{response}"
    );
    client.close().await
}
