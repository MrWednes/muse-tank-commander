// MuseTankCommander — an original battle.training Armor controller.
//
// Design: two MBTs as the anvil, a scout as the fast capture/anti-air picket,
// and a drone as the eyes. The squad plays the objective economy first
// (weight per distance, APC-style doubling is not available in this draft),
// focus-fires one team target chosen by threat and remaining HP, leads moving
// targets by shell flight time, keeps firing lanes clear of friendlies
// (Season 3 friendly fire), kites the scout, pulls hurt hulls back toward
// spawn, and dodges telegraphed artillery. Navigation is gradient descent on
// BFS distance fields precomputed in hello() over tiles the rules say a hull
// can enter, so buildings/water/rock/ruins are routed around, never into.

const FP = 65536;
const FULL = 4096;

let R = null;        // rules
let MAP = null;      // map
let SIDE = 0;
let SPAWN = [0, 0];  // own spawn, fixed-point
let ESPAWN = [0, 0]; // enemy spawn, fixed-point
let fields = [];     // BFS distance field per objective (tiles, -1 = unreachable)
let spawnField = null;
const memory = new Map(); // contact id -> {x, y, vx, vy, tick, kind}
const unitState = new Map(); // unit id -> {blockedUntil, goalIdx}

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function dist(ax, ay, bx, by) { const dx = bx - ax, dy = by - ay; return Math.sqrt(dx * dx + dy * dy); }
function angleTo(ax, ay, bx, by) {
  return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1);
}
function angDiff(a, b) { const d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }

function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= MAP.width || ty >= MAP.height) return false;
  const cls = MAP.terrain[ty * MAP.width + tx];
  return (R.terrainSpeed[cls] ?? 0) > 0;
}

// BFS over passable tiles from a fixed-point point; returns Int32Array of tile distances.
function bfsField(px, py) {
  const W = MAP.width, H = MAP.height;
  const field = new Int32Array(W * H).fill(-1);
  let sx = clamp(Math.floor(px / FP), 0, W - 1);
  let sy = clamp(Math.floor(py / FP), 0, H - 1);
  if (!passableTile(sx, sy)) {
    // spiral out to the nearest passable tile (objective centres can sit on odd terrain)
    let found = false;
    for (let r = 1; r < 12 && !found; r++) {
      for (let dy = -r; dy <= r && !found; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (passableTile(sx + dx, sy + dy)) { sx += dx; sy += dy; found = true; break; }
        }
      }
    }
    if (!found) return field;
  }
  const queue = new Int32Array(W * H);
  let head = 0, tail = 0;
  field[sy * W + sx] = 0;
  queue[tail++] = sy * W + sx;
  while (head < tail) {
    const cur = queue[head++];
    const cx = cur % W, cy = (cur / W) | 0;
    const d = field[cur] + 1;
    if (cx > 0 && field[cur - 1] < 0 && passableTile(cx - 1, cy)) { field[cur - 1] = d; queue[tail++] = cur - 1; }
    if (cx < W - 1 && field[cur + 1] < 0 && passableTile(cx + 1, cy)) { field[cur + 1] = d; queue[tail++] = cur + 1; }
    if (cy > 0 && field[cur - W] < 0 && passableTile(cx, cy - 1)) { field[cur - W] = d; queue[tail++] = cur - W; }
    if (cy < H - 1 && field[cur + W] < 0 && passableTile(cx, cy + 1)) { field[cur + W] = d; queue[tail++] = cur + W; }
  }
  return field;
}

function fieldAt(field, x, y) {
  const tx = clamp(Math.floor(x / FP), 0, MAP.width - 1);
  const ty = clamp(Math.floor(y / FP), 0, MAP.height - 1);
  return field[ty * MAP.width + tx];
}

// Next waypoint (fixed-point) descending the field from the unit's tile.
function descend(field, x, y) {
  const W = MAP.width, H = MAP.height;
  const tx = clamp(Math.floor(x / FP), 0, W - 1);
  const ty = clamp(Math.floor(y / FP), 0, H - 1);
  let best = field[ty * W + tx];
  let bx = tx, by = ty;
  // 4-connected only: diagonal steps cut building corners and wedge hulls
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  for (const [dx, dy] of dirs) {
    const nx = tx + dx, ny = ty + dy;
    if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
    const v = field[ny * W + nx];
    if (v >= 0 && (best < 0 || v < best)) { best = v; bx = nx; by = ny; }
  }
  return [bx * FP + FP / 2, by * FP + FP / 2, best];
}

// Steering order towards a fixed-point goal; returns {steer, throttle} fractions in FP units.
function drive(u, gx, gy, speedFrac) {
  const want = angleTo(u.x, u.y, gx, gy);
  const d = angDiff(u.heading, want);
  const spec = R.units[u.kind];
  const steer = clamp(Math.round((d / Math.max(1, spec.turnRate)) * FP), -FP, FP);
  const align = Math.abs(d);
  let throttle = speedFrac;
  if (align > 900) throttle = Math.round(speedFrac * 0.15);
  else if (align > 450) throttle = Math.round(speedFrac * 0.55);
  return { steer, throttle: Math.round(throttle) };
}

function threatOf(kind) {
  if (kind === "mbt") return 5;
  if (kind === "missile") return 4.5;
  if (kind === "artillery") return 4;
  if (kind === "apc") return 3;
  if (kind === "scout") return 2.5;
  if (kind === "engineer") return 2;
  return 1; // drone
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "scout", "drone"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    R = h.rules; MAP = h.map; SIDE = h.side;
    const sp = MAP.spawns[SIDE], ep = MAP.spawns[1 - SIDE];
    SPAWN = [sp[0] * FP + FP / 2, sp[1] * FP + FP / 2];
    ESPAWN = [ep[0] * FP + FP / 2, ep[1] * FP + FP / 2];
    fields = (h.objectives || []).map(o => bfsField(o.x, o.y));
    spawnField = bfsField(SPAWN[0], SPAWN[1]);
    memory.clear();
    unitState.clear();
  },

  tick(o) {
    const orders = [];
    const centreOpens = R.centreOpensAt ?? 0;

    // --- contact memory with velocity estimates (for leading shots) ---
    const seenNow = new Set();
    for (const c of o.contacts) {
      seenNow.add(c.id);
      const m = memory.get(c.id);
      if (m && o.tick > m.tick) {
        const dt = o.tick - m.tick;
        m.vx = (c.x - m.x) / dt; m.vy = (c.y - m.y) / dt;
        m.x = c.x; m.y = c.y; m.tick = o.tick; m.kind = c.kind;
      } else if (!m) {
        memory.set(c.id, { x: c.x, y: c.y, vx: 0, vy: 0, tick: o.tick, kind: c.kind });
      }
    }
    for (const [id, m] of memory) if (o.tick - m.tick > 200) memory.delete(id);

    // --- team focus target: threat discounted by remaining HP, fresh contacts only ---
    let focus = null, focusScore = -1;
    for (const c of o.contacts) {
      const s = threatOf(c.kind) * (1.6 - c.hpFrac / FP);
      if (s > focusScore) { focusScore = s; focus = c; }
    }

    const alive = o.units.filter(u => u.alive);
    const mbts = alive.filter(u => u.kind === "mbt");

    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = R.units[u.kind];
      const order = { id: u.id };
      let st = unitState.get(u.id);
      if (!st) { st = { blockedUntil: 0, goalIdx: -1 }; unitState.set(u.id, st); }
      if (u.blocked && o.tick >= st.blockedUntil) st.blockedUntil = o.tick + 14;

      // nearest fresh contact to this unit
      let near = null, nearD = Infinity;
      for (const c of o.contacts) {
        const d = dist(u.x, u.y, c.x, c.y);
        if (d < nearD) { nearD = d; near = c; }
      }
      const hpFrac = u.hp / Math.max(1, u.maxHp);
      const gun = spec.gun || {};
      const range = gun.maxRange || 0;

      // ---------- choose a movement goal ----------
      let goal = null;       // fixed-point [x,y]
      let goalField = null;  // BFS field to descend, if any
      let speed = FP;
      let holdPosition = false;

      // artillery dodge beats everything for ground hulls
      let dodge = null;
      if (u.kind !== "drone") {
        for (const inc of o.incoming || []) {
          if (dist(u.x, u.y, inc.x, inc.y) < 4.5 * FP) { dodge = inc; break; }
        }
      }

      if (dodge) {
        const away = angleTo(dodge.x, dodge.y, u.x, u.y);
        const rad = (away / FULL) * 2 * Math.PI;
        goal = [u.x + Math.cos(rad) * 6 * FP, u.y + Math.sin(rad) * 6 * FP];
      } else if (u.kind === "drone") {
        // hover over the fight: above the focus target at standoff, else over the
        // heaviest objective we do not hold, offset toward the enemy spawn.
        if (focus) {
          const a = angleTo(focus.x, focus.y, u.x, u.y);
          const rad = (a / FULL) * 2 * Math.PI;
          goal = [focus.x + Math.cos(rad) * 16 * FP, focus.y + Math.sin(rad) * 16 * FP];
          if (near && nearD < 12 * FP) speed = FP;
        } else {
          let bestO = null, bs = -1;
          for (const ob of o.objectives) {
            const s = ob.weight * 100 - dist(u.x, u.y, ob.x, ob.y) / FP;
            if (s > bs) { bs = s; bestO = ob; }
          }
          goal = bestO ? [bestO.x, bestO.y] : ESPAWN;
        }
      } else if (hpFrac < 0.32 && near && nearD < range * 1.1) {
        // hurt and in danger: fall back toward spawn, gun still on the enemy
        goalField = spawnField;
        goal = SPAWN;
      } else {
        // objective play with role bias
        let bestIdx = -1, bestScore = -Infinity;
        for (let i = 0; i < o.objectives.length; i++) {
          const ob = o.objectives[i];
          const dTiles = Math.max(0, fieldAt(fields[i], u.x, u.y));
          const isCentre = ob.weight >= 3;
          let w = ob.weight;
          if (isCentre && o.tick < centreOpens) w *= 0.35; // centre scores late; flanks first
          let s = w / (6 + dTiles);
          if (ob.owner === SIDE && ob.state === "held") s *= 0.25; // already ours: deprioritise
          if (ob.state === "contested") s *= 1.8;                  // swing the contested point
          if (u.kind === "scout" && !isCentre) s *= 1.5;           // scout takes flanks
          if (u.kind === "mbt" && isCentre) s *= 1.4;              // MBTs take the heavy point
          if (s > bestScore) { bestScore = s; bestIdx = i; }
        }
        if (bestIdx >= 0) {
          const ob = o.objectives[bestIdx];
          const dObj = dist(u.x, u.y, ob.x, ob.y);
          const inside = dObj < (ob.radius || 4 * FP) * 0.8;
          if (inside && ob.owner === SIDE && (!near || nearD > range)) {
            holdPosition = true; // sit on our point, scan toward enemy spawn
          } else if (inside && near && nearD <= range && u.kind === "mbt") {
            holdPosition = true; // fight from the point
          } else {
            goalField = fields[bestIdx];
            goal = [ob.x, ob.y];
            st.goalIdx = bestIdx;
          }
        }
        // combat positioning overrides the march when a target is in reach
        if (near && range > 0) {
          if (u.kind === "mbt" && nearD <= range * 0.92) {
            holdPosition = true; goal = null; goalField = null; // halted = no dispersion
          } else if (u.kind === "scout") {
            if (nearD < 10 * FP) {
              const away = angleTo(near.x, near.y, u.x, u.y);
              const rad = (away / FULL) * 2 * Math.PI;
              goal = [u.x + Math.cos(rad) * 8 * FP, u.y + Math.sin(rad) * 8 * FP];
              goalField = null;
            } else if (nearD <= range * 0.95 && hpFrac > 0.5) {
              holdPosition = true; goal = null; goalField = null;
            }
          }
        }
      }

      // ---------- movement order ----------
      if (o.canMove && !holdPosition && (goal || goalField)) {
        let gx, gy;
        if (goalField && u.kind !== "drone") {
          const wp = descend(goalField, u.x, u.y);
          // look two tiles down the gradient; more lookahead cuts corners into buildings
          let px = wp[0], py = wp[1];
          for (let i = 0; i < 1; i++) { const n = descend(goalField, px, py); px = n[0]; py = n[1]; }
          gx = px; gy = py;
          if (goal && dist(u.x, u.y, goal[0], goal[1]) < 3 * FP) { gx = goal[0]; gy = goal[1]; }
        } else {
          gx = goal[0]; gy = goal[1];
        }
        if (o.tick < st.blockedUntil) {
          order.throttle = -FP;
          order.steer = (u.id % 2 === 0) ? FP : -FP;
        } else {
          const mv = drive(u, gx, gy, speed);
          order.steer = mv.steer;
          order.throttle = mv.throttle;
          // arrive: ease off inside the capture radius instead of orbiting
          if (goal && dist(u.x, u.y, goal[0], goal[1]) < 1.5 * FP) order.throttle = 0;
        }
      } else if (holdPosition) {
        order.throttle = 0;
        // face the threat (front armour) or the enemy spawn when quiet
        const fx = near ? near.x : ESPAWN[0];
        const fy = near ? near.y : ESPAWN[1];
        const d = angDiff(u.heading, angleTo(u.x, u.y, fx, fy));
        if (Math.abs(d) > 160) {
          order.steer = clamp(Math.round((d / Math.max(1, spec.turnRate)) * FP), -FP, FP);
          order.throttle = Math.round(FP * 0.12); // creep to help the hull slew
        }
      }

      // ---------- weapons ----------
      const target = (focus && dist(u.x, u.y, focus.x, focus.y) <= range * 1.25) ? focus : near;
      if (target && gun.mode === "direct" && range > 0) {
        const m = memory.get(target.id);
        const dT = dist(u.x, u.y, target.x, target.y);
        // lead by shell flight time
        let aimX = target.x, aimY = target.y;
        if (m && gun.shellSpeed > 0) {
          const flight = dT / gun.shellSpeed;
          aimX = Math.round(target.x + m.vx * flight);
          aimY = Math.round(target.y + m.vy * flight);
        }
        order.aimAt = [aimX, aimY];
        const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, aimX, aimY))) <= (gun.aimTolerance || 100);
        // friendly-fire lane check (Season 3): no ally hull close to the shot line
        let laneClear = true;
        for (const ally of alive) {
          if (ally.id === u.id || ally.kind === "drone") continue;
          const t = ((ally.x - u.x) * (aimX - u.x) + (ally.y - u.y) * (aimY - u.y)) /
                    Math.max(1, dT * dT);
          if (t > 0.05 && t < 0.95) {
            const px = u.x + (aimX - u.x) * t, py = u.y + (aimY - u.y) * t;
            if (dist(ally.x, ally.y, px, py) < 1.6 * FP) { laneClear = false; break; }
          }
        }
        const steady = Math.abs(u.speed) < spec.maxSpeed * 0.35 || u.kind === "scout";
        if (u.reload === 0 && aimed && dT <= range && laneClear && steady) order.fire = true;
      } else if (spec.secondary && near && u.reload2 === 0 && nearD <= spec.secondary.maxRange) {
        order.fire = true;
      }

      orders.push(order);
    }
    return { units: orders };
  },
};
