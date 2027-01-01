use std::collections::HashMap;

use anyhow::{Context, Result};

use super::model::GraphData;

/// First four bytes of every binary graph reply.
const MAGIC: [u8; 4] = *b"NGVB";
/// Version of the binary graph format; the page refuses any other.
pub const FORMAT_VERSION: u32 = 1;
/// Number of 32-bit words in the header.
const HEADER_WORDS: usize = 12;
/// Position of the checksum word in the header.
const CHECKSUM_WORD: usize = 3;

/// Distinct strings in first-seen order, each with its index.
#[derive(Default)]
struct Interner<'a> {
    strings: Vec<&'a str>,
    index: HashMap<&'a str, u32>,
}

impl<'a> Interner<'a> {
    /// Returns the index of `text`, adding it when new.
    fn intern(&mut self, text: &'a str) -> u32 {
        if let Some(&i) = self.index.get(text) {
            return i;
        }
        let i = self.strings.len() as u32;
        self.strings.push(text);
        self.index.insert(text, i);
        i
    }
}

/// Appends one little-endian word.
fn put(out: &mut Vec<u8>, word: u32) {
    out.extend_from_slice(&word.to_le_bytes());
}

/// Appends the UTF-16 length of each string.
fn put_lengths<'a>(out: &mut Vec<u8>, strings: impl Iterator<Item = &'a str>) {
    for s in strings {
        put(out, s.encode_utf16().count() as u32);
    }
}

/// Appends the strings as one UTF-8 run padded to a whole word, and returns its unpadded length.
fn put_text<'a>(out: &mut Vec<u8>, strings: impl Iterator<Item = &'a str>) -> Result<u32> {
    let start = out.len();
    for s in strings {
        out.extend_from_slice(s.as_bytes());
    }
    let len = out.len() - start;
    out.resize(start + len.next_multiple_of(4), 0);
    u32::try_from(len).context("graph text is too large for the binary format")
}

/// Hashes every word of the message except the checksum word itself.
fn checksum(message: &[u8]) -> u32 {
    message
        .as_chunks::<4>()
        .0
        .iter()
        .enumerate()
        .filter(|(i, _)| *i != CHECKSUM_WORD)
        .fold(0x811C_9DC5, |hash, (_, b)| {
            (hash ^ u32::from_le_bytes(*b)).wrapping_mul(0x0100_0193)
        })
}

/// Encodes the graph, without node properties, as the `?format=binary` reply.
pub fn encode(graph: &GraphData, dimensions: u8) -> Result<Vec<u8>> {
    let (nodes, links, ends) = (&graph.nodes, &graph.links, graph.edge_pairs());
    let axes = if dimensions == 3 { 3 } else { 2 };

    let mut kinds = Interner::default();
    let labels: Vec<u32> = nodes.iter().map(|n| kinds.intern(&n.label)).collect();
    let groups: Vec<u32> = nodes.iter().map(|n| kinds.intern(&n.group)).collect();
    let types: Vec<u32> = links.iter().map(|l| kinds.intern(&l.rel)).collect();

    let text: usize = nodes.iter().map(|n| n.id.len() + n.name.len()).sum();
    let words = HEADER_WORDS + nodes.len() * (axes + 5) + links.len() * 3 + kinds.strings.len();
    let mut out = Vec::with_capacity(words * 4 + text + 1024);
    out.resize(HEADER_WORDS * 4, 0);

    for n in nodes {
        for axis in &[n.x, n.y, n.z][..axes] {
            out.extend_from_slice(&axis.to_le_bytes());
        }
    }
    nodes.iter().for_each(|n| put(&mut out, n.deg));
    labels.iter().for_each(|&i| put(&mut out, i));
    groups.iter().for_each(|&i| put(&mut out, i));
    for &(source, target) in ends {
        put(&mut out, source);
        put(&mut out, target);
    }
    types.iter().for_each(|&i| put(&mut out, i));

    put_lengths(&mut out, nodes.iter().map(|n| n.id.as_str()));
    put_lengths(&mut out, nodes.iter().map(|n| n.name.as_str()));
    put_lengths(&mut out, kinds.strings.iter().copied());
    let id_bytes = put_text(&mut out, nodes.iter().map(|n| n.id.as_str()))?;
    let name_bytes = put_text(&mut out, nodes.iter().map(|n| n.name.as_str()))?;
    let kind_bytes = put_text(&mut out, kinds.strings.iter().copied())?;

    let total = u32::try_from(out.len()).context("graph is too large for the binary format")?;
    let header = [
        u32::from_le_bytes(MAGIC),
        FORMAT_VERSION,
        total,
        0,
        nodes.len() as u32,
        links.len() as u32,
        axes as u32,
        kinds.strings.len() as u32,
        id_bytes,
        name_bytes,
        kind_bytes,
        0,
    ];
    for (slot, word) in out.as_chunks_mut::<4>().0.iter_mut().zip(header) {
        *slot = word.to_le_bytes();
    }
    let sum = checksum(&out);
    out[CHECKSUM_WORD * 4..(CHECKSUM_WORD + 1) * 4].copy_from_slice(&sum.to_le_bytes());
    Ok(out)
}
