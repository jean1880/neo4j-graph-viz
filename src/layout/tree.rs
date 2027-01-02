use rayon::prelude::*;

const DEEPEST: u32 = 48;
const PARTS: usize = 8;
const GRAIN: usize = 4096;
const BLOCK: usize = 32_768;
const LEAF: f32 = -1.0;
const HEAVIEST: usize = 1 << 24;

/// A body and its number in the caller's list.
#[derive(Clone, Copy)]
struct Body<const D: usize> {
    at: [f32; D],
    index: u32,
}

impl<const D: usize> Body<D> {
    const NONE: Self = Self {
        at: [0.0; D],
        index: 0,
    };
}

/// The square or cube that a cell covers.
#[derive(Clone, Copy)]
struct Space<const D: usize> {
    middle: [f32; D],
    half: f32,
    depth: u32,
}

impl<const D: usize> Space<D> {
    /// Returns a space with room around all positions.
    fn around(pos: &[[f32; D]]) -> Self {
        let nothing = || ([f32::MAX; D], [f32::MIN; D]);
        let (low, high) = pos
            .par_iter()
            .fold(nothing, |(low, high), at| {
                (each(low, *at, f32::min), each(high, *at, f32::max))
            })
            .reduce(nothing, |a, b| {
                (each(a.0, b.0, f32::min), each(a.1, b.1, f32::max))
            });
        let widest = each(high, low, |h, l| h - l)
            .into_iter()
            .fold(f32::MIN, f32::max);
        Self {
            middle: each(low, high, |l, h| (l + h) * 0.5),
            half: (widest * 0.5).max(1.0) * 1.05,
            depth: 0,
        }
    }

    /// Returns the number of the part that holds a position.
    #[inline]
    fn part_of(&self, at: &[f32; D]) -> usize {
        (0..D).fold(0, |part, axis| {
            part | usize::from(at[axis] >= self.middle[axis]) << axis
        })
    }

    /// Returns one of the equal parts of this space.
    fn part(&self, part: usize) -> Self {
        let half = self.half * 0.5;
        Self {
            middle: std::array::from_fn(|axis| {
                let side = if part >> axis & 1 == 0 { -half } else { half };
                self.middle[axis] + side
            }),
            half,
            depth: self.depth + 1,
        }
    }
}

/// The sum of the bodies in a space; the cells inside it follow it, `size` counts them all.
#[derive(Clone, Copy)]
struct Cell<const D: usize> {
    centre: [f32; D],
    mass: f32,
    reach: f32,
    size: u32,
}

impl<const D: usize> Cell<D> {
    const NONE: Self = Self {
        centre: [0.0; D],
        mass: 0.0,
        reach: LEAF,
        size: 1,
    };

    /// Sums up bodies in their order, leaving out the first one of a divided cell.
    fn over(space: &Space<D>, bodies: &[Body<D>]) -> Self {
        let counted = match bodies {
            [only] if space.depth <= DEEPEST => {
                return Self {
                    centre: only.at,
                    mass: 1.0,
                    reach: LEAF,
                    size: 1,
                }
            }
            [_, rest @ ..] if space.depth <= DEEPEST => rest,
            all => all,
        };
        let sum = counted
            .iter()
            .fold([0.0; D], |sum, body| each(sum, body.at, |a, b| a + b));
        let mass = counted.len().min(HEAVIEST) as f32;
        Self {
            centre: sum.map(|c| c / mass),
            mass,
            reach: space.half * space.half,
            size: 1,
        }
    }
}

/// A tree over bodies that keeps its memory from one build to the next.
pub(super) struct Tree<const D: usize> {
    cells: Vec<Cell<D>>,
    bodies: Vec<Body<D>>,
    spare: Vec<Body<D>>,
    order: Vec<u32>,
}

impl<const D: usize> Tree<D> {
    /// Returns a tree without bodies.
    pub(super) fn new() -> Self {
        Self {
            cells: Vec::new(),
            bodies: Vec::new(),
            spare: Vec::new(),
            order: Vec::new(),
        }
    }

    /// Replaces the contents with bodies at these positions.
    pub(super) fn grow(&mut self, pos: &[[f32; D]]) {
        self.cells.clear();
        self.order.resize(pos.len(), 0);
        self.spare.resize(pos.len(), Body::NONE);
        pos.par_iter()
            .enumerate()
            .map(|(i, &at)| Body {
                at,
                index: i as u32,
            })
            .collect_into_vec(&mut self.bodies);
        if pos.is_empty() {
            return;
        }
        let pieces = branch(
            Space::around(pos),
            &mut self.bodies,
            &mut self.spare,
            &mut self.order,
        );
        self.join(&pieces);
    }

    /// Copies the pieces one after the other into the list of cells.
    fn join(&mut self, pieces: &[Vec<Cell<D>>]) {
        self.cells
            .resize(pieces.iter().map(Vec::len).sum(), Cell::NONE);
        let mut rest = self.cells.as_mut_slice();
        let mut places = Vec::with_capacity(pieces.len());
        for piece in pieces {
            let (place, after) = rest.split_at_mut(piece.len());
            places.push(place);
            rest = after;
        }
        places
            .into_par_iter()
            .zip(pieces)
            .for_each(|(place, piece)| place.copy_from_slice(piece));
    }

    /// Returns the numbers of all bodies, those close together in space one after the other.
    pub(super) fn order(&self) -> &[u32] {
        &self.order
    }

    /// Returns the repulsion of all bodies on one place.
    pub(super) fn repulsion(&self, at: [f32; D], k2: f32, theta: f32) -> [f32; D] {
        let mut force = [0.0f32; D];
        let mut next = 0;
        while let Some(cell) = self.cells.get(next) {
            let apart = each(at, cell.centre, |a, b| a - b);
            let dist2 = apart.iter().fold(0.0, |sum, c| sum + c * c);
            if cell.reach == LEAF || cell.reach < theta * theta * dist2 {
                if dist2 > 1e-9 {
                    let push = cell.mass * k2 / dist2;
                    force = each(force, apart, |f, a| f + a * push);
                }
                next += cell.size as usize;
            } else {
                next += 1;
            }
        }
        force
    }
}

/// Combines two vectors axis by axis.
#[inline]
fn each<const D: usize>(a: [f32; D], b: [f32; D], f: impl Fn(f32, f32) -> f32) -> [f32; D] {
    std::array::from_fn(|axis| f(a[axis], b[axis]))
}

/// Builds the cells of a space on all cores and returns them in pieces.
fn branch<const D: usize>(
    space: Space<D>,
    bodies: &mut [Body<D>],
    spare: &mut [Body<D>],
    order: &mut [u32],
) -> Vec<Vec<Cell<D>>> {
    if bodies.len() <= GRAIN || space.depth > DEEPEST {
        let mut cells = Vec::with_capacity(bodies.len() * 2);
        fill(space, bodies, spare, order, &mut cells);
        return vec![cells];
    }
    let (mut top, counts) = rayon::join(
        || Cell::over(&space, bodies),
        || divide_in_blocks(&space, bodies, spare),
    );

    let mut parts = Vec::with_capacity(PARTS);
    let (mut bodies, mut spare, mut order) = (bodies, spare, order);
    for (part, &count) in counts.iter().enumerate() {
        let (here, after) = bodies.split_at_mut(count);
        let (here_spare, after_spare) = spare.split_at_mut(count);
        let (here_order, after_order) = order.split_at_mut(count);
        (bodies, spare, order) = (after, after_spare, after_order);
        if count > 0 {
            parts.push((space.part(part), here_spare, here, here_order));
        }
    }
    let inside: Vec<_> = parts
        .into_par_iter()
        .rev()
        .map(|(space, bodies, spare, order)| branch(space, bodies, spare, order))
        .collect();

    let mut pieces = vec![Vec::new()];
    pieces.extend(inside.into_iter().flatten());
    top.size += pieces.iter().map(Vec::len).sum::<usize>() as u32;
    pieces[0].push(top);
    pieces
}

/// Appends the cells of a space, each followed by the cells inside it.
fn fill<const D: usize>(
    space: Space<D>,
    bodies: &mut [Body<D>],
    spare: &mut [Body<D>],
    order: &mut [u32],
    cells: &mut Vec<Cell<D>>,
) {
    let at = cells.len();
    cells.push(Cell::over(&space, bodies));
    if bodies.len() == 1 || space.depth > DEEPEST {
        for (place, body) in order.iter_mut().zip(bodies) {
            *place = body.index;
        }
        return;
    }
    let counts = divide(&space, bodies, spare);
    let mut end = bodies.len();
    for (part, &count) in counts.iter().enumerate().rev() {
        let here = end - count..end;
        end -= count;
        if count > 0 {
            fill(
                space.part(part),
                &mut spare[here.clone()],
                &mut bodies[here.clone()],
                &mut order[here],
                cells,
            );
        }
    }
    cells[at].size = (cells.len() - at) as u32;
}

/// Counts the bodies in each part of a space.
fn count<const D: usize>(space: &Space<D>, bodies: &[Body<D>]) -> [usize; PARTS] {
    let mut counts = [0; PARTS];
    for body in bodies {
        counts[space.part_of(&body.at)] += 1;
    }
    counts
}

/// Copies the bodies to `to` part by part, in their order, and returns how many each part holds.
fn divide<const D: usize>(
    space: &Space<D>,
    bodies: &[Body<D>],
    to: &mut [Body<D>],
) -> [usize; PARTS] {
    let counts = count(space, bodies);
    let mut next = [0; PARTS];
    for part in 1..PARTS {
        next[part] = next[part - 1] + counts[part - 1];
    }
    for body in bodies {
        let part = space.part_of(&body.at);
        to[next[part]] = *body;
        next[part] += 1;
    }
    counts
}

/// Does the same as `divide` on all cores.
fn divide_in_blocks<const D: usize>(
    space: &Space<D>,
    bodies: &[Body<D>],
    to: &mut [Body<D>],
) -> [usize; PARTS] {
    if bodies.len() <= BLOCK {
        return divide(space, bodies, to);
    }
    let counts: Vec<[usize; PARTS]> = bodies
        .par_chunks(BLOCK)
        .map(|block| count(space, block))
        .collect();
    let mut places: Vec<Vec<&mut [Body<D>]>> = counts.iter().map(|_| Vec::new()).collect();
    let mut rest = to;
    for part in 0..PARTS {
        for (place, counts) in places.iter_mut().zip(&counts) {
            let (here, after) = rest.split_at_mut(counts[part]);
            place.push(here);
            rest = after;
        }
    }
    bodies
        .par_chunks(BLOCK)
        .zip(places)
        .for_each(|(block, mut places)| {
            let mut next = [0; PARTS];
            for body in block {
                let part = space.part_of(&body.at);
                places[part][next[part]] = *body;
                next[part] += 1;
            }
        });
    std::array::from_fn(|part| counts.iter().map(|counts| counts[part]).sum())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Returns a tree over the bodies.
    fn tree<const D: usize>(bodies: &[[f32; D]]) -> Tree<D> {
        let mut tree = Tree::new();
        tree.grow(bodies);
        tree
    }

    /// Returns bodies of which most are crowded into a few places and some lie on one point.
    fn crowded<const D: usize>(n: usize) -> Vec<[f32; D]> {
        let mut state = 88_172_645_463_325_252u64;
        let mut unit = move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state >> 40) as f32 / (1u64 << 24) as f32 - 0.5
        };
        (0..n)
            .map(|i| match i % 10 {
                0 => std::array::from_fn(|_| unit() * 1000.0),
                1 => [(i % 3) as f32; D],
                _ => std::array::from_fn(|_| (i % 7) as f32 * 50.0 + unit() * 0.5),
            })
            .collect()
    }

    /// Hashes the exact bits of the repulsion on every body.
    fn fingerprint<const D: usize>(bodies: &[[f32; D]]) -> u32 {
        let tree = tree(bodies);
        bodies
            .iter()
            .flat_map(|&at| tree.repulsion(at, 3.0, 0.9))
            .fold(0x811C_9DC5, |hash, c| {
                (hash ^ c.to_bits()).wrapping_mul(0x0100_0193)
            })
    }

    #[test]
    fn crowds_and_shared_places_never_change() {
        assert_eq!(fingerprint(&crowded::<2>(50_000)), 2_771_451_355);
        assert_eq!(fingerprint(&crowded::<3>(50_000)), 2_890_269_752);
    }

    #[test]
    fn a_single_body_pushes_even_when_the_distance_overflows() {
        let flat = [[f32::MAX, 0.0], [-f32::MAX, 0.0]];
        let deep = [[f32::MAX, 0.0, 0.0], [-f32::MAX, 0.0, 0.0]];
        assert!(tree(&flat).repulsion(flat[0], 1.0, 0.0)[0].is_nan());
        assert!(tree(&deep).repulsion(deep[0], 1.0, 0.0)[0].is_nan());
    }

    #[test]
    fn single_bodies_push_without_a_usable_opening_angle() {
        let pair = [[1.0, 0.0], [-1.0, 0.0]];
        assert_eq!(tree(&pair).repulsion(pair[0], 1.0, f32::NAN), [0.5, 0.0]);
    }

    #[test]
    fn the_mass_of_a_cell_stops_growing_where_adding_one_is_lost() {
        let bodies = vec![
            Body {
                at: [1.0; 2],
                index: 0
            };
            HEAVIEST + 3
        ];
        let cell = Cell::over(&Space::around(&[[1.0; 2]]), &bodies);
        assert_eq!(cell.mass, 16_777_216.0);
        assert_eq!(cell.centre, [1.0; 2]);
    }

    #[test]
    fn every_body_is_in_the_order_once() {
        let mut order = tree(&crowded::<2>(50_000)).order().to_vec();
        order.sort_unstable();
        assert!(order.iter().copied().eq(0..50_000));
    }

    #[test]
    fn a_tree_can_be_used_again_for_fewer_bodies() {
        let mut used = tree(&crowded::<3>(20_000));
        let fewer = crowded::<3>(300);
        used.grow(&fewer);
        let fresh = tree(&fewer);
        for &at in &fewer {
            assert_eq!(used.repulsion(at, 1.0, 0.9), fresh.repulsion(at, 1.0, 0.9));
        }
        used.grow(&[]);
        assert_eq!(used.repulsion([1.0; 3], 1.0, 0.9), [0.0; 3]);
    }

    #[test]
    fn survives_coincident_points() {
        let flat = tree(&[[0.0; 2]; 4]).repulsion([0.0; 2], 1.0, 0.9);
        let deep = tree(&[[0.0; 3]; 4]).repulsion([0.0; 3], 1.0, 0.9);
        assert!(flat.iter().chain(&deep).all(|v| v.is_finite()));
    }

    /// Checks the direction of the force against the sum over every body.
    #[test]
    fn approximation_agrees_with_brute_force_direction() {
        let bodies: Vec<[f32; 3]> = (0..200)
            .map(|i| {
                let f = i as f32;
                [f.sin() * 100.0, f.cos() * 100.0, (f * 0.7).sin() * 100.0]
            })
            .collect();
        let probe = [250.0f32, 40.0, -30.0];
        let approx = tree(&bodies).repulsion(probe, 1.0, 0.5);

        let mut exact = [0.0f32; 3];
        for b in &bodies {
            let d = [probe[0] - b[0], probe[1] - b[1], probe[2] - b[2]];
            let dist2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
            if dist2 > 1e-9 {
                for a in 0..3 {
                    exact[a] += d[a] / dist2;
                }
            }
        }

        let dot: f32 = (0..3).map(|a| approx[a] * exact[a]).sum();
        let na = approx.iter().map(|v| v * v).sum::<f32>().sqrt();
        let ne = exact.iter().map(|v| v * v).sum::<f32>().sqrt();
        assert!(na > 0.0 && ne > 0.0);
        assert!(
            dot / (na * ne) > 0.99,
            "Barnes-Hut direction diverged from brute force (cos = {})",
            dot / (na * ne)
        );
    }
}
