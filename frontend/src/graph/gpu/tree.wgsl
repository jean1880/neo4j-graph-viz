struct Level {
  first: u32,
  count: u32,
  childFirst: u32,
  childCount: u32,
};

// A tree over the slots from start to end, and whether another tree with the links comes after it.
struct Levels {
  top: u32,
  start: u32,
  end: u32,
  more: u32,
  table: array<vec4<u32>, 16>,
};

struct Box {
  low: vec4<f32>,
  high: vec4<f32>,
};

// The nodes of a cell: how many, mean and deviation of their radii as two halves, largest radius and mean squared distance.
struct Mass {
  count: f32,
  radii: u32,
  largest: f32,
  spread: f32,
};

@group(0) @binding(7) var<storage, read> order: array<u32>;
@group(0) @binding(8) var<storage, read_write> sorted: array<vec4<f32>>;
@group(0) @binding(9) var<storage, read_write> cells: array<vec4<f32>>;
@group(0) @binding(10) var<storage, read_write> mass: array<Mass>;
@group(0) @binding(11) var<storage, read_write> boxes: array<Box>;
@group(1) @binding(0) var<uniform> level: Level;
@group(1) @binding(1) var<uniform> levels: Levels;

const LEAF_BITS: u32 = 3u;
const LEAF: u32 = 1u << LEAF_BITS;
const OPENING_2D = vec2<f32>(0.5, 0.2);
const OPENING_3D = vec2<f32>(0.7, 0.3);

// Sums over the nodes of a cell, with places relative to the cell's origin.
struct Sums {
  count: f32,
  place: vec3<f32>,
  placeSquares: f32,
  radii: f32,
  radiusSquares: f32,
};

// Writes a cell's centre and reach, its mass and its box.
fn writeCell(out: u32, origin: vec3<f32>, sums: Sums, box: Box) {
  let offset = sums.place / sums.count;
  let centre = origin + offset;
  let reach = length(max(centre - box.low.xyz, box.high.xyz - centre));
  let mean = sums.radii / sums.count;
  let deviation = sqrt(max(sums.radiusSquares / sums.count - mean * mean, 0.0));
  let spread = max(sums.placeSquares / sums.count - dot(offset, offset), 0.0);
  cells[out] = vec4<f32>(centre, reach);
  mass[out] = Mass(sums.count, pack2x16float(vec2<f32>(mean, deviation)), box.high.w, spread);
  boxes[out] = box;
}

// Mean overlap with a cell's discs, taking their radii as two sizes with the same mean, deviation and largest.
fn meanOverlap(gap: f32, radii: vec2<f32>, largest: f32) -> f32 {
  let above = largest - radii.x;
  if (above < 1e-3) {
    return max(gap + radii.x, 0.0);
  }
  let variance = radii.y * radii.y;
  let share = variance / (variance + above * above);
  let small = radii.x - variance / above;
  return share * max(gap + largest, 0.0) + (1.0 - share) * max(gap + small, 0.0);
}

// Mean of 1/distance² over a cell at distance l, counting only the part within the repulsion limit.
fn cellPull(l: f32, variance: f32) -> f32 {
  let halfWidth = max(sqrt(3.0 * variance), 1e-6);
  let middle = l + f32(P.dims - 1u) * variance / (2.0 * l);
  let inside = clamp(0.5 + (P.distanceMax - middle) / (2.0 * halfWidth), 0.0, 1.0);
  let nearer = l - halfWidth * (1.0 - inside);
  return inside * (1.0 - f32(P.dims - 2u) * variance / (l * l)) / (l * nearer);
}

// Fraction from 0 to 1 for a node, in a sequence that fills that range evenly.
fn fraction(i: u32, step: u32) -> f32 {
  return f32(i * step) / 4294967296.0;
}

// Radius of the disc or ball that a number of nodes fills, as a share of one node's.
fn filled(count: f32) -> f32 {
  if (count <= 0.0) {
    return 0.0;
  }
  return select(sqrt(count), pow(count, 1.0 / 3.0), P.dims == 3u);
}

// Place for one node of a clump within a unit disc or ball, different for each node and evenly spread.
fn scatter(i: u32) -> vec3<f32> {
  let angle = fraction(i, 2654435769u) * 6.2831853;
  let share = fraction(i, 3242174889u);
  let z = select(0.0, share * 2.0 - 1.0, P.dims == 3u);
  let reach = filled(select(share, fraction(i, 2447445414u), P.dims == 3u));
  return vec3<f32>(vec2<f32>(cos(angle), sin(angle)) * sqrt(1.0 - z * z), z) * reach;
}

// The first slot of the tree and the one after its last.
fn slots() -> vec2<u32> {
  if (SOME_FIXED) {
    return vec2<u32>(levels.start, levels.end);
  }
  return vec2<u32>(0u, P.n);
}

// Copies each node into curve order.
@compute @workgroup_size(256)
fn gather(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= P.n) {
    return;
  }
  let node = order[gid.x];
  if (node >= P.n) {
    markBroken();
    return;
  }
  sorted[gid.x] = vec4<f32>(pos[node].xyz, radius[node]);
}

// Summarizes each run of LEAF nodes as one cell.
@compute @workgroup_size(64)
fn leaves(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= level.count) {
    return;
  }
  let start = slots().x + gid.x * LEAF;
  let end = min(start + LEAF, slots().y);
  let origin = sorted[start].xyz;
  var box = Box(sorted[start], sorted[start]);
  var sums = Sums();
  for (var k = start; k < end; k = k + 1u) {
    let node = sorted[k];
    let place = node.xyz - origin;
    box = Box(min(box.low, node), max(box.high, node));
    sums.count += 1.0;
    sums.place += place;
    sums.placeSquares += dot(place, place);
    sums.radii += node.w;
    sums.radiusSquares += node.w * node.w;
  }
  writeCell(level.first + gid.x, origin, sums, box);
}

// Summarizes each group of four cells as one cell of the level above.
@compute @workgroup_size(64)
fn parents(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= level.count) {
    return;
  }
  let start = level.childFirst + gid.x * 4u;
  let end = min(start + 4u, level.childFirst + level.childCount);
  let origin = cells[start].xyz;
  var box = boxes[start];
  var sums = Sums();
  for (var k = start; k < end; k = k + 1u) {
    let m = mass[k];
    let radii = unpack2x16float(m.radii);
    let place = cells[k].xyz - origin;
    box = Box(min(box.low, boxes[k].low), max(box.high, boxes[k].high));
    sums.count += m.count;
    sums.place += place * m.count;
    sums.placeSquares += (m.spread + dot(place, place)) * m.count;
    sums.radii += radii.x * m.count;
    sums.radiusSquares += dot(radii, radii) * m.count;
  }
  writeCell(level.first + gid.x, origin, sums, box);
}

// Computes the forces on a range of nodes, treating distant cells as single bodies.
@compute @workgroup_size(64)
fn treeForces(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slot = gid.x + P.start;
  if (slot >= P.end) {
    return;
  }
  let i = order[slot];
  if (i >= movable()) {
    markBroken();
    return;
  }
  let p = sorted[slot].xyz;
  let ri = sorted[slot].w;
  let limits = select(OPENING_2D, OPENING_3D, P.dims == 3u);
  let charge = select(0.0, P.charge * P.alpha, P.distanceMax > 0.0);
  let maxSq = P.distanceMax * P.distanceMax;
  var acc = vec3<f32>(0.0, 0.0, 0.0);

  let top = min(levels.top, 15u);
  let root = levels.table[top].x;
  let most = root + 1u - levels.table[0].x;
  let across = p - cells[root].xyz;
  if (!finite(dot(across, across) + cells[root].w)) {
    markUseless();
    return;
  }

  var depth = top;
  var at = 0u;
  var visited = 0u;
  loop {
    let row = levels.table[depth];
    if (at >= row.y) {
      break;
    }
    if (visited >= most) {
      markBroken();
      return;
    }
    visited = visited + 1u;
    let cell = cells[row.x + at];
    let m = mass[row.x + at];
    let d = p - cell.xyz;
    let l2 = dot(d, d);
    let l = sqrt(l2);

    if (!(l - cell.w > max(P.distanceMax, ri + m.largest))) {
      let radii = unpack2x16float(m.radii);
      let opening = select(limits.x, limits.y, abs(l - P.distanceMax) < cell.w);
      if (depth > 0u && cell.w < 1e-3 && l2 < 1e-6) {
        let others = m.count - select(0.0, 1.0, (slot - slots().x) >> (LEAF_BITS + 2u * depth) == at);
        acc = acc + scatter(i) * filled(others) * ((ri + radii.x) * P.collideStrength - charge);
      } else if (l2 >= 1e-6 && cell.w < opening * l) {
        acc = acc - d * (charge * m.count * cellPull(l, m.spread / f32(P.dims)));
        acc = acc + d * (m.count * meanOverlap(ri - l, radii, m.largest) / l * P.collideStrength);
      } else if (depth > 0u) {
        depth = depth - 1u;
        at = at * 4u;
        continue;
      } else {
        let start = slots().x + at * LEAF;
        let end = min(start + LEAF, slots().y);
        for (var k = start; k < end; k = k + 1u) {
          if (k == slot) {
            continue;
          }
          var e = p - sorted[k].xyz;
          var e2 = dot(e, e);
          if (e2 < 1e-6) {
            let j = order[k];
            e = vec3<f32>(f32(i % 13u) - 6.0, f32(j % 11u) - 5.0, select(0.0, f32(i % 7u) - 3.0, P.dims == 3u)) * 1e-3;
            e2 = dot(e, e) + 1e-9;
          }
          if (e2 < maxSq) {
            acc = acc - e * (charge / e2);
          }
          let rsum = ri + sorted[k].w;
          if (e2 < rsum * rsum) {
            let el = sqrt(e2);
            acc = acc + e * ((rsum - el) / el * P.collideStrength);
          }
        }
      }
    }

    at = at + 1u;
    while ((at & 3u) == 0u && depth < top) {
      at = at >> 2u;
      depth = depth + 1u;
    }
  }

  if (SOME_FIXED && levels.more == 1u) {
    vel[i] = vec4<f32>(vel[i].xyz + acc, 0.0);
    return;
  }

  let first = adjOffset[i];
  let last = adjOffset[i + 1u];
  if (first > last || last > arrayLength(&adjTarget)) {
    markBroken();
    return;
  }
  var pull = vec3<f32>(0.0, 0.0, 0.0);
  var stiffness = 0.0;
  for (var k = first; k < last; k = k + 1u) {
    let other = adjTarget[k];
    if (other >= P.n) {
      markBroken();
      return;
    }
    let degree = f32(adjOffset[other + 1u] - adjOffset[other]);
    let share = degree / (degree + f32(last - first));
    let d = pos[other].xyz - p;
    let l = max(length(d), 1e-6);
    let strength = P.alpha * P.linkStrength * share;
    pull = pull + d * ((l - P.linkDist) / l * strength);
    stiffness = stiffness + strength;
  }
  acc = acc + pull * eased(stiffness);
  if (P.centre > 0.0) {
    acc = acc - p * (P.centre * P.alpha);
  }
  vel[i] = vec4<f32>((vel[i].xyz + acc) * P.velocityDecay, 0.0);
}
