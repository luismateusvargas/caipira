//! C# declarations: types, methods, constructors, properties, operators,
//! delegates, and the fields other code can see.
//!
//! Names are qualified by enclosing types but not by namespace: a file is
//! already identified by its path, and callers write the short name.

use std::collections::HashSet;

use tree_sitter::Node;

use super::{Ctx, Decl, EdgeKind, ParamSignature, collapse_ws, generic_names, named_children};

/// The type members are declared in.
#[derive(Clone, Copy)]
struct Owner<'s> {
    qualified: &'s str,
    public: bool,
    /// Interface members are public unless they say otherwise.
    interface: bool,
}

pub(super) fn extract(ctx: &mut Ctx, root: Node) {
    items(ctx, root, None);
}

fn items(ctx: &mut Ctx, container: Node, owner: Option<Owner>) {
    for node in named_children(container) {
        match node.kind() {
            "using_directive" => using(ctx, node),
            "namespace_declaration" => {
                if let Some(body) = node.child_by_field_name("body") {
                    items(ctx, body, owner);
                }
            }
            "file_scoped_namespace_declaration" => items(ctx, node, owner),
            "class_declaration"
            | "struct_declaration"
            | "interface_declaration"
            | "enum_declaration"
            | "record_declaration" => record(ctx, node, owner),
            "method_declaration"
            | "constructor_declaration"
            | "operator_declaration"
            | "conversion_operator_declaration"
            | "delegate_declaration" => function(ctx, node, owner),
            "property_declaration" | "indexer_declaration" => property(ctx, node, owner),
            "field_declaration" | "event_field_declaration" => fields(ctx, node, owner),
            "destructor_declaration" => {
                ctx.collect_calls(node, None, owner.map(|o| o.qualified), None);
            }
            "global_statement" => ctx.collect_calls(node, None, None, None),
            kind if kind.starts_with("preproc_") => items(ctx, node, owner),
            _ => {}
        }
    }
}

fn using(ctx: &mut Ctx, node: Node) {
    // The last child is the namespace or type; an alias comes before it.
    if let Some(target) = named_children(node).into_iter().last() {
        ctx.import_edge(&collapse_ws(&ctx.text(target)), None, Ctx::line(node));
    }
}

fn has_modifier(ctx: &Ctx, node: Node, wanted: &str) -> bool {
    named_children(node)
        .into_iter()
        .any(|n| n.kind() == "modifier" && ctx.text(n) == wanted)
}

/// `public` and `protected` are the surface other files can reach.
fn is_public(ctx: &Ctx, node: Node, owner: Option<Owner>) -> bool {
    let declared = has_modifier(ctx, node, "public") || has_modifier(ctx, node, "protected");
    match owner {
        None => declared,
        Some(owner) => {
            let hidden = has_modifier(ctx, node, "private") || has_modifier(ctx, node, "internal");
            owner.public && (declared || (owner.interface && !hidden))
        }
    }
}

fn child_of_kind<'t>(node: Node<'t>, kind: &str) -> Option<Node<'t>> {
    named_children(node).into_iter().find(|n| n.kind() == kind)
}

fn record(ctx: &mut Ctx, node: Node, owner: Option<Owner>) {
    let Some(name) = node.child_by_field_name("name").map(|n| ctx.text(n)) else {
        return;
    };
    let body = node.child_by_field_name("body");
    let header = ctx.header(node, body);
    let kind = match node.kind() {
        "struct_declaration" => "struct",
        "interface_declaration" => "interface",
        "enum_declaration" => "enum",
        "record_declaration" if header.contains("record struct ") => "struct",
        _ => "class",
    };
    let scope = owner.map(|o| o.qualified);
    let primary = child_of_kind(node, "parameter_list");
    let mut decl = Decl::new(node, name, kind);
    decl.is_public = is_public(ctx, node, owner);
    decl.scope = scope.map(str::to_string);
    decl.params = primary.map(|p| params(ctx, p)).unwrap_or_default();
    decl.header = header;
    let public = decl.is_public;
    let qualified = ctx.push(decl);

    let generics = generic_names(ctx, child_of_kind(node, "type_parameter_list"));
    if let Some(list) = primary {
        param_types(ctx, list, &qualified, &generics);
    }
    if kind != "enum"
        && let Some(bases) = child_of_kind(node, "base_list")
    {
        for base in named_children(bases) {
            // `Base(arguments)` in a record or a primary constructor.
            let base = match base.kind() {
                "primary_constructor_base_type" => base.child_by_field_name("type").unwrap_or(base),
                "argument_list" => continue,
                _ => base,
            };
            let edge = if kind != "interface" && is_interface_name(&ctx.text(base)) {
                EdgeKind::Implements
            } else {
                EdgeKind::Extends
            };
            ctx.type_edge(edge, &qualified, scope, base);
        }
    }
    if let Some(body) = body.filter(|_| kind != "enum") {
        let owner = Owner {
            qualified: &qualified,
            public,
            interface: kind == "interface",
        };
        items(ctx, body, Some(owner));
    }
}

/// A base list does not say which entry is the class; `IName` is the
/// universal C# convention for interfaces.
fn is_interface_name(text: &str) -> bool {
    let name = text.split('<').next().unwrap_or(text);
    let mut chars = name.rsplit('.').next().unwrap_or(name).chars();
    chars.next() == Some('I') && chars.next().is_some_and(char::is_uppercase)
}

fn function(ctx: &mut Ctx, node: Node, owner: Option<Owner>) {
    let returns = node
        .child_by_field_name("returns")
        .or_else(|| node.child_by_field_name("type"));
    let name = match node.kind() {
        "operator_declaration" => node
            .child_by_field_name("operator")
            .map(|n| format!("operator {}", ctx.text(n))),
        "conversion_operator_declaration" => {
            returns.map(|n| format!("operator {}", collapse_ws(&ctx.text(n))))
        }
        _ => node.child_by_field_name("name").map(|n| ctx.text(n)),
    };
    let Some(name) = name else {
        return;
    };
    let list = node.child_by_field_name("parameters");
    let body = node.child_by_field_name("body");
    let scope = owner.map(|o| o.qualified);
    let kind = match node.kind() {
        "delegate_declaration" => "type",
        _ => "method",
    };
    let mut decl = Decl::new(node, name, kind);
    decl.is_public = is_public(ctx, node, owner);
    decl.scope = scope.map(str::to_string);
    decl.params = list.map(|p| params(ctx, p)).unwrap_or_default();
    decl.return_type = returns.map(|r| collapse_ws(&ctx.text(r)));
    decl.header = ctx.header(node, body);
    let qualified = ctx.push(decl);

    let generics = generic_names(ctx, child_of_kind(node, "type_parameter_list"));
    if let Some(list) = list {
        param_types(ctx, list, &qualified, &generics);
    }
    if let Some(returns) = returns {
        ctx.type_refs(returns, &qualified, &generics);
    }
    // `: this(...)` and `: base(...)` may call functions in their arguments.
    if let Some(initializer) = child_of_kind(node, "constructor_initializer") {
        ctx.collect_calls(initializer, Some(&qualified), scope, None);
    }
    if let Some(body) = body {
        ctx.collect_calls(body, Some(&qualified), scope, None);
    }
}

fn property(ctx: &mut Ctx, node: Node, owner: Option<Owner>) {
    let name = node
        .child_by_field_name("name")
        .map_or_else(|| "this[]".to_string(), |n| ctx.text(n));
    let accessors = node.child_by_field_name("accessors");
    let value = node.child_by_field_name("value");
    let annotation = node.child_by_field_name("type");
    let scope = owner.map(|o| o.qualified);
    let mut decl = Decl::new(node, name, "variable");
    decl.is_public = is_public(ctx, node, owner);
    decl.scope = scope.map(str::to_string);
    decl.params = node
        .child_by_field_name("parameters")
        .map(|p| params(ctx, p))
        .unwrap_or_default();
    decl.return_type = annotation.map(|t| collapse_ws(&ctx.text(t)));
    decl.header = ctx.header(node, accessors.or(value));
    let qualified = ctx.push(decl);
    if let Some(annotation) = annotation {
        ctx.type_refs(annotation, &qualified, &HashSet::new());
    }
    for body in [accessors, value].into_iter().flatten() {
        ctx.collect_calls(body, Some(&qualified), scope, None);
    }
}

/// Constants, events, and fields that are public or carry an attribute
/// (`[SerializeField]`). Other private fields are not symbols.
fn fields(ctx: &mut Ctx, node: Node, owner: Option<Owner>) {
    let scope = owner.map(|o| o.qualified);
    let constant = has_modifier(ctx, node, "const")
        || (has_modifier(ctx, node, "static") && has_modifier(ctx, node, "readonly"));
    let public = is_public(ctx, node, owner);
    let kept = constant || public || child_of_kind(node, "attribute_list").is_some();
    let Some(declaration) = child_of_kind(node, "variable_declaration") else {
        return;
    };
    let annotation = declaration.child_by_field_name("type");
    for declarator in named_children(declaration) {
        if declarator.kind() != "variable_declarator" {
            continue;
        }
        let Some(name) = declarator.child_by_field_name("name") else {
            continue;
        };
        let mut source = None;
        if kept {
            let kind = if constant { "const" } else { "variable" };
            let mut decl = Decl::new(node, ctx.text(name), kind);
            decl.is_public = public;
            decl.scope = scope.map(str::to_string);
            decl.return_type = annotation.map(|t| collapse_ws(&ctx.text(t)));
            decl.header = ctx.header(node, None);
            let qualified = ctx.push(decl);
            if let Some(annotation) = annotation {
                ctx.type_refs(annotation, &qualified, &HashSet::new());
            }
            source = Some(qualified);
        }
        ctx.collect_calls(declarator, source.as_deref(), scope, None);
    }
}

fn params(ctx: &Ctx, list: Node) -> Vec<ParamSignature> {
    let mut out: Vec<ParamSignature> = named_children(list)
        .into_iter()
        .filter(|n| n.kind() == "parameter")
        .map(|n| param(ctx, n, n.start_byte()))
        .collect();
    // The grammar puts a `params T[] rest` parameter straight into the list.
    if let Some(annotation) = list.child_by_field_name("type") {
        let mut rest = param(ctx, list, annotation.start_byte());
        rest.type_annotation = rest.type_annotation.map(|t| format!("params {t}"));
        out.push(rest);
    }
    out
}

/// A parameter whose type text runs from `start` to its name, so `ref`,
/// `out` and `in` stay part of the signature.
fn param(ctx: &Ctx, node: Node, start: usize) -> ParamSignature {
    let Some(name) = node.child_by_field_name("name") else {
        return ParamSignature::new(collapse_ws(&ctx.text(node)));
    };
    let mut sig = ParamSignature::new(ctx.text(name));
    let annotation = collapse_ws(&super::lossy(&ctx.src[start..name.start_byte()]));
    sig.type_annotation = Some(annotation).filter(|t| !t.is_empty());
    if node.kind() == "parameter" {
        sig.default_value = named_children(node)
            .into_iter()
            .find(|n| n.start_byte() > name.end_byte())
            .map(|n| collapse_ws(&ctx.text(n)));
    }
    sig
}

fn param_types(ctx: &mut Ctx, list: Node, source: &str, generics: &HashSet<String>) {
    let own = list.child_by_field_name("type");
    let nested = named_children(list)
        .into_iter()
        .filter(|n| n.kind() == "parameter")
        .filter_map(|n| n.child_by_field_name("type"));
    for annotation in nested.chain(own).collect::<Vec<_>>() {
        ctx.type_refs(annotation, source, generics);
    }
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::super::test_support::{edges, parse, s, symbol};
    use super::super::*;

    const SOURCE: &str = r#"using System;
using Rules = Acme.Core.Rules;

namespace Acme.Motion
{
    /// <summary>Moves the player.</summary>
    [RequireComponent(typeof(Body))]
    public sealed partial class Motor<T> : MonoBehaviour, ISink where T : struct
    {
        public const float Max = 1f;
        [SerializeField] private float speed = 1f;
        private int hidden = Seed();
        public event Action Changed;
        public Data Speed { get; private set; }

        public Motor(int a) : base(Check(a)) { }

#if UNITY_EDITOR
        internal static bool Try<U>(in Vector3 p, out Hit hit, int n = 3, params int[] rest)
        {
            var made = new Hit(1);
            return Other.Go(p) && this.Run<U>(n) && made?.Foo() != null && Seed() > 0;
        }
#endif

        private static int Seed() => 1;
        public enum Mode { A, B }
        public delegate void Done(int x);
    }

    internal readonly record struct Point(int X, Data Y);

    public interface ISink { void Push(Data d); }
}
"#;

    #[test]
    fn csharp_symbols_and_signatures() {
        let dir = tempfile::tempdir().unwrap();
        let actual = parse(dir.path(), "Motor.cs", SOURCE);
        let names: Vec<_> = actual
            .symbols
            .iter()
            .map(|s| (s.qualified_name.as_str(), s.kind.as_str(), s.is_public))
            .collect();
        assert_eq!(
            names,
            vec![
                ("Motor", "class", true),
                ("Motor.Max", "const", true),
                ("Motor.speed", "variable", false),
                ("Motor.Changed", "variable", true),
                ("Motor.Speed", "variable", true),
                ("Motor.Motor", "method", true),
                ("Motor.Try", "method", false),
                ("Motor.Seed", "method", false),
                ("Motor.Mode", "enum", true),
                ("Motor.Done", "type", true),
                ("Point", "struct", false),
                ("ISink", "interface", true),
                ("ISink.Push", "method", true),
            ]
        );
        let motor = symbol(&actual, "Motor");
        assert_eq!(motor.doc_summary, s("Moves the player."));
        assert_eq!((motor.start_line, motor.end_line), (7, 29));
        let attempt = symbol(&actual, "Motor.Try");
        assert_eq!(attempt.return_type, s("bool"));
        assert_eq!(
            attempt.params,
            vec![
                ParamSignature::new("p").type_annotation("in Vector3"),
                ParamSignature::new("hit").type_annotation("out Hit"),
                ParamSignature::new("n")
                    .type_annotation("int")
                    .default_value("3"),
                ParamSignature::new("rest").type_annotation("params int[]"),
            ]
        );
        assert_eq!(
            symbol(&actual, "Motor.Speed").signature_text,
            "public Data Speed"
        );
    }

    #[test]
    fn csharp_edges() {
        let dir = tempfile::tempdir().unwrap();
        let actual = parse(dir.path(), "Motor.cs", SOURCE);
        assert_eq!(
            edges(&actual, EdgeKind::Extends),
            vec![(s("Motor"), None, "MonoBehaviour".to_string())]
        );
        assert_eq!(
            edges(&actual, EdgeKind::Implements),
            vec![(s("Motor"), s("Motor.cs"), "ISink".to_string())]
        );
        let imports: Vec<_> = edges(&actual, EdgeKind::Imports)
            .into_iter()
            .map(|e| e.2)
            .collect();
        assert_eq!(imports, vec!["System", "Acme.Core.Rules"]);
        let calls: Vec<_> = edges(&actual, EdgeKind::Calls)
            .into_iter()
            .map(|e| (e.0.unwrap_or_default(), e.1.is_some(), e.2))
            .collect();
        let call = |from: &str, here: bool, to: &str| (from.to_string(), here, to.to_string());
        assert_eq!(
            calls,
            vec![
                call("", true, "Motor.Seed"),
                call("Motor.Motor", false, "Check"),
                call("Motor.Try", false, "Hit"),
                call("Motor.Try", false, "Other.Go"),
                call("Motor.Try", false, "Run"),
                call("Motor.Try", false, "Foo"),
                call("Motor.Try", true, "Motor.Seed"),
            ]
        );
        let types: Vec<_> = edges(&actual, EdgeKind::UsesType)
            .into_iter()
            .map(|e| e.2)
            .collect();
        assert!(types.contains(&"Vector3".to_string()) && types.contains(&"Data".to_string()));
        assert!(!types.contains(&"U".to_string()));
    }
}
