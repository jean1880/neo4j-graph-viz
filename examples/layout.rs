use std::error::Error;
use std::fs::read_to_string;
use std::time::Instant;

use neo4j_graph_viz::graph::{fixture, FetchOptions};
use neo4j_graph_viz::layout::{arrange, LayoutOptions};

/// Returns the seconds all threads of this process have spent on a processor.
fn processor_seconds() -> Result<f64, Box<dyn Error>> {
    let stat = read_to_string("/proc/self/stat")?;
    let fields: Vec<&str> = stat
        .rsplit(") ")
        .next()
        .unwrap_or("")
        .split_whitespace()
        .collect();
    let ticks: u64 = fields
        .get(11..13)
        .ok_or("/proc/self/stat is too short")?
        .iter()
        .map(|field| field.parse::<u64>())
        .sum::<Result<_, _>>()?;
    Ok(ticks as f64 / 100.0)
}

/// Hashes the exact bits of all coordinates.
fn fingerprint(positions: &[[f32; 3]]) -> u32 {
    positions.iter().flatten().fold(0x811C_9DC5, |hash, c| {
        (hash ^ c.to_bits()).wrapping_mul(0x0100_0193)
    })
}

/// Lays out the synthetic graph once and prints what it took.
fn main() -> Result<(), Box<dyn Error>> {
    let sizes: Vec<usize> = std::env::args()
        .skip(1)
        .filter(|arg| !arg.starts_with("--"))
        .map(|arg| arg.parse())
        .collect::<Result<_, _>>()?;
    let size = |at: usize, otherwise: usize| sizes.get(at).copied().unwrap_or(otherwise);
    let (nodes, links, iterations) = (size(0, 60_000), size(1, 3), size(2, 300));
    let dimensions = if size(3, 2) == 3 { 3 } else { 2 };

    let graph = fixture(nodes, links, 42, &FetchOptions::default());
    let ids: Vec<&str> = graph.nodes.iter().map(|node| node.id.as_str()).collect();
    let options = LayoutOptions {
        iterations,
        ..LayoutOptions::default()
    };
    let load = read_to_string("/proc/loadavg")?;
    let busy = processor_seconds()?;
    let started = Instant::now();
    let arranged = arrange(&ids, graph.edge_pairs(), &options, dimensions, None);
    let wall = started.elapsed().as_secs_f64();
    println!(
        "{nodes} nodes, {} links, {dimensions}D, {iterations} iterations: {wall:.2} s, {:.1} s of processor time, load before {}, fingerprint {:08x}",
        graph.edge_pairs().len(),
        processor_seconds()? - busy,
        load.split(" ").next().unwrap_or("?"),
        fingerprint(&arranged.positions),
    );
    Ok(())
}
