//! Force-directed layout, computed server-side.
//!
//! The browser used to run this simulation itself, on the main thread, on every page load: at
//! 25k nodes that meant ~8 fps for the fifteen seconds it took to cool, in every tab, every
//! time. Here it runs once per cache fill, natively, across every core — and the client renders
//! an already-settled graph.
//!
//! The algorithm is Fruchterman–Reingold with a Barnes–Hut quadtree for the repulsive term,
//! which is what takes it from O(n²) to O(n log n) — the difference between tractable and not at
//! this size.
//!
//! **Determinism is a requirement, not a nicety.** The same graph must always lay out the same
//! way, or a refresh reshuffles the map and destroys the spatial memory that makes it useful.
//! That constrains the parallelism: every tick is a *gather* (each node computes its own force
//! by reading shared state) rather than a *scatter* (nodes accumulating into each other), so no
//! result depends on thread scheduling or float-accumulation order.

use std::sync::atomic::{AtomicU32, Ordering::Relaxed};

use rayon::prelude::*;
use serde::{Deserialize, Serialize};

/// Layout tuning. All of it is env-driven at the call site so a different graph shape can be
/// dialled in without a rebuild.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct LayoutOptions {
    /// Simulation ticks. More is tighter and slower; quality plateaus well before 1000.
    pub iterations: usize,
    /// Barnes–Hut opening angle. 0 is exact O(n²); higher is faster and coarser. 0.9 is a
    /// standard quality/speed compromise.
    pub theta: f32,
    /// Edge length scale. Larger spreads the graph out.
    pub scale: f32,
    /// Pull toward the origin, which is the only thing keeping disconnected components from
    /// drifting apart forever — a real graph is rarely one connected component.
    pub gravity: f32,
    /// Seeds the initial positions. Fixed by default so layouts reproduce exactly.
    pub seed: u64,
}

impl Default for LayoutOptions {
    fn default() -> Self {
        Self {
            iterations: 300,
            theta: 0.9,
            scale: 1.0,
            gravity: 0.02,
            seed: 1,
        }
    }
}

/// Same xorshift64* as the fixture generator: deterministic, and no dependency for what is
/// only ever used to jitter starting positions.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    /// Uniform in `-1.0..1.0`.
    fn signed_unit(&mut self) -> f32 {
        (self.next() >> 11) as f32 / (1u64 << 52) as f32 * 2.0 - 1.0
    }

    /// Returns a number between -1 and 1 that is as often below zero as above.
    fn balanced(&mut self) -> f32 {
        (self.next() >> 11) as f32 / (1u64 << 53) as f32 * 2.0 - 1.0
    }
}

/// Compressed sparse row adjacency. Built once and reused across every tick, so the attractive
/// term is a contiguous read per node rather than a scan of the whole edge list.
struct Csr {
    offsets: Vec<u32>,
    neighbours: Vec<u32>,
}

impl Csr {
    fn build(n: usize, edges: &[(u32, u32)]) -> Self {
        let mut degree = vec![0u32; n];
        for &(s, t) in edges {
            if (s as usize) < n && (t as usize) < n && s != t {
                degree[s as usize] += 1;
                degree[t as usize] += 1;
            }
        }
        let mut offsets = Vec::with_capacity(n + 1);
        let mut running = 0u32;
        for d in &degree {
            offsets.push(running);
            running += d;
        }
        offsets.push(running);

        let mut cursor = offsets.clone();
        let mut neighbours = vec![0u32; running as usize];
        for &(s, t) in edges {
            if (s as usize) < n && (t as usize) < n && s != t {
                neighbours[cursor[s as usize] as usize] = t;
                cursor[s as usize] += 1;
                neighbours[cursor[t as usize] as usize] = s;
                cursor[t as usize] += 1;
            }
        }
        Self {
            offsets,
            neighbours,
        }
    }

    #[inline]
    fn of(&self, i: usize) -> &[u32] {
        let lo = self.offsets[i] as usize;
        let hi = self.offsets[i + 1] as usize;
        &self.neighbours[lo..hi]
    }
}

mod steady;
mod store;
mod tree;

pub use steady::{arrange, Arranged, Kept, Spot};
pub use store::{rest_after, Layouts};

use tree::Tree;

pub const SEED_STEP: u64 = 2;

/// Returns the ideal link length for a graph of this many nodes.
fn spacing(n: usize, scale: f32, dimensions: u8) -> f32 {
    if dimensions == 3 {
        (1_000_000_000.0f32 * scale.powi(3) / n as f32).cbrt()
    } else {
        (1_000_000.0f32 * scale * scale / n as f32).sqrt()
    }
}

/// Lays the graph out in a plane, one position per node; links to nodes that do not exist are ignored.
pub fn compute(n: usize, edges: &[(u32, u32)], opts: &LayoutOptions) -> Vec<[f32; 2]> {
    let k = spacing(n, opts.scale, 2);
    settle(n, edges, opts, k, k * (n as f32).sqrt() * 0.5)
}

/// Lays the graph out in a volume, one position per node; links to nodes that do not exist are ignored.
pub fn compute_3d(n: usize, edges: &[(u32, u32)], opts: &LayoutOptions) -> Vec<[f32; 3]> {
    let k = spacing(n, opts.scale, 3);
    settle(n, edges, opts, k, k * (n as f32).cbrt() * 0.5)
}

/// Moves the nodes from seeded places within `radius` until the forces on them have cooled down.
fn settle<const D: usize>(
    n: usize,
    edges: &[(u32, u32)],
    opts: &LayoutOptions,
    k: f32,
    radius: f32,
) -> Vec<[f32; D]> {
    if n < 2 {
        return vec![[0.0; D]; n];
    }
    let csr = Csr::build(n, edges);
    let mut rng = Rng(opts.seed | 1);
    let mut pos: Vec<[f32; D]> = (0..n)
        .map(|_| std::array::from_fn(|_| rng.signed_unit() * radius))
        .collect();
    let next: Vec<[AtomicU32; D]> = (0..n)
        .map(|_| std::array::from_fn(|_| AtomicU32::new(0)))
        .collect();

    let mut tree = Tree::new();
    let mut temp = radius * 0.1;
    let cooling = temp / (opts.iterations.max(1) as f32);
    for _ in 0..opts.iterations {
        tree.grow(&pos);
        tree.order().par_iter().for_each(|&i| {
            let moved = step(i as usize, &pos, &tree, &csr, opts, k, temp);
            for (place, c) in next[i as usize].iter().zip(moved) {
                place.store(c.to_bits(), Relaxed);
            }
        });
        pos.par_iter_mut().zip(&next).for_each(|(at, moved)| {
            *at = std::array::from_fn(|axis| f32::from_bits(moved[axis].load(Relaxed)));
        });
        temp = (temp - cooling).max(0.0);
    }
    pos
}

/// Returns where the forces on one node take it, at most `temp` away.
fn step<const D: usize>(
    i: usize,
    pos: &[[f32; D]],
    tree: &Tree<D>,
    csr: &Csr,
    opts: &LayoutOptions,
    k: f32,
    temp: f32,
) -> [f32; D] {
    let at = pos[i];
    let mut force = tree.repulsion(at, k * k, opts.theta);
    for &j in csr.of(i) {
        let other = pos[j as usize];
        let apart: [f32; D] = std::array::from_fn(|axis| at[axis] - other[axis]);
        let dist2 = apart.iter().fold(0.0, |sum, c| sum + c * c);
        if dist2 > 1e-9 {
            let dist = dist2.sqrt();
            let pull = dist2 / k;
            for axis in 0..D {
                force[axis] -= apart[axis] / dist * pull;
            }
        }
    }
    for axis in 0..D {
        force[axis] -= at[axis] * opts.gravity * k;
    }
    let size = force.iter().fold(0.0, |sum, c| sum + c * c).sqrt();
    if size > 1e-9 {
        let share = size.min(temp) / size;
        std::array::from_fn(|axis| at[axis] + force[axis] * share)
    } else {
        at
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opts(iterations: usize) -> LayoutOptions {
        LayoutOptions {
            iterations,
            ..LayoutOptions::default()
        }
    }

    /// A refresh must not reshuffle the map — the user's spatial memory of where things are is
    /// most of what makes a persistent graph view useful.
    #[test]
    fn layout_is_deterministic() {
        let edges: Vec<(u32, u32)> = (1..60).map(|i| (i, i / 2)).collect();
        let a = compute(60, &edges, &opts(40));
        let b = compute(60, &edges, &opts(40));
        assert_eq!(a, b);

        // ...but the seed must actually do something, or "deterministic" just means "constant".
        let c = compute(
            60,
            &edges,
            &LayoutOptions {
                iterations: 40,
                seed: 12345,
                ..LayoutOptions::default()
            },
        );
        assert_ne!(a, c);
    }

    /// Hashes the exact bits of all coordinates.
    fn fingerprint<const D: usize>(positions: &[[f32; D]]) -> u32 {
        positions.iter().flatten().fold(0x811C_9DC5, |hash, c| {
            (hash ^ c.to_bits()).wrapping_mul(0x0100_0193)
        })
    }

    #[test]
    fn a_first_layout_never_changes() {
        let edges: Vec<(u32, u32)> = (1..1000).map(|i| (i, i / 3)).collect();
        let flat = compute(1000, &edges, &opts(60));
        let deep = compute_3d(1000, &edges, &opts(60));
        assert_eq!(fingerprint(&flat), 53_487_915);
        assert_eq!(fingerprint(&deep), 3_132_902_686);
    }

    #[test]
    fn layout_separates_connected_nodes_and_stays_finite() {
        let edges: Vec<(u32, u32)> = (1..200).map(|i| (i, i / 2)).collect();
        let pos = compute(200, &edges, &opts(120));
        assert_eq!(pos.len(), 200);
        for p in &pos {
            assert!(
                p[0].is_finite() && p[1].is_finite(),
                "non-finite position {p:?}"
            );
        }
        // No two connected nodes should have collapsed onto each other.
        for &(s, t) in &edges {
            let a = pos[s as usize];
            let b = pos[t as usize];
            let d = ((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2)).sqrt();
            assert!(d > 1.0, "nodes {s} and {t} collapsed (distance {d})");
        }
        // The graph must actually occupy space rather than converging to a point.
        let span_x = pos.iter().map(|p| p[0]).fold(f32::MIN, f32::max)
            - pos.iter().map(|p| p[0]).fold(f32::MAX, f32::min);
        assert!(span_x > 10.0, "layout collapsed: x span {span_x}");
    }

    #[test]
    fn layout_tolerates_degenerate_input() {
        assert!(compute(0, &[], &opts(10)).is_empty());
        assert_eq!(compute(1, &[], &opts(10)), vec![[0.0, 0.0]]);
        // No edges at all — pure repulsion plus gravity must still terminate and stay finite.
        let pos = compute(50, &[], &opts(20));
        assert!(pos.iter().all(|p| p[0].is_finite() && p[1].is_finite()));
        // Self-loops and out-of-range endpoints are ignored, not fatal.
        let pos = compute(10, &[(0, 0), (99, 1), (1, 2)], &opts(20));
        assert_eq!(pos.len(), 10);
        assert!(pos.iter().all(|p| p[0].is_finite() && p[1].is_finite()));
    }

    #[test]
    fn layout_3d_is_deterministic_and_uses_all_three_axes() {
        let edges: Vec<(u32, u32)> = (1..200).map(|i| (i, i / 2)).collect();
        let a = compute_3d(200, &edges, &opts(60));
        let b = compute_3d(200, &edges, &opts(60));
        assert_eq!(a, b, "same seed must produce the same 3D layout");
        assert_eq!(a.len(), 200);
        assert!(a.iter().all(|p| p.iter().all(|v| v.is_finite())));

        // Every axis must actually be used — a 3D layout that collapses onto a plane is just a
        // slower 2D one, and the failure would be invisible from the numbers alone.
        for axis in 0..3 {
            let lo = a.iter().map(|p| p[axis]).fold(f32::MAX, f32::min);
            let hi = a.iter().map(|p| p[axis]).fold(f32::MIN, f32::max);
            assert!(hi - lo > 10.0, "axis {axis} collapsed (span {})", hi - lo);
        }
    }

    #[test]
    fn layout_3d_tolerates_degenerate_input() {
        assert!(compute_3d(0, &[], &opts(10)).is_empty());
        assert_eq!(compute_3d(1, &[], &opts(10)), vec![[0.0, 0.0, 0.0]]);
        let pos = compute_3d(40, &[(0, 0), (99, 1), (1, 2)], &opts(20));
        assert_eq!(pos.len(), 40);
        assert!(pos.iter().all(|p| p.iter().all(|v| v.is_finite())));
    }

    /// Lays a large graph out with this many threads and hashes the result in 2D and 3D.
    fn fingerprints(threads: usize) -> [u32; 2] {
        let edges: Vec<(u32, u32)> = (1..70_000).map(|i| (i, i / 3)).collect();
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .build()
            .unwrap();
        pool.install(|| {
            [
                fingerprint(&compute(70_000, &edges, &opts(8))),
                fingerprint(&compute_3d(70_000, &edges, &opts(4))),
            ]
        })
    }

    #[test]
    fn the_number_of_threads_changes_nothing() {
        for threads in [1, 4, 16, 16] {
            assert_eq!(
                fingerprints(threads),
                [2_422_793_204, 326_954_618],
                "{threads} threads"
            );
        }
    }
}
