//! Loopback HTTP callback server (`127.0.0.1:0`) for Desktop app OAuth flows.
//!
//! Finishes the code exchange inside the HTTP handler so the browser page
//! reflects the real outcome (signed in vs failed), while also allowing manual
//! redirect URL submission (for SSH/headless setups) and cancellation.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use axum::extract::Query;
use axum::extract::State;
use axum::http::header;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::get;
use axum::Router;
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

use crate::base::error::EvotError;
use crate::base::error::Result;

pub type CompleteFuture<T> = Pin<Box<dyn Future<Output = Result<T>> + Send>>;
pub type CompleteFn<T> = Arc<dyn Fn(String) -> CompleteFuture<T> + Send + Sync>;

struct CallbackState<T> {
    provider_name: String,
    expected_state: String,
    complete: CompleteFn<T>,
    claimed: AtomicBool,
    result_tx: Mutex<Option<oneshot::Sender<Result<T>>>>,
    shutdown: CancellationToken,
}

pub struct LoopbackCallbackServer<T> {
    pub redirect_uri: String,
    result_rx: oneshot::Receiver<Result<T>>,
    shutdown: CancellationToken,
    claimed: Arc<AtomicBool>,
}

impl<T: Send + 'static> LoopbackCallbackServer<T> {
    pub async fn start(
        provider_name: impl Into<String>,
        callback_path: &str,
        expected_state: impl Into<String>,
        complete: CompleteFn<T>,
    ) -> Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| EvotError::Conf(format!("failed to bind OAuth loopback listener: {e}")))?;
        let port = listener
            .local_addr()
            .map_err(|e| EvotError::Conf(format!("failed to read loopback port: {e}")))?
            .port();

        let redirect_uri = format!("http://127.0.0.1:{port}{callback_path}");
        let (result_tx, result_rx) = oneshot::channel();
        let shutdown = CancellationToken::new();
        let claimed = Arc::new(AtomicBool::new(false));

        let state = Arc::new(CallbackState {
            provider_name: provider_name.into(),
            expected_state: expected_state.into(),
            complete,
            claimed: AtomicBool::new(false),
            result_tx: Mutex::new(Some(result_tx)),
            shutdown: shutdown.clone(),
        });

        let claimed_mirror = claimed.clone();
        let state_for_route = state.clone();
        let route_path = callback_path.to_string();
        let app = Router::new()
            .route(
                &route_path,
                get(
                    move |State(st): State<Arc<CallbackState<T>>>,
                          Query(params): Query<HashMap<String, String>>| async move {
                        handle_callback(st, claimed_mirror, params).await
                    },
                ),
            )
            .with_state(state_for_route);

        let shutdown_signal = shutdown.clone();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app)
                .with_graceful_shutdown(async move {
                    shutdown_signal.cancelled().await;
                })
                .await;
        });

        Ok(Self {
            redirect_uri,
            result_rx,
            shutdown,
            claimed,
        })
    }

    pub fn is_claimed(&self) -> bool {
        self.claimed.load(Ordering::Acquire)
    }

    pub fn shutdown_token(&self) -> CancellationToken {
        self.shutdown.clone()
    }

    pub async fn wait(self) -> Result<T> {
        match self.result_rx.await {
            Ok(result) => result,
            Err(_) => Err(EvotError::Conf("OAuth callback server closed".into())),
        }
    }
}

async fn handle_callback<T: Send + 'static>(
    state: Arc<CallbackState<T>>,
    claimed_mirror: Arc<AtomicBool>,
    params: HashMap<String, String>,
) -> impl IntoResponse {
    if params.get("state").map(String::as_str) != Some(state.expected_state.as_str()) {
        return html_response(
            StatusCode::BAD_REQUEST,
            &error_html("State mismatch.", None),
        );
    }

    if state.claimed.swap(true, Ordering::AcqRel) {
        return html_response(
            StatusCode::CONFLICT,
            &error_html("This sign-in has already been handled.", None),
        );
    }
    claimed_mirror.store(true, Ordering::Release);

    if let Some(error) = params.get("error") {
        let description = params
            .get("error_description")
            .cloned()
            .unwrap_or_else(|| error.clone());
        let title = format!("{} authorization failed.", state.provider_name);
        let err = EvotError::Conf(format!(
            "{} authorization failed: {description}",
            state.provider_name
        ));
        send_result(&state, Err(err)).await;
        return html_response(
            StatusCode::BAD_REQUEST,
            &error_html(&title, Some(&description)),
        );
    }

    let Some(code) = params.get("code").filter(|c| !c.is_empty()).cloned() else {
        state.claimed.store(false, Ordering::Release);
        claimed_mirror.store(false, Ordering::Release);
        return html_response(
            StatusCode::BAD_REQUEST,
            &error_html("Missing authorization code.", None),
        );
    };

    match (state.complete)(code).await {
        Ok(value) => {
            let msg = format!(
                "Signed in to {}. You may now close this page.",
                state.provider_name
            );
            send_result(&state, Ok(value)).await;
            html_response(StatusCode::OK, &success_html(&msg))
        }
        Err(error) => {
            let detail = error.to_string();
            let title = format!("{} sign-in failed.", state.provider_name);
            send_result(&state, Err(error)).await;
            html_response(StatusCode::BAD_GATEWAY, &error_html(&title, Some(&detail)))
        }
    }
}

async fn send_result<T>(state: &CallbackState<T>, result: Result<T>) {
    if let Some(tx) = state.result_tx.lock().await.take() {
        let _ = tx.send(result);
    }
    let shutdown = state.shutdown.clone();
    tokio::spawn(async move {
        // Give the HTTP response a brief moment to flush before shutting down.
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        shutdown.cancel();
    });
}

fn html_response(status: StatusCode, body: &str) -> impl IntoResponse {
    (
        status,
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        body.to_string(),
    )
}

fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn success_html(message: &str) -> String {
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>Evot Sign-in</title>\
         <style>body{{font-family:system-ui,-apple-system,sans-serif;max-width:480px;margin:80px auto;padding:0 24px;color:#111}}\
         h1{{font-size:20px;color:#0a7d32}}</style></head>\
         <body><h1>Signed in</h1><p>{}</p></body></html>",
        escape_html(message)
    )
}

fn error_html(title: &str, detail: Option<&str>) -> String {
    let detail_html = detail
        .map(|d| format!("<p style=\"color:#555\">{}</p>", escape_html(d)))
        .unwrap_or_default();
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>Evot Sign-in</title>\
         <style>body{{font-family:system-ui,-apple-system,sans-serif;max-width:480px;margin:80px auto;padding:0 24px;color:#111}}\
         h1{{font-size:20px;color:#b91c1c}}</style></head>\
         <body><h1>{}</h1>{}</body></html>",
        escape_html(title),
        detail_html
    )
}
