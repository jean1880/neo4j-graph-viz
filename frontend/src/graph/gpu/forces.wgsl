struct Params {
  n: u32,
  dims: u32,
  start: u32,
  end: u32,
  alpha: f32,
  charge: f32,
  linkDist: f32,
  linkStrength: f32,
  centre: f32,
  distanceMax: f32,
  velocityDecay: f32,
  collideStrength: f32,
  maxStiffness: f32,
  maxSpeed: f32,
  free: u32,
};

@group(0) @binding(0) var<storage, read_write> pos: array<vec4<f32>>;
@group(0) @binding(1) var<storage, read_write> vel: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read> radius: array<f32>;
@group(0) @binding(3) var<storage, read> adjOffset: array<u32>;
@group(0) @binding(4) var<storage, read> adjTarget: array<u32>;
@group(0) @binding(5) var<storage, read> adjBias: array<f32>;
@group(0) @binding(6) var<uniform> P: Params;

const TILE: u32 = 256u;

override SOME_FIXED: bool = false;

var<workgroup> tilePos: array<vec4<f32>, 256>;
var<workgroup> tileRad: array<f32, 256>;

// Number of nodes that move, which come before the fixed ones.
fn movable() -> u32 {
  if (SOME_FIXED) {
    return P.free;
  }
  return P.n;
}

// Marks the whole result as broken, in the spare place after the last node, because a value was out of bounds.
fn markBroken() {
  pos[P.n].x = 1.0;
}

// Marks the whole result as useless because positions are no longer finite.
fn markUseless() {
  pos[P.n].y = 1.0;
}

// Whether a number is neither infinite nor NaN, by its bits.
fn finite(value: f32) -> bool {
  return (bitcast<u32>(value) & 0x7f800000u) != 0x7f800000u;
}

// Share of its links' pull that a node takes: all of it, unless their summed strength is above the limit.
fn eased(stiffness: f32) -> f32 {
  return select(1.0, P.maxStiffness / stiffness, stiffness > P.maxStiffness);
}

// Adds the forces from the nodes between P.start and P.end to every free node, and the links after the last range.
@compute @workgroup_size(256)
fn forces(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let i = gid.x;
  let n = movable();
  let flat = P.dims == 2u;

  var p = vec3<f32>(0.0, 0.0, 0.0);
  var ri = 0.0;
  if (i < n) {
    p = pos[i].xyz;
    ri = radius[i];
  }
  var acc = vec3<f32>(0.0, 0.0, 0.0);

  let maxSq = P.distanceMax * P.distanceMax;
  let stop = min(P.end, P.n);

  for (var tile = P.start; tile < stop; tile = tile + TILE) {
    let j = tile + lid.x;
    if (j < stop) {
      tilePos[lid.x] = pos[j];
      tileRad[lid.x] = radius[j];
    }
    workgroupBarrier();

    if (i < n) {
      let count = min(TILE, stop - tile);
      for (var k: u32 = 0u; k < count; k = k + 1u) {
        let jj = tile + k;
        if (jj == i) {
          continue;
        }
        var d = p - tilePos[k].xyz;
        if (flat) {
          d.z = 0.0;
        }
        var l2 = dot(d, d);
        if (l2 < 1e-6) {
          d = vec3<f32>(f32(i % 13u) - 6.0, f32(jj % 11u) - 5.0, select(0.0, f32(i % 7u) - 3.0, !flat)) * 1e-3;
          l2 = dot(d, d) + 1e-9;
        }

        if (l2 < maxSq) {
          acc = acc - d * (P.charge * P.alpha / l2);
        }

        let rsum = ri + tileRad[k];
        if (l2 < rsum * rsum) {
          let l = sqrt(l2);
          acc = acc + d * ((rsum - l) / l * P.collideStrength);
        }
      }
    }
    workgroupBarrier();
  }

  if (i >= n) {
    return;
  }
  if (P.end < P.n) {
    vel[i] = vec4<f32>(vel[i].xyz + acc, 0.0);
    return;
  }

  let start = adjOffset[i];
  let end = adjOffset[i + 1u];
  if (start > end || end > arrayLength(&adjTarget)) {
    markBroken();
    return;
  }
  var pull = vec3<f32>(0.0, 0.0, 0.0);
  var stiffness = 0.0;
  for (var k: u32 = start; k < end; k = k + 1u) {
    let other = adjTarget[k];
    if (other >= P.n) {
      markBroken();
      return;
    }
    var d = pos[other].xyz - p;
    if (flat) {
      d.z = 0.0;
    }
    let l = max(length(d), 1e-6);
    let strength = P.alpha * P.linkStrength * adjBias[k];
    pull = pull + d * ((l - P.linkDist) / l * strength);
    stiffness = stiffness + strength;
  }
  acc = acc + pull * eased(stiffness);

  if (P.centre > 0.0) {
    acc = acc - p * (P.centre * P.alpha);
  }

  var v = (vel[i].xyz + acc) * P.velocityDecay;
  if (flat) {
    v.z = 0.0;
  }
  vel[i] = vec4<f32>(v, 0.0);
}

// Moves every free node by its velocity, limited if asked, after all forces have read the same positions.
@compute @workgroup_size(256)
fn integrate(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= movable()) {
    return;
  }
  if (SOME_FIXED && P.maxSpeed > 0.0) {
    let speed = length(vel[i].xyz);
    if (speed > P.maxSpeed) {
      vel[i] = vel[i] * (P.maxSpeed / speed);
    }
  }
  var p = pos[i].xyz + vel[i].xyz;
  if (P.dims == 2u) {
    p.z = 0.0;
  }
  pos[i] = vec4<f32>(p, 0.0);
}
