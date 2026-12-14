//! Input provenance is independent of transport roles: providers still see a
//! user message, while presentation can distinguish authored and runtime blocks.
use serde::Deserialize;
use serde::Serialize;

pub const INPUT_SCHEMA_VERSION: u32 = 1;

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
    /// One source per content block, in the original order.
    pub sources: Vec<InputSource>,
}

#[derive(Deserialize)]
struct InputProvenanceWire {
    #[serde(default)]
    schema_version: u32,
    #[serde(default)]
    mid_run: bool,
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
        Ok(Self {
            schema_version: value.schema_version,
            mid_run: value.mid_run,
            sources: value.sources,
        })
    }
}

impl InputProvenance {
    pub fn new(sources: Vec<InputSource>) -> Self {
        Self {
            schema_version: INPUT_SCHEMA_VERSION,
            mid_run: false,
            sources,
        }
    }

    pub(crate) fn is_runtime_only(&self) -> bool {
        !self.sources.is_empty()
            && self
                .sources
                .iter()
                .all(|source| matches!(source, InputSource::Runtime { .. }))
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
