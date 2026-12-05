//! Module layering: a module may only use modules below its own layer, at the
//! crate root and inside the layered modules. The NAPI addon reaches this
//! crate only through `evot::api`.

use std::path::Path;
use std::path::PathBuf;

#[path = "../../../engine/tests/support/dependency_paths.rs"]
mod dependency_paths;

type TestResult = Result<(), Box<dyn std::error::Error>>;

/// Modules on one `Peers` line may not use each other. A `Group` is one unit
/// whose files use each other freely.
enum Layer {
    Peers(&'static [&'static str]),
    Group(&'static [&'static str]),
}

use Layer::Group;
use Layer::Peers;

/// A layered module: its path below `src` (empty for the crate root) and its
/// layers, lowest first. Source of truth for crate and submodule layering.
struct Scope {
    path: &'static [&'static str],
    layers: &'static [Layer],
}

const SCOPES: &[Scope] = &[
    Scope {
        path: &[],
        layers: &[
            Peers(&["base"]),
            Peers(&["types"]),
            Peers(&["auth"]),
            Peers(&["conf"]),
            Peers(&["observability", "privacy"]),
            Peers(&["session"]),
            Peers(&["cloud"]),
            Peers(&["agent"]),
            Peers(&["suggestion"]),
            Peers(&["surface"]),
            Peers(&["api"]),
        ],
    },
    Scope {
        path: &["session"],
        layers: &[
            Peers(&["conversation"]),
            Peers(&["storage"]),
            Peers(&["search"]),
            // Session state (`Session`, `SessionService`, ...).
            Group(&[
                "gates", "locator", "queries", "replay", "service", "session",
            ]),
            Peers(&["compact"]),
        ],
    },
    Scope {
        path: &["cloud"],
        layers: &[Peers(&["share"]), Peers(&["sync"])],
    },
    Scope {
        path: &["surface"],
        layers: &[
            Peers(&["delivery"]),
            Peers(&["gateway"]),
            Peers(&["automation", "acp", "contracts"]),
            Peers(&["service"]),
        ],
    },
];

impl Scope {
    /// Layer index and unit name of a direct child module.
    fn place(&self, module: &str) -> Option<(usize, &'static str)> {
        self.layers
            .iter()
            .enumerate()
            .find_map(|(index, layer)| match layer {
                Peers(names) => names
                    .iter()
                    .find(|name| **name == module)
                    .map(|name| (index, *name)),
                Group(names) => names
                    .contains(&module)
                    .then(|| (index, names.first().copied().unwrap_or_default())),
            })
    }

    fn display(&self) -> String {
        if self.path.is_empty() {
            "crate".into()
        } else {
            format!("crate::{}", self.path.join("::"))
        }
    }
}

fn collect(dir: &Path, out: &mut Vec<PathBuf>) -> std::io::Result<()> {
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
    let mut violations = Vec::new();
    for scope in SCOPES {
        let root = scope
            .path
            .iter()
            .fold(src.clone(), |dir, part| dir.join(part));
        let mut files = Vec::new();
        collect(&root, &mut files)?;
        for file in files {
            let relative = file.strip_prefix(&root)?;
            let module = dependency_paths::module_path(file.strip_prefix(&src)?);
            let Some(owner) = module.get(scope.path.len()) else {
                continue;
            };
            let Some((owner_layer, owner_unit)) = scope.place(owner) else {
                continue;
            };
            let text = std::fs::read_to_string(&file)?;
            for path in dependency_paths::dependencies(&text, &module)? {
                if !path
                    .iter()
                    .map(String::as_str)
                    .take(scope.path.len())
                    .eq(scope.path.iter().copied())
                {
                    continue;
                }
                let Some(used) = path.get(scope.path.len()) else {
                    continue;
                };
                let Some((used_layer, used_unit)) = scope.place(used) else {
                    continue;
                };
                if used_unit != owner_unit && used_layer >= owner_layer {
                    violations.push(format!(
                        "{}/{} uses {}::{used}",
                        scope.display(),
                        relative.display(),
                        scope.display()
                    ));
                }
            }
        }
    }
    violations.sort();
    violations.dedup();
    assert!(
        violations.is_empty(),
        "upward or sideways dependencies (see SCOPES in src/app/tests/base/architecture_test.rs):\n{}",
        violations.join("\n")
    );
    Ok(())
}

#[test]
fn every_layered_child_is_declared() -> TestResult {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut undeclared = Vec::new();
    for scope in SCOPES {
        let root = scope
            .path
            .iter()
            .fold(src.clone(), |dir, part| dir.join(part));
        for entry in std::fs::read_dir(&root)? {
            let path = entry?.path();
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            let module = name.trim_end_matches(".rs");
            let is_module = path.is_dir() || name.ends_with(".rs");
            if !is_module || matches!(module, "mod" | "lib") {
                continue;
            }
            if scope.place(module).is_none() {
                undeclared.push(format!("{}::{module}", scope.display()));
            }
        }
    }
    assert!(
        undeclared.is_empty(),
        "modules missing from the layer table:\n{}",
        undeclared.join("\n")
    );
    Ok(())
}

#[test]
fn addon_uses_only_the_api_facade() -> TestResult {
    let addon = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../cli/addon/src");
    let mut files = Vec::new();
    collect(&addon, &mut files)?;
    assert!(!files.is_empty(), "addon sources not found at {addon:?}");
    let mut bypasses = Vec::new();
    for file in files {
        let text = std::fs::read_to_string(&file)?;
        for (number, line) in text.lines().enumerate() {
            if line.trim_start().starts_with("//") {
                continue;
            }
            for (at, _) in line.match_indices("evot::") {
                let before = line[..at].chars().next_back();
                if before.is_some_and(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == ':') {
                    continue;
                }
                if !line[at..].starts_with("evot::api::") {
                    bypasses.push(format!(
                        "{}:{}: {}",
                        file.strip_prefix(&addon)?.display(),
                        number + 1,
                        line.trim()
                    ));
                }
            }
        }
    }
    assert!(
        bypasses.is_empty(),
        "addon must reach the app through evot::api:\n{}",
        bypasses.join("\n")
    );
    Ok(())
}

#[test]
fn mod_and_lib_files_contain_only_declarations_and_reexports() -> TestResult {
    let roots = [
        (
            "src/app/src",
            Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
        ),
        (
            "cli/addon/src",
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../cli/addon/src"),
        ),
    ];
    let mut violations = Vec::new();
    for (label, root) in roots {
        let mut files = Vec::new();
        collect(&root, &mut files)?;
        for file in files {
            let Some(name) = file.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !matches!(name, "mod.rs" | "lib.rs") {
                continue;
            }
            let relative = file.strip_prefix(&root)?;
            let text = std::fs::read_to_string(&file)?;
            for item in dependency_paths::mod_file_logic_items(&text)? {
                violations.push(format!("{label}/{}: {item}", relative.display()));
            }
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
    let roots = [
        (
            "src/app/src",
            Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
        ),
        (
            "cli/addon/src",
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../cli/addon/src"),
        ),
    ];
    let mut violations = Vec::new();
    for (label, root) in roots {
        let mut files = Vec::new();
        collect(&root, &mut files)?;
        for file in files {
            let relative = file.strip_prefix(&root)?;
            let text = std::fs::read_to_string(&file)?;
            for item in dependency_paths::inline_test_items(&text)? {
                violations.push(format!("{label}/{}: {item}", relative.display()));
            }
        }
    }
    assert!(
        violations.is_empty(),
        "tests belong under tests/, never inline in src/:\n{}",
        violations.join("\n")
    );
    Ok(())
}

struct AppIoGuard {
    check_spawn_blocking: bool,
    check_direct_writes: bool,
    violations: Vec<String>,
}

impl<'ast> syn::visit::Visit<'ast> for AppIoGuard {
    fn visit_path(&mut self, node: &'ast syn::Path) {
        let segments: Vec<_> = node.segments.iter().map(|s| s.ident.to_string()).collect();
        let refs: Vec<_> = segments.iter().map(String::as_str).collect();
        if self.check_spawn_blocking && refs.last() == Some(&"spawn_blocking") {
            self.violations.push("spawn_blocking".into());
        }
        if self.check_direct_writes {
            match refs.as_slice() {
                [.., "fs", "write"] => self.violations.push("fs::write".into()),
                [.., "File", "create"] => self.violations.push("File::create".into()),
                _ => {}
            }
        }
        syn::visit::visit_path(self, node);
    }

    fn visit_use_tree(&mut self, tree: &'ast syn::UseTree) {
        if self.check_spawn_blocking {
            if let syn::UseTree::Name(name) = tree {
                if name.ident == "spawn_blocking" {
                    self.violations.push("use spawn_blocking".into());
                }
            }
        }
        syn::visit::visit_use_tree(self, tree);
    }

    fn visit_expr_method_call(&mut self, node: &'ast syn::ExprMethodCall) {
        if self.check_direct_writes && node.method == "truncate" {
            if let Some(syn::Expr::Lit(syn::ExprLit {
                lit: syn::Lit::Bool(flag),
                ..
            })) = node.args.first()
            {
                if flag.value {
                    self.violations.push(".truncate(true)".into());
                }
            }
        }
        syn::visit::visit_expr_method_call(self, node);
    }
}

#[test]
fn blocking_work_uses_blocking_io() -> TestResult {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    collect(&src, &mut files)?;
    let mut violations = Vec::new();
    for file in files {
        let relative = file.strip_prefix(&src)?;
        if relative == Path::new("base/blocking.rs") {
            continue;
        }
        let text = std::fs::read_to_string(&file)?;
        let parsed = syn::parse_file(&text)?;
        let mut guard = AppIoGuard {
            check_spawn_blocking: true,
            check_direct_writes: false,
            violations: Vec::new(),
        };
        syn::visit::visit_file(&mut guard, &parsed);
        for hit in guard.violations {
            violations.push(format!("{}: {hit}", relative.display()));
        }
    }
    assert!(
        violations.is_empty(),
        "in src/app, enter blocking filesystem work via crate::base::blocking::blocking_io(label, worker) (poll cancel.is_cancelled() and return crate::base::blocking::cancelled(label) on multi-file scans), never tokio::task::spawn_blocking directly:\n{}",
        violations.join("\n")
    );
    Ok(())
}

#[test]
fn state_writes_use_atomic_file() -> TestResult {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    collect(&src, &mut files)?;
    let mut violations = Vec::new();
    for file in files {
        let relative = file.strip_prefix(&src)?;
        if relative == Path::new("base/atomic_file.rs") {
            continue;
        }
        let text = std::fs::read_to_string(&file)?;
        let parsed = syn::parse_file(&text)?;
        let mut guard = AppIoGuard {
            check_spawn_blocking: false,
            check_direct_writes: true,
            violations: Vec::new(),
        };
        syn::visit::visit_file(&mut guard, &parsed);
        for hit in guard.violations {
            violations.push(format!("{}: {hit}", relative.display()));
        }
    }
    assert!(
        violations.is_empty(),
        "in src/app, replace persistent files via crate::base::atomic_file (same-dir temp, flush/sync, atomic rename), never fs::write, File::create, or .truncate(true):\n{}",
        violations.join("\n")
    );
    Ok(())
}

#[test]
fn clean_test_modules_forbid_unwrap_and_expect() -> TestResult {
    let tests = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests");
    let clean_dirs = ["base", "privacy", "suggestion", "types", "unit"];
    let mut files = Vec::new();
    for dir in clean_dirs {
        collect(&tests.join(dir), &mut files)?;
    }
    let mut violations = Vec::new();
    for file in files {
        let relative = file.strip_prefix(&tests)?;
        let text = std::fs::read_to_string(&file)?;
        for call in dependency_paths::unwrap_or_expect_calls(&text)? {
            violations.push(format!("src/app/tests/{}: {call}", relative.display()));
        }
    }
    assert!(
        violations.is_empty(),
        "return TestResult and use `?` instead of unwrap()/expect() in clean test modules:\n{}",
        violations.join("\n")
    );
    Ok(())
}
