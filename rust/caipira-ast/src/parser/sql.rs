//! PostgreSQL declarations: tables, views, types, functions and procedures.
//!
//! A table's columns are its parameters, so a changed column changes the
//! signature. PL/pgSQL and SQL bodies are strings to the grammar; the tables
//! and functions they use are found by scanning their words.

use tree_sitter::Node;

use super::{Ctx, Decl, EdgeKind, ParamSignature, collapse_ws, named_children};

pub(super) fn extract(ctx: &mut Ctx, root: Node) {
    for node in named_children(root) {
        // `toplevel_stmt` > `stmt` > the statement itself.
        let mut statement = node;
        while matches!(statement.kind(), "toplevel_stmt" | "stmt")
            && let Some(inner) = named_children(statement).into_iter().next()
        {
            statement = inner;
        }
        let anchor = node;
        match statement.kind() {
            "CreateStmt" => table(ctx, statement, anchor),
            "CreateAsStmt" | "ViewStmt" | "CreateMatViewStmt" => {
                named(ctx, statement, anchor, "struct")
            }
            "CreateFunctionStmt" => function(ctx, statement, anchor),
            "DefineStmt" if starts_with_words(ctx, statement, &["create", "type"]) => {
                named(ctx, statement, anchor, "type")
            }
            "CreateDomainStmt" => named(ctx, statement, anchor, "type"),
            _ => references(ctx, statement, None),
        }
    }
}

fn starts_with_words(ctx: &Ctx, node: Node, words: &[&str]) -> bool {
    let text = ctx.text(node).to_ascii_lowercase();
    text.split_whitespace()
        .zip(words)
        .filter(|(a, b)| a == *b)
        .count()
        == words.len()
}

/// The first node of one of `kinds` below `node`, in source order.
fn first<'t>(node: Node<'t>, kinds: &[&str]) -> Option<Node<'t>> {
    let mut stack = vec![node];
    while let Some(current) = stack.pop() {
        if kinds.contains(&current.kind()) {
            return Some(current);
        }
        let mut kids = named_children(current);
        kids.reverse();
        stack.extend(kids);
    }
    None
}

/// Every outermost node of `kind` below `node`, in source order.
fn all<'t>(node: Node<'t>, kind: &str) -> Vec<Node<'t>> {
    let mut out = Vec::new();
    let mut stack = vec![node];
    while let Some(current) = stack.pop() {
        if current.kind() == kind {
            out.push(current);
            continue;
        }
        let mut kids = named_children(current);
        kids.reverse();
        stack.extend(kids);
    }
    out
}

/// `(schema, name)`; the default schema `public` is dropped, because the
/// same table is written with and without it.
fn split_name(text: &str) -> (Option<String>, String) {
    let compact: String = text
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '"')
        .collect();
    match compact.rsplit_once('.') {
        Some(("public", name)) => (None, name.to_string()),
        Some((schema, name)) => (Some(schema.to_string()), name.to_string()),
        None => (None, compact),
    }
}

fn declare<'t>(
    ctx: &Ctx,
    node: Node<'t>,
    anchor: Node<'t>,
    name: Node,
    kind: &'static str,
) -> Decl<'t> {
    let (scope, name) = split_name(&ctx.text(name));
    let mut decl = Decl::new(node, name, kind);
    decl.doc_anchor = anchor;
    decl.scope = scope;
    decl.is_public = true;
    decl
}

const NAMES: &[&str] = &["qualified_name", "any_name", "func_name"];

fn named(ctx: &mut Ctx, node: Node, anchor: Node, kind: &'static str) {
    let Some(name) = first(node, NAMES) else {
        return;
    };
    let mut decl = declare(ctx, node, anchor, name, kind);
    decl.header = ctx.header(node, None);
    let qualified = ctx.push(decl);
    references(ctx, node, Some(&qualified));
}

fn table(ctx: &mut Ctx, node: Node, anchor: Node) {
    let Some(name) = first(node, NAMES) else {
        return;
    };
    let elements = first(node, &["OptTableElementList"]);
    let mut decl = declare(ctx, node, anchor, name, "struct");
    decl.params = all(node, "columnDef")
        .into_iter()
        .filter_map(|column| {
            let name = first(column, &["ColId"])?;
            let rest = super::lossy(&ctx.src[name.end_byte()..column.end_byte()]);
            Some(ParamSignature::new(ctx.text(name)).type_annotation(collapse_ws(&rest)))
        })
        .collect();
    decl.header = ctx
        .header(node, elements)
        .trim_end_matches(['(', ' '])
        .to_string();
    let qualified = ctx.push(decl);
    references(ctx, node, Some(&qualified));
}

fn function(ctx: &mut Ctx, node: Node, anchor: Node) {
    let Some(name) = first(node, NAMES) else {
        return;
    };
    let body = first(node, &["dollar_quoted_string"]);
    let mut decl = declare(ctx, node, anchor, name, "function");
    decl.params = all(node, "func_arg")
        .into_iter()
        .map(|arg| match first(arg, &["param_name"]) {
            Some(name) => {
                let rest = super::lossy(&ctx.src[name.end_byte()..arg.end_byte()]);
                ParamSignature::new(ctx.text(name)).type_annotation(collapse_ws(&rest))
            }
            None => ParamSignature::new(collapse_ws(&ctx.text(arg))),
        })
        .collect();
    let mut header = ctx.header(node, body);
    if let Some(cut) = header.to_ascii_uppercase().rfind(" AS") {
        header.truncate(cut);
    }
    decl.return_type = returns(&header);
    decl.header = header;
    let qualified = ctx.push(decl);
    references(ctx, body.unwrap_or(node), Some(&qualified));
}

/// The text between `RETURNS` and the first option of a function header.
fn returns(header: &str) -> Option<String> {
    const OPTIONS: &[&str] = &[
        "language",
        "security",
        "set",
        "as",
        "stable",
        "volatile",
        "immutable",
        "strict",
        "cost",
        "rows",
        "parallel",
        "leakproof",
        "window",
        "called",
    ];
    let mut depth = 0i32;
    let words: Vec<&str> = header
        .split(' ')
        .skip_while(|w| !w.eq_ignore_ascii_case("returns"))
        .skip(1)
        .take_while(|w| {
            let keep = depth > 0 || !OPTIONS.contains(&w.to_ascii_lowercase().as_str());
            depth += w.matches('(').count() as i32 - w.matches(')').count() as i32;
            keep
        })
        .collect();
    Some(words.join(" ")).filter(|t| !t.is_empty())
}

/// A word of SQL with the 1-based line it stands on and what follows it.
struct Word {
    text: String,
    line: usize,
    called: bool,
}

/// Splits SQL into names, skipping comments and string literals.
fn words(text: &str, first_line: usize) -> Vec<Word> {
    let bytes: Vec<char> = text.chars().collect();
    let at = |i: usize| bytes.get(i).copied().unwrap_or('\0');
    let is_name = |c: char| c.is_alphanumeric() || matches!(c, '_' | '.' | '"');
    let mut out: Vec<Word> = Vec::new();
    let (mut i, mut line) = (0, first_line);
    while i < bytes.len() {
        let start = i;
        if at(i) == '-' && at(i + 1) == '-' {
            while i < bytes.len() && at(i) != '\n' {
                i += 1;
            }
        } else if at(i) == '/' && at(i + 1) == '*' {
            i += 2;
            while i < bytes.len() && !(at(i) == '*' && at(i + 1) == '/') {
                i += 1;
            }
            i += 2;
        } else if at(i) == '\'' {
            i += 1;
            while i < bytes.len() && at(i) != '\'' {
                i += 1;
            }
            i += 1;
        } else if is_name(at(i)) {
            while is_name(at(i)) {
                i += 1;
            }
            let mut next = i;
            while at(next).is_whitespace() {
                next += 1;
            }
            out.push(Word {
                text: bytes[start..i].iter().collect(),
                line,
                called: at(next) == '(',
            });
        } else {
            i += 1;
        }
        let end = i.min(bytes.len());
        line += bytes[start..end].iter().filter(|c| **c == '\n').count();
    }
    out
}

fn references(ctx: &mut Ctx, node: Node, source: Option<&str>) {
    // Words before "(" that are syntax, not functions.
    const SYNTAX: &[&str] = &[
        "in",
        "values",
        "and",
        "or",
        "not",
        "exists",
        "check",
        "key",
        "unique",
        "using",
        "on",
        "as",
        "table",
        "over",
        "filter",
        "any",
        "all",
        "some",
        "returning",
        "select",
        "where",
        "when",
        "then",
        "else",
        "if",
        "elsif",
        "by",
        "with",
        "set",
        "references",
        "conflict",
        "numeric",
        "varchar",
        "char",
        "decimal",
        "include",
        "return",
        "loop",
        "while",
        "from",
        "join",
        "having",
        "limit",
        "distinct",
        "array",
        "row",
        "end",
        "between",
        "like",
    ];
    // What may follow FROM, UPDATE and the like without being a table.
    const NOT_TABLES: &[&str] = &[
        "select", "only", "lateral", "unnest", "set", "of", "nowait", "skip", "public", "current",
    ];
    let words = words(&ctx.text(node), Ctx::line(node));
    let lower: Vec<String> = words.iter().map(|w| w.text.to_ascii_lowercase()).collect();
    let index =
        lower.first().is_some_and(|w| w == "create") && lower.iter().take(3).any(|w| w == "index");
    for (i, word) in words.iter().enumerate() {
        let before = i.checked_sub(1).map_or("", |p| lower[p].as_str());
        let before2 = i.checked_sub(2).map_or("", |p| lower[p].as_str());
        let table = match before {
            "from" => before2 != "distinct",
            "join" | "references" => true,
            "on" => index,
            // `FOR UPDATE` and `DO UPDATE` name no table.
            "update" => !matches!(before2, "for" | "do" | "on" | "key"),
            "into" => before2 == "insert" || before2 == "merge",
            _ => false,
        };
        let starts_as_name = word
            .text
            .starts_with(|c: char| c.is_alphabetic() || c == '_' || c == '"');
        if !starts_as_name {
            continue;
        }
        let (schema, name) = split_name(&word.text);
        let target = schema.map_or(name.clone(), |s| format!("{s}.{name}"));
        let kind = if table && !NOT_TABLES.contains(&lower[i].as_str()) {
            // A set-returning function in FROM is a call.
            if word.called && !matches!(before, "references" | "into" | "on") {
                EdgeKind::Calls
            } else {
                EdgeKind::UsesType
            }
        } else if word.called && !table && !SYNTAX.contains(&lower[i].as_str()) {
            EdgeKind::Calls
        } else {
            continue;
        };
        if source != Some(target.as_str()) {
            ctx.reference(kind, source, target, word.line);
        }
    }
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::super::test_support::{edges, parse, s, symbol};
    use super::super::*;

    const SOURCE: &str = r#"-- Who may play.
CREATE TABLE items(
    id bigint PRIMARY KEY,
    account bigint NOT NULL REFERENCES accounts(id)
);
CREATE INDEX items_account ON items(account);

CREATE FUNCTION public.claim_slot(token bytea, wait integer)
RETURNS TABLE(account bigint, claim bigint)
LANGUAGE plpgsql
AS $function$
DECLARE
    found_id bigint;
BEGIN
    -- FROM ignored
    SELECT p.account INTO found_id
    FROM public.entry_pass AS p
    WHERE p.name <> 'from nowhere'
    FOR UPDATE;
    INSERT INTO playing(account) VALUES (found_id);
    PERFORM leave_world(found_id);
END;
$function$;
"#;

    #[test]
    fn sql_tables_functions_and_bodies() {
        let dir = tempfile::tempdir().unwrap();
        let actual = parse(dir.path(), "db/0001.sql", SOURCE);
        let names: Vec<_> = actual
            .symbols
            .iter()
            .map(|s| (s.qualified_name.as_str(), s.kind.as_str(), s.start_line))
            .collect();
        assert_eq!(
            names,
            vec![("items", "struct", 2), ("claim_slot", "function", 8)]
        );
        let items = symbol(&actual, "items");
        assert_eq!(items.doc_summary, s("Who may play."));
        assert_eq!(items.signature_text, "CREATE TABLE items");
        assert_eq!(
            items.params,
            vec![
                ParamSignature::new("id").type_annotation("bigint PRIMARY KEY"),
                ParamSignature::new("account")
                    .type_annotation("bigint NOT NULL REFERENCES accounts(id)"),
            ]
        );
        let claim = symbol(&actual, "claim_slot");
        assert_eq!(
            claim.params,
            vec![
                ParamSignature::new("token").type_annotation("bytea"),
                ParamSignature::new("wait").type_annotation("integer"),
            ]
        );
        assert_eq!(claim.return_type, s("TABLE(account bigint, claim bigint)"));
        assert_eq!(
            edges(&actual, EdgeKind::UsesType),
            vec![
                (s("items"), None, "accounts".to_string()),
                (None, s("db/0001.sql"), "items".to_string()),
                (s("claim_slot"), None, "entry_pass".to_string()),
                (s("claim_slot"), None, "playing".to_string()),
            ]
        );
        assert_eq!(
            edges(&actual, EdgeKind::Calls),
            vec![(s("claim_slot"), None, "leave_world".to_string())]
        );
        let line = actual
            .edges
            .iter()
            .find(|e| e.target_symbol == "leave_world")
            .map(|e| e.line);
        assert_eq!(line, Some(21));
    }
}
