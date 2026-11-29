use std::sync::Arc;

use axum::extract::State;
use axum::http::header;
use axum::http::HeaderValue;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::get;
use axum::Json;
use axum::Router;
use base64::Engine as _;
use parking_lot::RwLock;

use crate::agent::Agent;
use crate::base::error::EvotError;
use crate::base::error::Result;
use crate::conf::Config;
use crate::conf::FeishuSettings;
use crate::conf::ModelSettings;

pub struct Server {
    pub(super) agent: Arc<Agent>,
    /// The live, mutable runtime config. Shared so the settings API can read a
    /// masked snapshot and apply edits in place, then persist to the env file.
    pub(super) config: Arc<RwLock<Config>>,
}

impl Server {
    pub fn new(agent: Arc<Agent>, config: Config) -> Arc<Self> {
        Arc::new(Self {
            agent,
            config: Arc::new(RwLock::new(config)),
        })
    }

    pub async fn start(self: Arc<Self>, host: String, port: u16) -> Result<()> {
        let host = if host == "localhost" {
            "127.0.0.1"
        } else {
            &host
        };
        let addr = format!("{host}:{port}");
        tracing::info!(stage = "server", status = "listening", addr = %addr);

        let listener = tokio::net::TcpListener::bind(&addr)
            .await
            .map_err(|e| EvotError::Run(format!("failed to bind {addr}: {e}")))?;

        let router = self.listener_router(listener.local_addr()?).await?;
        axum::serve(listener, router)
            .await
            .map_err(|e| EvotError::Run(format!("server error: {e}")))?;

        Ok(())
    }

    /// Only this authenticated router may be mounted on a TCP listener.
    pub async fn listener_router(self: Arc<Self>, addr: std::net::SocketAddr) -> Result<Router> {
        if !(addr.ip() == std::net::Ipv4Addr::LOCALHOST
            || addr.ip() == std::net::Ipv6Addr::LOCALHOST)
        {
            return Err(EvotError::Conf(
                "The settings console requires a loopback listener".into(),
            ));
        }
        let password = uuid::Uuid::new_v4().simple().to_string();
        let router = self.authenticated_router(addr, &password);
        let family = if addr.is_ipv6() { "v6-" } else { "" };
        let path = crate::base::paths::state_root_dir()?
            .join(format!("console-{family}{}.token", addr.port()));
        crate::base::blocking::blocking_io("console credential", move |_| {
            crate::base::atomic_file::write_private_atomic(&path, password.as_bytes())
        })
        .await?;
        Ok(router)
    }

    pub fn authenticated_router(
        self: Arc<Self>,
        addr: std::net::SocketAddr,
        password: &str,
    ) -> Router {
        let credential = format!(
            "Basic {}",
            base64::engine::general_purpose::STANDARD.encode(format!("evot:{password}"))
        );
        let authority = addr.to_string();
        let local = format!("localhost:{}", addr.port());
        let guard = move |req: axum::extract::Request, next: axum::middleware::Next| {
            let headers = req.headers();
            let host = headers
                .get(header::HOST)
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default();
            let forbidden = (host != authority && host != local)
                || headers
                    .get(header::ORIGIN)
                    .is_some_and(|v| v.as_bytes() != format!("http://{host}").as_bytes())
                || headers
                    .get("sec-fetch-site")
                    .is_some_and(|v| v == "cross-site");
            let authenticated = headers
                .get(header::AUTHORIZATION)
                .is_some_and(|v| v.as_bytes() == credential.as_bytes());
            let settings_page = matches!(req.uri().path(), "/models" | "/feishu");
            async move {
                if forbidden {
                    return StatusCode::FORBIDDEN.into_response();
                }
                if !authenticated {
                    return (
                        StatusCode::UNAUTHORIZED,
                        [(
                            header::WWW_AUTHENTICATE,
                            "Basic realm=\"evot local console\"",
                        )],
                        "Use username evot and the password from ~/.evotai/console-<port>.token",
                    )
                        .into_response();
                }
                let mut response = next.run(req).await;
                let h = response.headers_mut();
                h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                h.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
                h.insert(
                    header::X_CONTENT_TYPE_OPTIONS,
                    HeaderValue::from_static("nosniff"),
                );
                h.insert(
                    header::REFERRER_POLICY,
                    HeaderValue::from_static("no-referrer"),
                );
                if settings_page {
                    h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"));
                }
                response
            }
        };
        self.router().layer(axum::middleware::from_fn(guard))
    }

    fn router(self: Arc<Self>) -> Router {
        let dashboard = crate::surface::gateway::dashboard::dashboard_router(self.agent.clone());
        let channel_setup = super::channel_setup::router(self.config.clone());
        Router::new()
            .route(
                "/api/models",
                get(|State(server): State<Arc<Server>>| async move { server.get_models() }).post(
                    |State(server): State<Arc<Server>>,
                     Json(req): Json<ModelSettings>| async move {
                        server.update_models(req)
                    },
                ),
            )
            .route(
                "/api/channels/feishu",
                get(|State(server): State<Arc<Server>>| async move { server.get_feishu() }).post(
                    |State(server): State<Arc<Server>>,
                     Json(req): Json<FeishuSettings>| async move {
                        server.update_feishu(req)
                    },
                ),
            )
            .with_state(self)
            .merge(super::assets::router())
            .merge(dashboard)
            .merge(channel_setup)
    }
}
