//! Input provenance is independent of transport roles: providers still see a
//! user message, while presentation can distinguish authored and runtime blocks.
use serde::Deserialize;
use serde::Serialize;

pub const INPUT_SCHEMA_VERSION: u32 = 1;

/// Delivery channel describing how an authored user message entered a run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InputDelivery {
    /// Standard request-opening user prompt.
    #[default]
    Prompt,
    /// Mid-run user steering delivered while the current request is active.
    Steer,
    /// Queued user follow-up delivered after the previous request settles.
    FollowUp,
}

impl InputDelivery {
    pub fn is_prompt(&self) -> bool {
        matches!(self, Self::Prompt)
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Prompt => "prompt",
            Self::Steer => "steer",
            Self::FollowUp => "follow_up",
        }
    }
}

/// Transient in-memory origin metadata linking a drained `PromptQueueEntry`
/// to its admission event and allowing lossless requeue on early cancellation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueuedPromptOrigin {
    pub id: String,
    pub version: u64,
    pub delivery: InputDelivery,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "source", rename_all = "snake_case")]
pub enum InputSource {
    User,
    Runtime {
        kind: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        display: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "InputProvenanceWire")]
pub struct InputProvenance {
    pub schema_version: u32,
    /// Authored input delivered into an existing run, not its opening prompt.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub mid_run: bool,
    /// Semantic delivery channel (omitted on wire for standard opening prompts).
    #[serde(default, skip_serializing_if = "InputDelivery::is_prompt")]
    pub delivery: InputDelivery,
    /// One source per content block, in the original order.
    pub sources: Vec<InputSource>,
    /// Transient queue correlation metadata (never serialized to transcripts).
    #[serde(skip)]
    pub queue_origin: Option<QueuedPromptOrigin>,
}

#[derive(Deserialize)]
struct InputProvenanceWire {
    #[serde(default)]
    schema_version: u32,
    #[serde(default)]
    mid_run: bool,
    #[serde(default)]
    delivery: Option<InputDelivery>,
    sources: Vec<InputSource>,
}

impl TryFrom<InputProvenanceWire> for InputProvenance {
    type Error = String;

    fn try_from(value: InputProvenanceWire) -> Result<Self, Self::Error> {
        if value.schema_version > INPUT_SCHEMA_VERSION {
            return Err(format!(
                "unsupported input provenance schema version {}",
                value.schema_version
            ));
        }
        let delivery = match value.delivery {
            Some(delivery) => delivery,
            None if value.mid_run => InputDelivery::Steer,
            None => InputDelivery::Prompt,
        };
        let mid_run = value.mid_run || delivery == InputDelivery::Steer;
        Ok(Self {
            schema_version: value.schema_version,
            mid_run,
            delivery,
            sources: value.sources,
            queue_origin: None,
        })
    }
}

impl InputProvenance {
    pub fn new(sources: Vec<InputSource>) -> Self {
        Self {
            schema_version: INPUT_SCHEMA_VERSION,
            mid_run: false,
            delivery: InputDelivery::Prompt,
            sources,
            queue_origin: None,
        }
    }

    pub fn is_runtime_only(&self) -> bool {
        !self.sources.is_empty()
            && self
                .sources
                .iter()
                .all(|source| matches!(source, InputSource::Runtime { .. }))
    }

    pub fn has_authored_user_input(&self) -> bool {
        !self.is_runtime_only()
    }

    pub fn is_mid_run_steer(&self) -> bool {
        !self.is_runtime_only() && (self.mid_run || self.delivery == InputDelivery::Steer)
    }

    /// True when this user input starts a new user request boundary (`Prompt`
    /// or post-settlement `FollowUp`), rather than steering an active request
    /// or carrying runtime-only notices.
    pub fn opens_user_request(&self) -> bool {
        !self.is_runtime_only() && !self.is_mid_run_steer()
    }

    /// True when every block is an ephemeral runtime guard/reminder notice
    /// that should never anchor compaction cut points or stand as an orphaned
    /// user turn.
    pub fn is_ephemeral_guard(&self) -> bool {
        self.is_runtime_only()
            && self.sources.iter().all(|source| {
                matches!(
                    source,
                    InputSource::Runtime { kind, .. }
                        if matches!(
                            kind.as_str(),
                            "steer_notice"
                                | "incomplete_steps_guard"
                                | "thinking_only_guard"
                                | "inline_tool_call_guard"
                                | "doom_loop"
                                | "tool_availability"
                                | "system_instruction_update"
                        )
                )
            })
    }

    pub fn apply_delivery(&mut self, delivery: InputDelivery) {
        if !self.is_runtime_only() {
            self.delivery = delivery;
            self.mid_run = delivery == InputDelivery::Steer;
        }
    }

    pub fn without_transient(mut self) -> Self {
        self.queue_origin = None;
        self
    }

    pub fn runtime(blocks: usize, kind: impl Into<String>, display: Option<String>) -> Self {
        Self::new(vec![
            InputSource::Runtime {
                kind: kind.into(),
                display
            };
            blocks
        ])
    }
}
