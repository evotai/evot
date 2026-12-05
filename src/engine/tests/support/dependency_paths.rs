//! Explicit in-crate paths in Rust syntax (not name resolution or macro expansion).
use std::path::Path;

use syn::visit::Visit;
use syn::UseTree;

pub fn module_path(relative: &Path) -> Vec<String> {
    let mut parts: Vec<_> = relative
        .with_extension("")
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    if parts.last().is_some_and(|p| p == "mod" || p == "lib") {
        parts.pop();
    }
    parts
}

pub fn dependencies(source: &str, module: &[String]) -> syn::Result<Vec<Vec<String>>> {
    let mut visitor = Paths {
        module: module.to_vec(),
        found: Vec::new(),
    };
    visitor.visit_file(&syn::parse_file(source)?);
    Ok(visitor.found)
}

struct Paths {
    module: Vec<String>,
    found: Vec<Vec<String>>,
}

impl Paths {
    fn record(&mut self, segments: &[String]) {
        let Some((first, mut rest)) = segments.split_first() else {
            return;
        };
        let mut path = match first.as_str() {
            "crate" => Vec::new(),
            "self" => self.module.clone(),
            "super" => {
                let mut path = self.module.clone();
                path.pop();
                while let Some(("super", tail)) = rest.split_first().map(|(s, r)| (s.as_str(), r)) {
                    path.pop();
                    rest = tail;
                }
                path
            }
            _ => return,
        };
        path.extend_from_slice(rest);
        self.found.push(path);
    }

    fn import(&mut self, prefix: &mut Vec<String>, tree: &UseTree) {
        match tree {
            UseTree::Path(p) => {
                prefix.push(p.ident.to_string());
                self.import(prefix, &p.tree);
                prefix.pop();
            }
            UseTree::Group(g) => {
                for item in &g.items {
                    self.import(prefix, item);
                }
            }
            UseTree::Glob(_) => self.record(prefix),
            leaf => {
                let name = match leaf {
                    UseTree::Name(n) => &n.ident,
                    UseTree::Rename(n) => &n.ident,
                    _ => return,
                };
                prefix.push(name.to_string());
                self.record(prefix);
                prefix.pop();
            }
        }
    }
}

impl<'ast> Visit<'ast> for Paths {
    fn visit_item_mod(&mut self, node: &'ast syn::ItemMod) {
        self.module.push(node.ident.to_string());
        syn::visit::visit_item_mod(self, node);
        self.module.pop();
    }
    fn visit_item_use(&mut self, node: &'ast syn::ItemUse) {
        self.import(&mut Vec::new(), &node.tree);
    }
    fn visit_path(&mut self, node: &'ast syn::Path) {
        self.record(
            &node
                .segments
                .iter()
                .map(|s| s.ident.to_string())
                .collect::<Vec<_>>(),
        );
        syn::visit::visit_path(self, node);
    }
}

#[test]
fn equivalent_imports_resolve_to_the_same_dependency() -> syn::Result<()> {
    for import in [
        "use crate::agent::X;",
        "use crate::{\nagent::{X as Y},\n};",
        "use super::super::{agent::X};",
        "mod nested { use super::super::super::agent::X; }",
    ] {
        assert_eq!(dependencies(import, &["base".into(), "io".into()])?, [[
            "agent", "X"
        ]]);
    }
    Ok(())
}

/// Items in a `mod.rs` or `lib.rs` that are not module declarations or re-exports.
pub fn mod_file_logic_items(source: &str) -> syn::Result<Vec<String>> {
    let file = syn::parse_file(source)?;
    let mut violations = Vec::new();
    for item in &file.items {
        match item {
            syn::Item::Use(_) | syn::Item::ExternCrate(_) => {}
            syn::Item::Mod(module) if module.content.is_none() => {}
            syn::Item::Mod(module) => violations.push(format!("inline mod {}", module.ident)),
            syn::Item::Fn(func) => violations.push(format!("fn {}", func.sig.ident)),
            syn::Item::Struct(item) => violations.push(format!("struct {}", item.ident)),
            syn::Item::Enum(item) => violations.push(format!("enum {}", item.ident)),
            syn::Item::Trait(item) => violations.push(format!("trait {}", item.ident)),
            syn::Item::Impl(_) => violations.push("impl block".into()),
            syn::Item::Const(item) => violations.push(format!("const {}", item.ident)),
            syn::Item::Static(item) => violations.push(format!("static {}", item.ident)),
            syn::Item::Type(item) => violations.push(format!("type {}", item.ident)),
            syn::Item::Macro(_) => violations.push("macro invocation".into()),
            _ => violations.push("disallowed item".into()),
        }
    }
    Ok(violations)
}

/// Inline tests (`#[test]`, `#[tokio::test]`, or inline `#[cfg(test)]`) under `src/`.
/// An outline `#[cfg(test)] #[path = "...tests/..."] mod ...;` link is allowed.
pub fn inline_test_items(source: &str) -> syn::Result<Vec<String>> {
    let file = syn::parse_file(source)?;
    let mut visitor = InlineTests { found: Vec::new() };
    visitor.visit_file(&file);
    Ok(visitor.found)
}

struct InlineTests {
    found: Vec<String>,
}

fn is_test_attr(attr: &syn::Attribute) -> bool {
    let segments: Vec<_> = attr
        .path()
        .segments
        .iter()
        .map(|s| s.ident.to_string())
        .collect();
    matches!(
        segments
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>()
            .as_slice(),
        ["test"] | ["tokio", "test"] | ["core", "prelude", "v1", "test"]
    )
}

fn is_cfg_test_attr(attr: &syn::Attribute) -> bool {
    if !attr.path().is_ident("cfg") {
        return false;
    }
    let mut is_test = false;
    let _ = attr.parse_nested_meta(|meta| {
        if meta.path.is_ident("test") {
            is_test = true;
        }
        Ok(())
    });
    is_test
}

fn has_tests_dir_path(attrs: &[syn::Attribute]) -> bool {
    attrs.iter().any(|attr| {
        if !attr.path().is_ident("path") {
            return false;
        }
        let syn::Meta::NameValue(nv) = &attr.meta else {
            return false;
        };
        matches!(
            nv.value,
            syn::Expr::Lit(syn::ExprLit {
                lit: syn::Lit::Str(ref lit),
                ..
            }) if lit.value().contains("tests/")
        )
    })
}

impl<'ast> Visit<'ast> for InlineTests {
    fn visit_item(&mut self, item: &'ast syn::Item) {
        let attrs = match item {
            syn::Item::Mod(m) => {
                if m.attrs.iter().any(is_cfg_test_attr) {
                    if m.content.is_none() && has_tests_dir_path(&m.attrs) {
                        return;
                    }
                    self.found.push(format!("#[cfg(test)] mod {}", m.ident));
                }
                &m.attrs[..]
            }
            syn::Item::Fn(f) => &f.attrs[..],
            syn::Item::Struct(s) => &s.attrs[..],
            syn::Item::Enum(e) => &e.attrs[..],
            syn::Item::Impl(i) => &i.attrs[..],
            syn::Item::Use(u) => &u.attrs[..],
            syn::Item::Const(c) => &c.attrs[..],
            syn::Item::Static(s) => &s.attrs[..],
            syn::Item::Type(t) => &t.attrs[..],
            _ => &[],
        };
        for attr in attrs {
            if is_test_attr(attr) {
                self.found.push("#[test]".into());
            } else if !matches!(item, syn::Item::Mod(_)) && is_cfg_test_attr(attr) {
                self.found.push("#[cfg(test)]".into());
            }
        }
        syn::visit::visit_item(self, item);
    }
}

/// Method calls to `.unwrap()` or `.expect()` in a Rust file.
pub fn unwrap_or_expect_calls(source: &str) -> syn::Result<Vec<String>> {
    let file = syn::parse_file(source)?;
    let mut visitor = UnwrapCalls { found: Vec::new() };
    visitor.visit_file(&file);
    Ok(visitor.found)
}

struct UnwrapCalls {
    found: Vec<String>,
}

impl<'ast> Visit<'ast> for UnwrapCalls {
    fn visit_expr_method_call(&mut self, node: &'ast syn::ExprMethodCall) {
        let name = node.method.to_string();
        if matches!(name.as_str(), "unwrap" | "expect") {
            self.found.push(format!(".{name}()"));
        }
        syn::visit::visit_expr_method_call(self, node);
    }
}
