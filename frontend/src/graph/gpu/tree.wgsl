struct Level {
  first: u32,
  count: u32,
  childFirst: u32,
  childCount: u32,
};

struct Levels {
  top: u32,
  table: array<vec4<u32>, 16>,
};

@group(0) @binding(7) var<storage, read> order: array<u32>;
@group(0) @binding(8) var<storage, read_write> sorted: array<vec4<u32>>;
@group(0) @binding(9) var<storage, read_write> cells: array<vec4<f32>>;
@group(0) @binding(10) var<storage, read_write> mass: array<vec4<f32>>;
@group(0) @binding(11) var<storage, read_write> boxes: array<vec4<f32>>;
@group(1) @binding(0) var<uniform> level: Level;
@group(1) @binding(1) var<uniform> levels: Levels;

const LEAF_BITS: u32 = 3u;
const LEAF: u32 = 1u << LEAF_BITS;
const OPENING: f32 = 0.5;
const EDGE_OPENING: f32 = 0.2;

// Distance from a cell centre to the farthest corner of its box.
fn cellReach(centre: vec2<f32>, box: vec4<f32>) -> f32 {
  return length(max(centre - box.xy, box.zw - centre));
}

// Packs a cell's node count with the mean and the variance of its radii.
fn cellMass(count: f32, radii: f32, squares: f32) -> vec4<f32> {
  let mean = radii / count;
  return vec4<f32>(count, mean, max(squares / count - mean * mean, 0.0), 0.0);
}

// Mean overlap with a cell's discs, taking their radii as two sizes with the cell's mean, variance and largest.
fn meanOverlap(gap: f32, m: vec4<f32>, largest: f32) -> f32 {
  let above = largest - m.y;
  if (above < 1e-3) {
    return max(gap + m.y, 0.0);
  }
  let share = m.z / (m.z + above * above);
  let small = m.y - m.z / above;
  return share * max(gap + largest, 0.0) + (1.0 - share) * max(gap + small, 0.0);
}

// Fraction from 0 to 1 for a node, in a sequence that fills that range evenly.
fn fraction(i: u32, step: u32) -> f32 {
  return f32(i * step) / 4294967296.0;
}

// Place for one node of a clump within a unit disc, different for each node and evenly spread.
fn scatter(i: u32) -> vec2<f32> {
  let angle = fraction(i, 2654435769u) * 6.2831853;
  return vec2<f32>(cos(angle), sin(angle)) * sqrt(fraction(i, 3242174889u));
}

// Copies each node into curve order.
@compute @workgroup_size(256)
fn gather(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= P.n) {
    return;
  }
  let node = order[gid.x];
  sorted[gid.x] = vec4<u32>(bitcast<vec2<u32>>(pos[node].xy), bitcast<u32>(radius[node]), node);
}

// Summarizes each run of LEAF nodes as one cell.
@compute @workgroup_size(64)
fn leaves(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= level.count) {
    return;
  }
  let start = gid.x * LEAF;
  let end = min(start + LEAF, P.n);
  let origin = bitcast<vec2<f32>>(sorted[start].xy);
  var box = vec4<f32>(origin, origin);
  var sum = vec2<f32>(0.0, 0.0);
  var radii = 0.0;
  var squares = 0.0;
  var largest = 0.0;
  for (var k = start; k < end; k = k + 1u) {
    let at = bitcast<vec2<f32>>(sorted[k].xy);
    let r = bitcast<f32>(sorted[k].z);
    box = vec4<f32>(min(box.xy, at), max(box.zw, at));
    sum = sum + (at - origin);
    radii = radii + r;
    squares = squares + r * r;
    largest = max(largest, r);
  }
  let count = f32(end - start);
  let centre = origin + sum / count;
  let out = level.first + gid.x;
  cells[out] = vec4<f32>(centre, cellReach(centre, box), largest);
  mass[out] = cellMass(count, radii, squares);
  boxes[out] = box;
}

// Summarizes each group of four cells as one cell of the level above.
@compute @workgroup_size(64)
fn parents(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= level.count) {
    return;
  }
  let start = level.childFirst + gid.x * 4u;
  let end = min(start + 4u, level.childFirst + level.childCount);
  let origin = cells[start].xy;
  var box = boxes[start];
  var sum = vec2<f32>(0.0, 0.0);
  var radii = 0.0;
  var squares = 0.0;
  var largest = 0.0;
  var count = 0.0;
  for (var k = start; k < end; k = k + 1u) {
    let m = mass[k];
    box = vec4<f32>(min(box.xy, boxes[k].xy), max(box.zw, boxes[k].zw));
    sum = sum + (cells[k].xy - origin) * m.x;
    radii = radii + m.y * m.x;
    squares = squares + (m.z + m.y * m.y) * m.x;
    largest = max(largest, cells[k].w);
    count = count + m.x;
  }
  let centre = origin + sum / count;
  let out = level.first + gid.x;
  cells[out] = vec4<f32>(centre, cellReach(centre, box), largest);
  mass[out] = cellMass(count, radii, squares);
  boxes[out] = box;
}

// Computes the forces on a range of nodes, treating distant cells as single bodies.
@compute @workgroup_size(64)
fn treeForces(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slot = gid.x + P.start;
  if (slot >= P.end) {
    return;
  }
  let me = sorted[slot];
  let i = me.w;
  let p = bitcast<vec2<f32>>(me.xy);
  let ri = bitcast<f32>(me.z);
  let charge = select(0.0, P.charge * P.alpha, P.distanceMax > 0.0);
  let maxSq = P.distanceMax * P.distanceMax;
  var acc = vec2<f32>(0.0, 0.0);

  var depth = levels.top;
  var at = 0u;
  loop {
    let row = levels.table[depth];
    if (at >= row.y) {
      break;
    }
    let cell = cells[row.x + at];
    let d = p - cell.xy;
    let l2 = dot(d, d);
    let l = sqrt(l2);
    let nearest = l - cell.z;

    if (!(nearest > max(P.distanceMax, ri + cell.w))) {
      let m = mass[row.x + at];
      let opening = select(OPENING, EDGE_OPENING, abs(l - P.distanceMax) < cell.z);
      let clump = depth > 0u && cell.z < 1e-3 && l2 < 1e-6;
      if (clump) {
        let others = m.x - select(0.0, 1.0, slot >> (LEAF_BITS + 2u * depth) == at);
        acc = acc + scatter(i) * sqrt(others) * ((ri + m.y) * P.collideStrength - charge);
      } else if (l2 >= 1e-6 && cell.z < opening * l) {
        let inside = clamp(0.5 + (P.distanceMax - l) / max(2.0 * cell.z, 1e-6), 0.0, 1.0);
        acc = acc - d * (charge * m.x * inside / l2);
        acc = acc + d * (m.x * meanOverlap(ri - l, m, cell.w) / l * P.collideStrength);
      } else if (depth > 0u) {
        depth = depth - 1u;
        at = at * 4u;
        continue;
      } else {
        let start = at * LEAF;
        let end = min(start + LEAF, P.n);
        for (var k = start; k < end; k = k + 1u) {
          let other = sorted[k];
          let j = other.w;
          if (j == i) {
            continue;
          }
          var e = p - bitcast<vec2<f32>>(other.xy);
          var e2 = dot(e, e);
          if (e2 < 1e-6) {
            e = vec2<f32>(f32(i % 13u) - 6.0, f32(j % 11u) - 5.0) * 1e-3;
            e2 = dot(e, e) + 1e-9;
          }
          if (e2 < maxSq) {
            acc = acc - e * (charge / e2);
          }
          let rsum = ri + bitcast<f32>(other.z);
          if (e2 < rsum * rsum) {
            let el = sqrt(e2);
            acc = acc + e * ((rsum - el) / el * P.collideStrength);
          }
        }
      }
    }

    at = at + 1u;
    while ((at & 3u) == 0u && depth < levels.top) {
      at = at >> 2u;
      depth = depth + 1u;
    }
  }

  for (var k = adjOffset[i]; k < adjOffset[i + 1u]; k = k + 1u) {
    let d = pos[adjTarget[k]].xy - p;
    let l = max(length(d), 1e-6);
    acc = acc + d * ((l - P.linkDist) / l * P.alpha * P.linkStrength * adjBias[k]);
  }
  if (P.centre > 0.0) {
    acc = acc - p * (P.centre * P.alpha);
  }
  vel[i] = vec4<f32>((vel[i].xy + acc) * P.velocityDecay, 0.0, 0.0);
}
