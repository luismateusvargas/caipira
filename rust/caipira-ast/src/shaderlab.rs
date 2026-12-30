//! Unity ShaderLab files: HLSL blocks inside a declarative wrapper.
//!
//! Like Vue components, everything outside the `HLSLPROGRAM`/`HLSLINCLUDE`
//! (or `CG…`) blocks is blanked with newlines kept, so tree-sitter reports
//! original line numbers. The wrapper itself gives one symbol: the shader,
//! with its material properties as parameters.

use crate::parser::{ParamSignature, SymbolSignature};

/// The file with every byte outside a shader-code block replaced by a space.
pub(crate) fn code_view(source: &[u8]) -> Vec<u8> {
    const START: &[&[u8]] = &[b"HLSLPROGRAM", b"HLSLINCLUDE", b"CGPROGRAM", b"CGINCLUDE"];
    const END: &[&[u8]] = &[b"ENDHLSL", b"ENDCG"];
    let mut masked = Vec::with_capacity(source.len());
    let mut inside = false;
    for line in source.split_inclusive(|&b| b == b'\n') {
        let word = line.trim_ascii();
        inside &= !END.iter().any(|e| word.starts_with(e));
        if inside {
            masked.extend_from_slice(line);
        } else {
            masked.extend(blank(line));
        }
        inside |= START.iter().any(|s| word.starts_with(s));
    }
    masked
}

/// HLSL without the Unity macros the grammar cannot read, at the same offsets.
///
/// `CBUFFER_START(name)` has no semicolon, so it would swallow the
/// declarations after it.
pub(crate) fn without_macros(source: &[u8]) -> Vec<u8> {
    const LINES: &[&[u8]] = &[b"CBUFFER_START", b"CBUFFER_END", b"UNITY_"];
    const PRAGMAS: &[u8] = b"#include_with_pragmas";
    let mut out = Vec::with_capacity(source.len());
    for line in source.split_inclusive(|&b| b == b'\n') {
        let word = line.trim_ascii();
        if LINES.iter().any(|m| word.starts_with(m)) && !word.ends_with(b"{") {
            out.extend(blank(line));
        } else if word.starts_with(PRAGMAS) {
            let at = line.len() - line.trim_ascii_start().len();
            out.extend_from_slice(&line[..at]);
            out.extend_from_slice(b"#include             ");
            out.extend_from_slice(&line[at + PRAGMAS.len()..]);
        } else {
            out.extend_from_slice(line);
        }
    }
    out
}

fn blank(line: &[u8]) -> impl Iterator<Item = u8> {
    line.iter().map(|&b| if b == b'\n' { b'\n' } else { b' ' })
}

/// The `Shader "Name"` declaration.
pub(crate) fn shader_symbol(source: &[u8]) -> Option<SymbolSignature> {
    let text = String::from_utf8_lossy(source);
    let mut doc: Vec<&str> = Vec::new();
    let mut found = None;
    let mut params = Vec::new();
    let mut in_properties = false;
    for (row, line) in text.lines().enumerate() {
        let line = line.trim();
        if found.is_none() {
            if let Some(comment) = line.strip_prefix("//") {
                doc.push(comment.trim_start_matches('/').trim());
            } else if let Some(rest) = line.strip_prefix("Shader")
                && let Some(name) = rest.trim_start().strip_prefix('"')
            {
                found = Some((row + 1, name.split('"').next().unwrap_or(name).to_string()));
            } else {
                doc.clear();
            }
        } else if line == "SubShader" || line.starts_with("SubShader ") {
            break;
        } else if line.starts_with("Properties") {
            in_properties = true;
        } else if in_properties && !line.starts_with("//") {
            params.extend(property(line));
        }
    }
    let (start_line, name) = found?;
    let mut symbol = SymbolSignature::default()
        .name(name.clone())
        .qualified_name(name.clone())
        .kind("class")
        .is_public(true)
        .start_line(start_line)
        .end_line(text.lines().count().max(start_line))
        .params(params)
        .signature_text(format!("Shader \"{name}\""));
    symbol.doc_summary = Some(doc.join(" ")).filter(|d| !d.is_empty());
    Some(symbol.hashed())
}

/// `[Attribute] _Fade ("Fade with distance", Float) = 0`
fn property(line: &str) -> Option<ParamSignature> {
    let mut rest = line;
    while let Some(attribute) = rest.strip_prefix('[') {
        rest = attribute.split_once(']')?.1.trim_start();
    }
    let (name, after) = rest.split_once('(')?;
    let name = name.trim();
    if name.is_empty() || !name.chars().all(|c| c.is_alphanumeric() || c == '_') {
        return None;
    }
    // The label may hold commas and brackets, so the type starts after it.
    let kind = after.rsplit_once('"')?.1.trim_start_matches([',', ' ']);
    let (kind, default) = match kind.rsplit_once('=') {
        Some((kind, default)) => (kind, Some(default.trim())),
        None => (kind, None),
    };
    let kind = kind.trim();
    let mut param =
        ParamSignature::new(name).type_annotation(kind.strip_suffix(')').unwrap_or(kind).trim());
    param.default_value = default.filter(|d| !d.is_empty()).map(str::to_string);
    Some(param)
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use crate::parser::test_support::{edges, parse, s, symbol};
    use crate::parser::{EdgeKind, ParamSignature};

    const SOURCE: &str = r#"// Leaves that bend.
Shader "Acme/Leaves"
{
    Properties
    {
        // 1: fades.
        _Fade ("Fade (metres), far", Range(0, 1)) = 0
        [HDR] _Tint ("Tint", Color) = (1, 1, 1, 1)
    }
    SubShader
    {
        Pass
        {
            HLSLPROGRAM
            #include_with_pragmas "Assets/Wind.hlsl"
            CBUFFER_START(UnityPerMaterial)
                float _Fade;
            CBUFFER_END
            struct Varyings
            {
                float4 position : SV_POSITION;
            };
            // Places a vertex.
            Varyings Vert(float3 world : POSITION)
            {
                Varyings o;
                o.position = Sway(world);
                return o;
            }
            half4 Frag(Varyings i) : SV_Target { return Vert(0).position; }
            ENDHLSL
        }
    }
}
"#;

    #[test]
    fn shaderlab_blocks_keep_lines_and_shader_is_a_symbol() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("Assets")).unwrap();
        let wind = "float3 Sway(float3 world) { return world; }\n";
        std::fs::write(dir.path().join("Assets/Wind.hlsl"), wind).unwrap();
        let actual = parse(dir.path(), "Assets/Leaves.shader", SOURCE);
        let names: Vec<_> = actual
            .symbols
            .iter()
            .map(|s| (s.name.as_str(), s.kind.as_str(), s.start_line))
            .collect();
        assert_eq!(
            names,
            vec![
                ("Acme/Leaves", "class", 2),
                ("Varyings", "struct", 19),
                ("Vert", "function", 24),
                ("Frag", "function", 30),
            ]
        );
        let shader = symbol(&actual, "Acme/Leaves");
        assert_eq!(shader.doc_summary, s("Leaves that bend."));
        assert_eq!(
            shader.params,
            vec![
                ParamSignature::new("_Fade")
                    .type_annotation("Range(0, 1)")
                    .default_value("0"),
                ParamSignature::new("_Tint")
                    .type_annotation("Color")
                    .default_value("(1, 1, 1, 1)"),
            ]
        );
        assert_eq!(symbol(&actual, "Vert").doc_summary, s("Places a vertex."));
        assert_eq!(
            edges(&actual, EdgeKind::Imports),
            vec![(None, s("Assets/Wind.hlsl"), "Assets/Wind.hlsl".to_string())]
        );
        let calls = edges(&actual, EdgeKind::Calls);
        assert!(calls.contains(&(s("Vert"), None, "Sway".to_string())));
        assert!(calls.contains(&(s("Frag"), s("Assets/Leaves.shader"), "Vert".to_string())));
        let header = parse(dir.path(), "Assets/Wind.hlsl", wind);
        assert_eq!(symbol(&header, "Sway").return_type, s("float3"));
    }
}
