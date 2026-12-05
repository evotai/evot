//! Module layering: a module may only use modules at or below its own layer.

use std::path::Path;

#[path = "support/dependency_paths.rs"]
mod dependency_paths;

type TestResult = Result<(), Box<dyn std::error::Error>>;

/// Lowest layer first. Modules on the same line may not use each other.
const LAYERS: &[&[&str]] = &[
    &["time", "media", "spill"],
    &["types"],
    &["provider"],
    &["context", "retry"],
    &["event", "tools", "host"],
    &["runner"],
    &["agent"],
];

fn layer_of(module: &str) -> Option<usize> {
    LAYERS.iter().position(|layer| layer.contains(&module))
}

fn collect(dir: &Path, out: &mut Vec<std::path::PathBuf>) -> std::io::Result<()> {
    for entry in std::fs::read_dir(dir)? {
        let path = entry?.path();
        if path.is_dir() {
            collect(&path, out)?;
        } else if path.extension().is_some_and(|ext| ext == "rs") {
            out.push(path);
        }
    }
    Ok(())
}

#[test]
fn modules_only_depend_downward() -> TestResult {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    collect(&src, &mut files)?;
    let mut violations = Vec::new();
    for file in files {
        let relative = file.strip_prefix(&src)?;
        let module = dependency_paths::module_path(relative);
        let Some(owner) = module.first() else {
            continue;
        };
        let Some(owner_layer) = layer_of(owner) else {
            violations.push(format!("undeclared module: {owner}"));
            continue;
        };
        let text = std::fs::read_to_string(&file)?;
        for path in dependency_paths::dependencies(&text, &module)? {
            let Some(used) = path.first() else { continue };
            if used != owner && layer_of(used).is_some_and(|layer| layer >= owner_layer) {
                violations.push(format!("{} uses crate::{used}", relative.display()));
            }
        }
    }
    violations.sort();
    violations.dedup();
    assert!(
        violations.is_empty(),
        "upward or sideways dependencies (allowed lowest -> highest: {}):\n{}",
        LAYERS
            .iter()
            .map(|layer| layer.join(", "))
            .collect::<Vec<_>>()
            .join(" -> "),
        violations.join("\n")
    );
    Ok(())
}

#[test]
fn mod_and_lib_files_contain_only_declarations_and_reexports() -> TestResult {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    collect(&src, &mut files)?;
    let mut violations = Vec::new();
    for file in files {
        let Some(name) = file.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !matches!(name, "mod.rs" | "lib.rs") {
            continue;
        }
        let relative = file.strip_prefix(&src)?;
        let text = std::fs::read_to_string(&file)?;
        for item in dependency_paths::mod_file_logic_items(&text)? {
            violations.push(format!("{}: {item}", relative.display()));
        }
    }
    assert!(
        violations.is_empty(),
        "mod.rs / lib.rs must contain only module declarations and re-exports:\n{}",
        violations.join("\n")
    );
    Ok(())
}

#[test]
fn no_inline_tests_in_src() -> TestResult {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    collect(&src, &mut files)?;
    let mut violations = Vec::new();
    for file in files {
        let relative = file.strip_prefix(&src)?;
        let text = std::fs::read_to_string(&file)?;
        for item in dependency_paths::inline_test_items(&text)? {
            violations.push(format!("{}: {item}", relative.display()));
        }
    }
    assert!(
        violations.is_empty(),
        "tests belong under tests/, never inline in src/:\n{}",
        violations.join("\n")
    );
    Ok(())
}

#[test]
fn clean_test_modules_forbid_unwrap_and_expect() -> TestResult {
    let tests = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests");
    let clean_entries = [
        "architecture.rs",
        "cancellation.rs",
        "compaction-cancel.rs",
        "context",
        "reap.rs",
    ];
    let mut files = Vec::new();
    for entry in clean_entries {
        let path = tests.join(entry);
        if path.is_dir() {
            collect(&path, &mut files)?;
        } else if path.is_file() {
            files.push(path);
        }
    }
    let mut violations = Vec::new();
    for file in files {
        let relative = file.strip_prefix(&tests)?;
        let text = std::fs::read_to_string(&file)?;
        for call in dependency_paths::unwrap_or_expect_calls(&text)? {
            violations.push(format!("src/engine/tests/{}: {call}", relative.display()));
        }
    }
    assert!(
        violations.is_empty(),
        "return Result / TestResult and use `?` instead of unwrap()/expect() in clean test modules:\n{}",
        violations.join("\n")
    );
    Ok(())
}
