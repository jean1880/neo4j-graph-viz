use std::collections::{HashMap, HashSet};

use rayon::prelude::*;
use serde::{Deserialize, Serialize};

use super::octree::OctTree;
use super::quadtree::QuadTree;
use super::{compute, compute_3d, spacing, Csr, LayoutOptions, Rng};

const PLACED_LIMIT: f32 = 0.25;
const REMAINING_LIMIT: f32 = 0.5;
const PULL_LIMIT: f32 = 1.2;
const PLACE_TICKS: usize = 100;
const PLACE_STEP: f32 = 2.0;
const ROOM: f32 = 2.0;

/// Where one node was put, and whether it was placed between nodes that were already there.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Spot {
    pub at: [f32; 3],
    pub placed: bool,
}

/// A finished layout by node id, with what is needed to add to it later.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Kept {
    pub seed: u64,
    pub spacing: f32,
    pub pull: f32,
    pub whole: usize,
    pub spots: HashMap<String, Spot>,
}

/// Positions in node order, and whether they come from a whole new layout.
pub struct Arranged {
    pub positions: Vec<[f32; 3]>,
    pub whole: bool,
    pub kept: Kept,
}

/// A tree that sums up the repulsion of all bodies on one place.
trait Tree<const D: usize>: Sync {
    fn grow(pos: &[[f32; D]]) -> Self;
    fn push(&self, at: [f32; D], k2: f32, theta: f32, stack: &mut Vec<u32>) -> [f32; D];
}

impl Tree<2> for QuadTree {
    fn grow(pos: &[[f32; 2]]) -> Self {
        Self::build(pos)
    }

    fn push(&self, [x, y]: [f32; 2], k2: f32, theta: f32, stack: &mut Vec<u32>) -> [f32; 2] {
        self.repulsion(x, y, k2, theta, stack)
    }
}

impl Tree<3> for OctTree {
    fn grow(pos: &[[f32; 3]]) -> Self {
        Self::build(pos)
    }

    fn push(&self, [x, y, z]: [f32; 3], k2: f32, theta: f32, stack: &mut Vec<u32>) -> [f32; 3] {
        self.repulsion(x, y, z, k2, theta, stack)
    }
}

/// Lays the graph out, leaving the nodes of `previous` where they were unless too much has changed.
pub fn arrange(
    ids: &[&str],
    edges: &[(u32, u32)],
    opts: &LayoutOptions,
    dimensions: u8,
    previous: Option<&Kept>,
) -> Arranged {
    if let Some(kept) = previous {
        if let Some(arranged) = extend(ids, edges, opts, dimensions, kept) {
            return arranged;
        }
    }
    let opts = LayoutOptions {
        seed: previous.map_or(opts.seed, |kept| kept.seed),
        ..*opts
    };
    let n = ids.len();
    let positions: Vec<[f32; 3]> = if dimensions == 3 {
        compute_3d(n, edges, &opts)
    } else {
        flat(compute(n, edges, &opts))
    };
    let kept = Kept {
        seed: opts.seed,
        spacing: spacing(n, opts.scale, dimensions),
        pull: pull(&positions, edges),
        whole: n,
        spots: spots(ids, &positions, |_| false),
    };
    Arranged {
        positions,
        whole: true,
        kept,
    }
}

/// Adds the new nodes to a kept layout, or returns nothing when that would make a bad one.
fn extend(
    ids: &[&str],
    edges: &[(u32, u32)],
    opts: &LayoutOptions,
    dimensions: u8,
    kept: &Kept,
) -> Option<Arranged> {
    let mut taken = HashSet::with_capacity(ids.len());
    let known: Vec<Option<[f32; 3]>> = ids
        .iter()
        .map(|id| {
            let at = kept.spots.get(*id)?.at;
            taken.insert(at.map(f32::to_bits)).then_some(at)
        })
        .collect();
    let placed = |i: usize| known[i].is_none() || kept.spots.get(ids[i]).is_none_or(|s| s.placed);
    let added = (0..ids.len()).filter(|&i| placed(i)).count();
    let remaining = ids.len() - added;
    if remaining == 0
        || added as f32 > PLACED_LIMIT * ids.len() as f32
        || (remaining as f32) < REMAINING_LIMIT * kept.whole as f32
    {
        return None;
    }

    let positions = if dimensions == 3 {
        place::<3, OctTree>(&known, edges, kept.spacing, opts)
    } else {
        let known: Vec<_> = known.iter().map(|p| p.map(|[x, y, _]| [x, y])).collect();
        flat(place::<2, QuadTree>(&known, edges, kept.spacing, opts))
    };
    if pull(&positions, edges) > PULL_LIMIT * kept.pull + kept.spacing {
        return None;
    }
    let kept = Kept {
        seed: kept.seed,
        spacing: kept.spacing,
        pull: kept.pull,
        whole: kept.whole,
        spots: spots(ids, &positions, placed),
    };
    Some(Arranged {
        positions,
        whole: false,
        kept,
    })
}

/// Returns flat positions with a depth of zero.
fn flat(positions: Vec<[f32; 2]>) -> Vec<[f32; 3]> {
    positions.into_iter().map(|[x, y]| [x, y, 0.0]).collect()
}

/// Returns the spot of every node by its id.
fn spots(
    ids: &[&str],
    positions: &[[f32; 3]],
    placed: impl Fn(usize) -> bool,
) -> HashMap<String, Spot> {
    ids.iter()
        .zip(positions)
        .enumerate()
        .map(|(i, (id, &at))| {
            let placed = placed(i);
            (id.to_string(), Spot { at, placed })
        })
        .collect()
}

/// Returns the length of all links together, per node.
fn pull(positions: &[[f32; 3]], edges: &[(u32, u32)]) -> f32 {
    let total: f64 = edges
        .iter()
        .filter_map(|&(s, t)| {
            let (a, b) = (positions.get(s as usize)?, positions.get(t as usize)?);
            Some(f64::from(length(minus(*a, *b))))
        })
        .sum();
    (total / positions.len().max(1) as f64) as f32
}

/// Returns `a - b`.
fn minus<const D: usize>(a: [f32; D], b: [f32; D]) -> [f32; D] {
    std::array::from_fn(|axis| a[axis] - b[axis])
}

/// Returns the length of a vector.
fn length<const D: usize>(v: [f32; D]) -> f32 {
    v.iter().map(|c| c * c).sum::<f32>().sqrt()
}

/// Returns a random offset of at most one `k` along each axis.
fn jitter<const D: usize>(rng: &mut Rng, k: f32) -> [f32; D] {
    std::array::from_fn(|_| rng.balanced() * k)
}

/// Returns the middle of the known positions and how far they reach from it.
fn extent<const D: usize>(known: &[Option<[f32; D]>]) -> ([f32; D], f32) {
    let there: Vec<[f32; D]> = known.iter().flatten().copied().collect();
    let middle: [f32; D] = std::array::from_fn(|axis| {
        there.iter().map(|p| p[axis]).sum::<f32>() / there.len().max(1) as f32
    });
    let rim = there
        .iter()
        .map(|p| length(minus(*p, middle)))
        .fold(0.0, f32::max);
    (middle, rim)
}

/// Finds places for the nodes without one and leaves the others untouched.
fn place<const D: usize, T: Tree<D>>(
    known: &[Option<[f32; D]>],
    edges: &[(u32, u32)],
    k: f32,
    opts: &LayoutOptions,
) -> Vec<[f32; D]> {
    let new: Vec<usize> = (0..known.len()).filter(|&i| known[i].is_none()).collect();
    if new.is_empty() {
        return known.iter().flatten().copied().collect();
    }
    let csr = Csr::build(known.len(), edges);
    let (middle, rim) = extent(known);
    let mut pos = guess(known, &new, &csr, k, (middle, rim), opts.seed);
    let farthest = rim + ROOM * k * (new.len() as f32).sqrt();

    let ticks = opts.iterations.min(PLACE_TICKS);
    for tick in 0..ticks {
        let step = PLACE_STEP * k * (ticks - tick) as f32 / ticks as f32;
        let tree = T::grow(&pos);
        let moved: Vec<[f32; D]> = new
            .par_iter()
            .map_init(
                || Vec::with_capacity(64),
                |stack, &i| {
                    let at = pos[i];
                    let mut force = tree.push(at, k * k, opts.theta, stack);
                    for &j in csr.of(i) {
                        let apart = minus(at, pos[j as usize]);
                        let pull = length(apart) / k;
                        for axis in 0..D {
                            force[axis] -= apart[axis] * pull;
                        }
                    }
                    for axis in 0..D {
                        force[axis] -= at[axis] * opts.gravity * k;
                    }
                    let size = length(force);
                    if size <= 1e-9 || !size.is_finite() {
                        return at;
                    }
                    let share = size.min(step) / size;
                    let next = std::array::from_fn(|axis| at[axis] + force[axis] * share);
                    let out = minus(next, middle);
                    let back = (farthest / length(out).max(1e-9)).min(1.0);
                    std::array::from_fn(|axis| middle[axis] + out[axis] * back)
                },
            )
            .collect();
        for (&i, at) in new.iter().zip(moved) {
            pos[i] = at;
        }
    }
    pos
}

/// Puts each new node among its neighbours, and groups without any known neighbour at the rim.
fn guess<const D: usize>(
    known: &[Option<[f32; D]>],
    new: &[usize],
    csr: &Csr,
    k: f32,
    (middle, rim): ([f32; D], f32),
    seed: u64,
) -> Vec<[f32; D]> {
    let mut pos = known.to_vec();
    let mut rng = Rng(seed | 1);

    let mut wave: Vec<usize> = new.to_vec();
    wave.retain(|&i| csr.of(i).iter().any(|&j| pos[j as usize].is_some()));
    let mut waiting = new.iter();
    loop {
        while !wave.is_empty() {
            let found: Vec<[f32; D]> = wave
                .iter()
                .map(|&i| {
                    let near: Vec<[f32; D]> =
                        csr.of(i).iter().filter_map(|&j| pos[j as usize]).collect();
                    let offset = jitter::<D>(&mut rng, k);
                    std::array::from_fn(|axis| {
                        let sum: f32 = near.iter().map(|p| p[axis]).sum();
                        sum / near.len().max(1) as f32 + offset[axis]
                    })
                })
                .collect();
            for (&i, at) in wave.iter().zip(found) {
                pos[i] = Some(at);
            }
            let mut next: Vec<usize> = wave
                .iter()
                .flat_map(|&i| csr.of(i))
                .map(|&j| j as usize)
                .filter(|&j| pos[j].is_none())
                .collect();
            next.sort_unstable();
            next.dedup();
            wave = next;
        }
        let Some(&root) = waiting.find(|&&i| pos[i].is_none()) else {
            break;
        };
        let way = jitter::<D>(&mut rng, 1.0);
        let far = (rim + k) / length(way).max(1e-3);
        pos[root] = Some(std::array::from_fn(|axis| middle[axis] + way[axis] * far));
        wave = csr.of(root).iter().map(|&j| j as usize).collect();
        wave.sort_unstable();
        wave.dedup();
    }
    pos.into_iter().map(|at| at.unwrap_or([0.0; D])).collect()
}
