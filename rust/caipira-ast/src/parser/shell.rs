//! Shell functions, the calls between them, and sourced files.

use std::collections::HashSet;

use tree_sitter::Node;

use super::{Ctx, Decl, EdgeKind, named_children};
use crate::resolve::ImportRequest;

pub(super) fn extract(ctx: &mut Ctx, root: Node) {
    let mut functions = HashSet::new();
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        if node.kind() == "function_definition"
            && let Some(name) = node.child_by_field_name("name")
        {
            functions.insert(ctx.text(name));
        }
        stack.extend(named_children(node));
    }
    walk(ctx, root, None, &functions);
}

fn walk(ctx: &mut Ctx, node: Node, source: Option<&str>, functions: &HashSet<String>) {
    for child in named_children(node) {
        match child.kind() {
            "function_definition" => {
                let Some(name) = child.child_by_field_name("name") else {
                    continue;
                };
                let body = child.child_by_field_name("body");
                let mut decl = Decl::new(child, ctx.text(name), "function");
                decl.is_public = true;
                decl.header = ctx.header(child, body);
                let qualified = ctx.push(decl);
                walk(ctx, child, Some(&qualified), functions);
            }
            "command" => {
                command(ctx, child, source, functions);
                walk(ctx, child, source, functions);
            }
            _ => walk(ctx, child, source, functions),
        }
    }
}

/// Only functions of this file count as calls: `echo` or `git` say nothing
/// about the workspace.
fn command(ctx: &mut Ctx, node: Node, source: Option<&str>, functions: &HashSet<String>) {
    let Some(name) = node.child_by_field_name("name").map(|n| ctx.text(n)) else {
        return;
    };
    let line = Ctx::line(node);
    if functions.contains(&name) {
        ctx.reference(EdgeKind::Calls, source, name, line);
    } else if matches!(name.as_str(), "source" | ".")
        && let Some(argument) = node.child_by_field_name("argument")
    {
        let spec = ctx.text(argument).trim_matches(['"', '\'']).to_string();
        if !spec.contains(['$', '`', '(']) {
            let request = ctx.request(ImportRequest::CppInclude { spec: spec.clone() });
            ctx.import_edge(&spec, Some(request), line);
        }
    }
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::super::test_support::{edges, parse, s, symbol};
    use super::super::*;

    #[test]
    fn shell_functions_calls_and_sources() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("lib.sh"), "").unwrap();
        let source = "#!/bin/bash\nsource lib.sh\nsource \"$HOME/x.sh\"\n# Stops the run.\nstop() { echo \"$1\"; exit 1; }\nfunction run {\n  make || stop \"$(name)\"\n}\nname() { echo x; }\nrun\n";
        let actual = parse(dir.path(), "run.sh", source);
        let names: Vec<_> = actual.symbols.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, vec!["stop", "run", "name"]);
        assert_eq!(symbol(&actual, "stop").doc_summary, s("Stops the run."));
        assert_eq!(symbol(&actual, "run").signature_text, "function run");
        assert_eq!(
            edges(&actual, EdgeKind::Imports),
            vec![(None, s("lib.sh"), "lib.sh".to_string())]
        );
        assert_eq!(
            edges(&actual, EdgeKind::Calls),
            vec![
                (s("run"), s("run.sh"), "stop".to_string()),
                (s("run"), s("run.sh"), "name".to_string()),
                (None, s("run.sh"), "run".to_string()),
            ]
        );
    }
}
