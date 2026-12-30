//! Markdown headings and YAML keys as symbols, so an agent can outline a
//! document and read one section of it.
//!
//! A section's text is what it says, not a signature, so its hash covers all
//! its lines: a fact anchored to a section drifts when that section is edited.
//! Document symbols are never public, which keeps them out of the startup map.

use sha2::{Digest, Sha256};

use crate::parser::{Language, SymbolSignature};

const SEPARATOR: &str = " > ";
const MAX_SIGNATURE_CHARS: usize = 120;

/// One heading or key, before its name is qualified.
struct Entry {
    /// Index of the entry around it.
    parent: Option<usize>,
    kind: &'static str,
    name: String,
    signature: Option<String>,
    doc: Option<String>,
    /// 0-based first and last line.
    start: usize,
    end: usize,
}

/// The symbols of a Markdown or YAML file, or `None` for code.
pub(crate) fn symbols(language: Language, source: &[u8]) -> Option<Vec<SymbolSignature>> {
    let text = String::from_utf8_lossy(source);
    let lines: Vec<&str> = text.trim_start_matches('\u{feff}').lines().collect();
    let entries = match language {
        Language::Markdown => headings(&lines),
        Language::Yaml => keys(&lines),
        _ => return None,
    };
    let mut names: Vec<String> = Vec::with_capacity(entries.len());
    let mut out = Vec::with_capacity(entries.len());
    for entry in entries {
        // Parents come first, so theirs is already qualified.
        let qualified = match entry.parent {
            Some(parent) => format!("{}{SEPARATOR}{}", names[parent], entry.name),
            None => entry.name.clone(),
        };
        names.push(qualified.clone());
        let body = lines[entry.start..=entry.end].join("\n");
        let mut symbol = SymbolSignature::default()
            .signature_text(entry.signature.unwrap_or_else(|| entry.name.clone()))
            .signature_hash(hex::encode(&Sha256::digest(body.as_bytes())[..8]))
            .name(entry.name)
            .qualified_name(qualified)
            .kind(entry.kind)
            .start_line(entry.start + 1)
            .end_line(entry.end + 1);
        symbol.doc_summary = entry.doc;
        out.push(symbol);
    }
    Some(out)
}

// ── Markdown ──

/// ATX (`## Title`) and underlined headings, outside front matter and code fences.
fn headings(lines: &[&str]) -> Vec<Entry> {
    let mut found: Vec<Entry> = Vec::new();
    // Open sections, outermost first: (level, index in `found`).
    let mut open: Vec<(usize, usize)> = Vec::new();
    let mut fence: Option<(char, usize)> = None;
    let mut row = front_matter_end(lines);
    let first = row;
    while row < lines.len() {
        let line = lines[row];
        let mark = fence_mark(line);
        if let Some((char, length)) = fence {
            // A closing fence is at least as long and has nothing after it.
            if mark.is_some_and(|(c, n, rest)| c == char && n >= length && rest.is_empty()) {
                fence = None;
            }
            row += 1;
            continue;
        }
        if let Some((char, length, _)) = mark {
            fence = Some((char, length));
            row += 1;
            continue;
        }
        let heading = atx(line)
            .map(|(level, name)| (level, name, row))
            .or_else(|| {
                let level = underline(line)?;
                let above = row.checked_sub(1).filter(|above| *above >= first)?;
                let blank_before = above == first || lines[above - 1].trim().is_empty();
                (blank_before && is_paragraph(lines[above]))
                    .then(|| (level, lines[above].trim().to_string(), above))
            });
        if let Some((level, name, start)) = heading {
            let name = name.replace("**", "").replace('`', "");
            while let Some((_, index)) = open.pop_if(|(outer, _)| *outer >= level) {
                found[index].end = last_text_line(lines, found[index].start, start);
            }
            if !name.is_empty() {
                // The document's title would only lengthen every name under it.
                let parent = open.last().filter(|(outer, _)| *outer > 1).map(|(_, i)| *i);
                open.push((level, found.len()));
                found.push(Entry {
                    parent,
                    kind: "section",
                    name,
                    signature: None,
                    doc: None,
                    start,
                    end: start,
                });
            }
        }
        row += 1;
    }
    for (_, index) in open {
        found[index].end = last_text_line(lines, found[index].start, lines.len());
    }
    found
}

/// The first line after a leading `---` block, or 0 without one.
fn front_matter_end(lines: &[&str]) -> usize {
    if lines.first().is_none_or(|l| l.trim_end() != "---") {
        return 0;
    }
    let close = lines.iter().skip(1).position(|l| l.trim_end() == "---");
    close.map_or(0, |at| at + 2)
}

/// The fence character, its run length, and the text after it.
fn fence_mark(line: &str) -> Option<(char, usize, &str)> {
    let line = line.trim();
    let char = line.chars().next().filter(|c| matches!(c, '`' | '~'))?;
    let rest = line.trim_start_matches(char);
    let length = line.len() - rest.len();
    // "```x```" on one line is inline code.
    (length >= 3 && !(char == '`' && rest.contains('`'))).then_some((char, length, rest))
}

fn atx(line: &str) -> Option<(usize, String)> {
    let text = line.trim_start_matches(' ');
    let rest = text.trim_start_matches('#');
    let level = text.len() - rest.len();
    let spaced = rest.is_empty() || rest.starts_with([' ', '\t']);
    if line.len() - text.len() > 3 || !(1..=6).contains(&level) || !spaced {
        return None;
    }
    let title = rest.trim();
    let bare = title.trim_end_matches('#');
    // Closing hashes need a space before them: "C#" keeps its own.
    let title = if bare.is_empty() || bare.ends_with([' ', '\t']) {
        bare.trim_end()
    } else {
        title
    };
    Some((level, title.to_string()))
}

fn underline(line: &str) -> Option<usize> {
    let text = line.trim_end();
    let run = |c: char| text.len() >= 2 && text.chars().all(|x| x == c);
    if run('=') {
        Some(1)
    } else if run('-') {
        Some(2)
    } else {
        None
    }
}

fn is_paragraph(line: &str) -> bool {
    !line.trim().is_empty()
        && !line.starts_with([' ', '\t', '#', '>', '|', '-', '*', '+', '<', '`', '~'])
        && atx(line).is_none()
}

/// The last line with text in `start..next`.
fn last_text_line(lines: &[&str], start: usize, next: usize) -> usize {
    (start..next)
        .rev()
        .find(|row| !lines[*row].trim().is_empty())
        .unwrap_or(start)
}

// ── YAML ──

/// An open mapping key or sequence entry.
struct Frame {
    /// Twice the column, plus one for a dash: an entry nests under a key in
    /// its own column.
    depth: usize,
    /// Index of its symbol, when it has one.
    symbol: Option<usize>,
    /// Whether this is a sequence entry, or lies inside one.
    in_entry: bool,
    is_entry: bool,
}

/// Mapping keys, and sequence entries that carry an `id` or a `name`.
///
/// The other keys of an entry are the parts of one record, repeated for each,
/// so they give no symbols. Block-style YAML is read by its indentation: a key
/// with a value on its line has nothing nested below it, so block text and
/// multi-line values are skipped without parsing them.
fn keys(lines: &[&str]) -> Vec<Entry> {
    let mut found: Vec<Entry> = Vec::new();
    let mut open: Vec<Frame> = Vec::new();
    // Deeper lines than this continue a value.
    let mut value_depth: Option<usize> = None;
    let mut last = 0;
    for (row, line) in lines.iter().enumerate() {
        let mut text = line.trim_start_matches(' ');
        let mut column = line.len() - text.len();
        if text.trim().is_empty() {
            continue;
        }
        if value_depth.is_some_and(|depth| column * 2 > depth) {
            last = row;
            continue;
        }
        if text.starts_with('#') {
            continue;
        }
        value_depth = None;
        if column == 0 && (text.starts_with("---") || text.starts_with("...")) {
            close(&mut open, &mut found, 0, last);
            continue;
        }
        while let Some(rest) = dash(text) {
            close(&mut open, &mut found, column * 2 + 1, last);
            open.push(Frame {
                depth: column * 2 + 1,
                symbol: None,
                in_entry: true,
                is_entry: true,
            });
            let inner = rest.trim_start_matches(' ');
            value_depth = (!inner.is_empty()).then_some(column * 2 + 1);
            column += text.len() - inner.len();
            text = inner;
        }
        let Some((name, value)) = key_value(text) else {
            last = row;
            continue;
        };
        let depth = column * 2;
        close(&mut open, &mut found, depth, last);
        last = row;
        let (value, comment) = split_comment(value);
        let nested = value
            .split_whitespace()
            .all(|word| word.starts_with(['&', '!']));
        value_depth = (!nested).then_some(depth);

        let parent = open.iter().rev().find_map(|frame| frame.symbol);
        let around = open.last();
        if !around.is_some_and(|frame| frame.in_entry) {
            let signature = (!nested && !value.starts_with(['|', '>'])).then(|| {
                let whole = format!("{name}: {value}");
                whole.chars().take(MAX_SIGNATURE_CHARS).collect()
            });
            open.push(Frame {
                depth,
                symbol: Some(found.len()),
                in_entry: false,
                is_entry: false,
            });
            found.push(Entry {
                parent,
                kind: "key",
                name,
                signature,
                doc: comment,
                start: row,
                end: row,
            });
            continue;
        }
        let label = value.trim_matches(['"', '\'']);
        if let Some(entry) = open.last_mut()
            && entry.is_entry
            && entry.symbol.is_none()
            && matches!(name.as_str(), "id" | "name")
            && !nested
            && !label.is_empty()
            && !label.starts_with(['|', '>', '{', '['])
        {
            entry.symbol = Some(found.len());
            let dash_column = entry.depth / 2;
            // The label may not be the entry's first key.
            let start = (0..=row)
                .rev()
                .find(|r| {
                    let text = lines[*r].trim_start_matches(' ');
                    dash(text).is_some() && lines[*r].len() - text.len() <= dash_column
                })
                .unwrap_or(row);
            found.push(Entry {
                parent,
                kind: "entry",
                name: label.to_string(),
                signature: None,
                doc: comment,
                start,
                end: row,
            });
        }
        open.push(Frame {
            depth,
            symbol: None,
            in_entry: true,
            is_entry: false,
        });
    }
    close(&mut open, &mut found, 0, last);
    found
}

/// Closes every frame at `depth` or deeper; its text ended on line `last`.
fn close(open: &mut Vec<Frame>, found: &mut [Entry], depth: usize, last: usize) {
    while let Some(frame) = open.pop_if(|frame| frame.depth >= depth) {
        if let Some(symbol) = frame.symbol {
            found[symbol].end = last.max(found[symbol].start);
        }
    }
}

/// What follows a sequence dash.
fn dash(text: &str) -> Option<&str> {
    let rest = text.strip_prefix('-')?;
    (rest.is_empty() || rest.starts_with(' ')).then_some(rest)
}

/// `key: value`, with quotes taken off the key.
fn key_value(text: &str) -> Option<(String, &str)> {
    let quote = text.chars().next().filter(|c| matches!(c, '"' | '\''));
    let (name, rest) = if let Some(quote) = quote {
        let (name, rest) = text[1..].split_once(quote)?;
        (name, rest.trim_start().strip_prefix(':')?)
    } else if text.starts_with(['{', '[', '?', '|', '>', '%']) {
        return None;
    } else {
        let at = text.match_indices(':').map(|(at, _)| at).find(|at| {
            let rest = &text[at + 1..];
            rest.is_empty() || rest.starts_with([' ', '\t'])
        })?;
        (text[..at].trim_end(), &text[at + 1..])
    };
    if name.is_empty() || !(rest.is_empty() || rest.starts_with([' ', '\t'])) {
        return None;
    }
    Some((name.to_string(), rest.trim()))
}

/// A value without its trailing comment, and the comment.
fn split_comment(value: &str) -> (&str, Option<String>) {
    let quoted = value
        .chars()
        .next()
        .filter(|c| matches!(c, '"' | '\''))
        .map_or(0, |quote| {
            value[1..].find(quote).map_or(value.len(), |end| end + 2)
        });
    let at = if value.starts_with('#') {
        Some(0)
    } else {
        value[quoted..].find(" #").map(|at| at + quoted)
    };
    at.map_or((value, None), |at| {
        let comment = value[at..].trim_start().trim_start_matches('#').trim();
        (
            value[..at].trim_end(),
            Some(comment.to_string()).filter(|c| !c.is_empty()),
        )
    })
}

#[cfg(test)]
mod tests {
    use pretty_assertions::assert_eq;

    use super::*;

    fn rows(language: Language, source: &str) -> Vec<(String, &'static str, usize, usize)> {
        symbols(language, source.as_bytes())
            .unwrap()
            .into_iter()
            .map(|s| {
                let kind = match s.kind.as_str() {
                    "section" => "section",
                    "key" => "key",
                    _ => "entry",
                };
                assert!(!s.is_public);
                (s.qualified_name, kind, s.start_line, s.end_line)
            })
            .collect()
    }

    fn row(
        name: &str,
        kind: &'static str,
        start: usize,
        end: usize,
    ) -> (String, &'static str, usize, usize) {
        (name.to_string(), kind, start, end)
    }

    #[test]
    fn headings_nest_and_skip_fences_and_front_matter() {
        let source = "---\nname: x\n---\n# Plan\nIntro.\n\n## Parts\n\n### Part 1: `Wall` #\nBuild.\n```sh\n# not a heading\n```\n\n### C#\n#hashtag\n- item\n---\n## Chain\n\nSetext title\n===\nEnd.\n\n";
        assert_eq!(
            rows(Language::Markdown, source),
            vec![
                row("Plan", "section", 4, 19),
                row("Parts", "section", 7, 18),
                row("Parts > Part 1: Wall", "section", 9, 13),
                row("Parts > C#", "section", 15, 18),
                row("Chain", "section", 19, 19),
                row("Setext title", "section", 21, 23),
            ]
        );
    }

    #[test]
    fn yaml_keys_and_labelled_entries() {
        let source = "# Header\ndomain:\n  version: \"1.0\" # draft\n  scope: >-\n    Text with key: value\n    # and a hash\n  rules:\n  - id: W-R01 # Governance\n    statement: >-\n      - id: nope\n    steps:\n      - name: first\n        run: a\n  - statement: later\n    id: 'W-R02'\n  -\n    id: W-R03\n  - plain: only\n  url: http://x\n  flow: {a: 1,\n    b: 2}\n\n# Tail\nother: &anchor\n  deep: 1\n";
        assert_eq!(
            rows(Language::Yaml, source),
            vec![
                row("domain", "key", 2, 21),
                row("domain > version", "key", 3, 3),
                row("domain > scope", "key", 4, 6),
                row("domain > rules", "key", 7, 18),
                row("domain > rules > W-R01", "entry", 8, 13),
                row("domain > rules > W-R01 > first", "entry", 12, 13),
                row("domain > rules > W-R02", "entry", 14, 15),
                row("domain > rules > W-R03", "entry", 16, 17),
                row("domain > url", "key", 19, 19),
                row("domain > flow", "key", 20, 21),
                row("other", "key", 24, 25),
                row("other > deep", "key", 25, 25),
            ]
        );
        let all = symbols(Language::Yaml, source.as_bytes()).unwrap();
        assert_eq!(all[1].signature_text, "version: \"1.0\"");
        assert_eq!(all[4].doc_summary.as_deref(), Some("Governance"));
        assert_eq!(all[8].signature_text, "url: http://x");
    }

    #[test]
    fn a_section_hash_follows_its_own_text() {
        let hash = |source: &str, at: usize| {
            symbols(Language::Markdown, source.as_bytes()).unwrap()[at]
                .signature_hash
                .clone()
        };
        let before = "## A\none\n\n## B\ntwo\n";
        let after = "## A\none more\n\n## B\ntwo\n";
        assert_ne!(hash(before, 0), hash(after, 0));
        assert_eq!(hash(before, 1), hash(after, 1));
        assert_eq!(hash(before, 0).len(), 16);
    }

    #[test]
    fn odd_input_never_panics() {
        let odd = [
            "",
            "\n",
            "---",
            "- ",
            "-",
            "- - - a: 1",
            ":",
            "\"",
            "'a",
            "é: ñ\n  - ü: ö",
            "\t- a: b",
            "```",
            "#",
            "===",
            "a\n===",
            "\u{feff}# T",
            "- id:\n  - id: x",
            "\r\n# A\r\n",
        ];
        for source in odd {
            for language in [Language::Markdown, Language::Yaml] {
                symbols(language, source.as_bytes()).unwrap();
            }
        }
        symbols(Language::Yaml, b"\xff\xfe: 1").unwrap();
    }
}
