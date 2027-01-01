// targets.js: the math. Where is a target right now, as azimuth and altitude?
//
// Azimuth: degrees clockwise from true north. Altitude: degrees above the
// horizon, negative = below it, so the laser points through the Earth.
// Nothing here touches the page or Bluetooth.

const DEG = Math.PI / 180;

// WGS84, the standard model of the Earth's slightly squashed shape.
const EARTH_A = 6378137.0;
const EARTH_E2 = 6.69437999014e-3;

// ---------- places on Earth (DESIGN 8.4) ----------

// Latitude, longitude, height to meters from the Earth's center.
function earthXYZ(p) {
  const lat = p.lat * DEG, lon = p.lon * DEG, h = p.height || 0;
  const n = EARTH_A / Math.sqrt(1 - EARTH_E2 * Math.sin(lat) ** 2);
  return {
    x: (n + h) * Math.cos(lat) * Math.cos(lon),
    y: (n + h) * Math.cos(lat) * Math.sin(lon),
    z: (n * (1 - EARTH_E2) + h) * Math.sin(lat),
  };
}

// The straight line from here to there, through the Earth.
function placeDirection(here, there) {
  const a = earthXYZ(here), b = earthXYZ(there);
  const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
  const lat = here.lat * DEG, lon = here.lon * DEG;
  const e = -Math.sin(lon) * dx + Math.cos(lon) * dy;
  const n = -Math.sin(lat) * Math.cos(lon) * dx - Math.sin(lat) * Math.sin(lon) * dy + Math.cos(lat) * dz;
  const u = Math.cos(lat) * Math.cos(lon) * dx + Math.cos(lat) * Math.sin(lon) * dy + Math.sin(lat) * dz;
  return {
    az: (Math.atan2(e, n) / DEG + 360) % 360,
    alt: Math.atan2(u, Math.hypot(e, n)) / DEG,
    km: Math.hypot(dx, dy, dz) / 1000,
  };
}

// ---------- sky ----------

const PLANETS = ['Sun', 'Moon', 'Mercury', 'Venus', 'Mars', 'Jupiter', 'Saturn', 'Uranus', 'Neptune'];

function observerFor(here) {
  return new Astronomy.Observer(here.lat, here.lon, here.height || 0);
}

// The air bends light, so things near the horizon look higher than they are.
// That only makes sense for what's above the horizon.
function withRefraction(alt) {
  return alt > 0 ? alt + Astronomy.Refraction('normal', alt) : alt;
}

function planetDirection(body, here, date) {
  const obs = observerFor(here);
  const eq = Astronomy.Equator(body, date, obs, true, true);
  const h = Astronomy.Horizon(date, obs, eq.ra, eq.dec, null);
  return { az: h.azimuth, alt: withRefraction(h.altitude) };
}

// One rotation turns every star's fixed J2000 position into a direction here
// and now. It includes the slow wobble of the Earth's axis since 2000.
function starRotation(here, date) {
  return Astronomy.Rotation_EQJ_HOR(date, observerFor(here));
}

function starDirection(star, rotation, date) {
  const ra = star.ra * DEG, dec = star.dec * DEG;
  const v = new Astronomy.Vector(Math.cos(dec) * Math.cos(ra), Math.cos(dec) * Math.sin(ra),
                                 Math.sin(dec), Astronomy.MakeTime(date));
  const s = Astronomy.HorizonFromVector(Astronomy.RotateVector(rotation, v), null);
  return { az: s.lon, alt: withRefraction(s.lat) };
}

// ---------- the space station ----------

// `orbit` is what loadOrbit() in app.js keeps: { omm } from CelesTrak, or
// { line1, line2 } in the older two-line format.
function orbitRecord(orbit) {
  return orbit.omm ? satellite.json2satrec(orbit.omm)
                   : satellite.twoline2satrec(orbit.line1, orbit.line2);
}

function orbitDate(rec) {              // when the orbit was measured
  return new Date((rec.jdsatepoch + (rec.jdsatepochF || 0) - 2440587.5) * 86400000);
}

function issDirection(rec, here, date) {
  const pv = satellite.propagate(rec, date);
  if (!pv || !pv.position) return null;
  const ecf = satellite.eciToEcf(pv.position, satellite.gstime(date));
  const look = satellite.ecfToLookAngles(
    { latitude: here.lat * DEG, longitude: here.lon * DEG, height: (here.height || 0) / 1000 }, ecf);
  return {
    az: (look.azimuth / DEG + 360) % 360,
    alt: withRefraction(look.elevation / DEG),
    km: look.rangeSat,
  };
}

// ---------- the list ----------

function skyTargets() {
  const list = PLANETS.map(name => ({ id: 'planet:' + name, kind: 'planet', name }));
  list.push({ id: 'iss', kind: 'iss', name: 'Space Station (ISS)', mag: -3 });
  for (const [name, constellation, mag, ra, dec] of STARS)
    list.push({ id: 'star:' + name, kind: 'star', name, constellation, mag, ra, dec });
  return list;
}

// Direction of any target, or null if it isn't known (no orbit data yet).
// `shared` lets a whole list reuse the star rotation and the orbit record.
function directionOf(target, here, date, shared = {}) {
  switch (target.kind) {
    case 'planet': return planetDirection(target.name, here, date);
    case 'constellation':
    case 'star':   return starDirection(target, shared.rotation || starRotation(here, date), date);
    case 'iss':    return shared.issRecord ? issDirection(shared.issRecord, here, date) : null;
    case 'place':  return placeDirection(here, target);
  }
  return null;
}

// ---------- constellations ----------

// A direction as an arrow of length 1: east, north, up.
const toVector = (az, alt) => [Math.cos(alt * DEG) * Math.sin(az * DEG),
                               Math.cos(alt * DEG) * Math.cos(az * DEG), Math.sin(alt * DEG)];
const toDirection = v => ({ az: (Math.atan2(v[0], v[1]) / DEG + 360) % 360,
                            alt: Math.atan2(v[2], Math.hypot(v[0], v[1])) / DEG });
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

// Angle between two directions. atan2 keeps it accurate for tiny angles.
function angleBetween(a, b) {
  const u = toVector(a.az, a.alt), v = toVector(b.az, b.alt);
  const cross = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  return Math.atan2(Math.hypot(...cross), dot(u, v)) / DEG;
}

function constellationTargets() {
  return CONSTELLATIONS.map(([name, meaning, rank, lines]) => {
    const chains = lines.map(l => Array.from({ length: l.length / 2 }, (_, i) => ({ ra: l[2 * i], dec: l[2 * i + 1] })));
    // The center: the average of its stars, counting each star once.
    const stars = [...new Map(chains.flat().map(s => [s.ra + ',' + s.dec, s])).values()];
    const sum = [0, 0, 0];
    for (const s of stars) toVector(s.ra, s.dec).forEach((x, i) => { sum[i] += x; });
    const center = toDirection(sum);       // same math: ra plays azimuth, dec altitude
    return { id: 'constellation:' + name, kind: 'constellation', name, meaning, rank, chains, ra: center.az, dec: center.alt };
  });
}

// The figure as strokes the mount can really draw, in directions for here and
// now: [[{ az, alt }, ...], ...]. Between strokes the laser goes dark. A line
// is cut where the mount can't reach or the laser would change color.
// `complete` is false if anything was cut off.
function figureStrokes(target, here, date, limits) {
  const rotation = starRotation(here, date);
  const strokes = [];
  let complete = true;
  const side = d => !canReach(d.az, d.alt, limits) ? 'no' : d.alt >= 0 ? 'green' : 'red';
  for (const chain of target.chains) {
    const points = chain.map(s => starDirection(s, rotation, date));
    let stroke = null, was = 'no';
    const end = () => { if (stroke && stroke.length > 1) strokes.push(stroke); stroke = null; };
    for (let i = 0; i < points.length - 1; i++) {
      // Walk along the line in half-degree steps and watch for a change.
      const a = points[i], b = points[i + 1];
      const n = Math.max(1, Math.ceil(angleBetween(a, b) / 0.5));
      const u = toVector(a.az, a.alt), v = toVector(b.az, b.alt), w = angleBetween(a, b) * DEG;
      let last = null;
      for (let k = i && was !== 'no' ? 1 : 0; k <= n; k++) {
        const p = k / n;
        const d = k === 0 ? a : k === n ? b : toDirection(u.map((x, j) =>
          (Math.sin((1 - p) * w) * x + Math.sin(p * w) * v[j]) / Math.sin(w)));
        const now = side(d);
        if (now !== was) {
          if (stroke && last) stroke.push(last);   // the last point that worked
          end();
          if (now !== 'no') stroke = [d];
        }
        if (now === 'no') complete = false;
        was = now;
        last = now === 'no' ? null : d;
      }
      if (stroke && last && stroke[stroke.length - 1] !== last) stroke.push(last);
    }
    end();
  }
  return { strokes, complete };
}

// ---------- can the mount reach it? ----------

// The same rule as solvePose() in the firmware: green front laser above the
// horizon, red back laser below, each with a normal and a flipped pose.
// Returns the poses that fit, [{ front, pan, tilt }].
function posesFor(az, alt, limits) {
  const wrap = d => { d = ((d % 360) + 360) % 360; return d > 180 ? d - 360 : d; };
  const [tp, tt] = limits.trim || [0, 0];
  const all = alt >= 0
    ? [{ front: true, pan: wrap(az), tilt: alt }, { front: true, pan: wrap(az + 180), tilt: 180 - alt }]
    : [{ front: false, pan: wrap(az + 180 + tp), tilt: -alt + tt }, { front: false, pan: wrap(az + tp), tilt: 180 + alt + tt }];
  return all.filter(p => p.pan >= limits.pan[0] && p.pan <= limits.pan[1] &&
                         p.tilt >= limits.tilt[0] && p.tilt <= limits.tilt[1]);
}

const canReach = (az, alt, limits) => posesFor(az, alt, limits).length > 0;

// The closest direction to (az, alt) that the mount can reach with the same
// laser, so the color still tells above from below the horizon.
function nearestReachable(az, alt, limits) {
  if (canReach(az, alt, limits)) return { az, alt };
  const front = alt >= 0;
  const [tp, tt] = front || !limits.trim ? [0, 0] : limits.trim;
  const EDGE = 0.1;                        // stay inside: the mount reports its limits rounded
  const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
  const pan = [limits.pan[0] - tp + EDGE, limits.pan[1] - tp - EDGE];
  const tilt = [Math.max(EDGE, limits.tilt[0] - tt + EDGE), Math.min(180 - EDGE, limits.tilt[1] - tt - EDGE)];
  // Work with the front laser. The red one points exactly the other way.
  const want = toVector(az, alt).map(x => front ? x : -x);
  let best = null, closest = -2;
  // The closest spot is straight above or below it, or at an end of the pan.
  for (const p of [az, az + 180, ...pan]) {
    const phi = ((p % 360) + 540) % 360 - 180;
    if (phi < pan[0] - 1e-6 || phi > pan[1] + 1e-6) continue;
    const ahead = [Math.sin(phi * DEG), Math.cos(phi * DEG)];
    const ideal = ((Math.atan2(want[2], want[0] * ahead[0] + want[1] * ahead[1]) / DEG) + 360) % 360;
    for (const t of [clamp(ideal, ...tilt), ...tilt]) {
      const v = [Math.cos(t * DEG) * ahead[0], Math.cos(t * DEG) * ahead[1], Math.sin(t * DEG)];
      if (dot(v, want) > closest) { closest = dot(v, want); best = v; }
    }
  }
  return toDirection(best.map(x => front ? x : -x));
}

// Where the real target is, seen along the beam: "3° lower and 2° to the
// right". Empty if it's less than half a degree off.
function offsetText(beam, real) {
  const up = toVector(beam.az, beam.alt + 90), right = toVector(beam.az + 90, 0);
  const v = toVector(real.az, real.alt), ahead = dot(v, toVector(beam.az, beam.alt));
  const u = Math.atan2(dot(v, up), ahead) / DEG, r = Math.atan2(dot(v, right), ahead) / DEG;
  const amount = x => Math.abs(x) < 1 ? 'less than 1°' : `${Math.round(Math.abs(x))}°`;
  const parts = [];
  if (Math.abs(u) >= 0.5) parts.push(`${amount(u)} ${u > 0 ? 'higher' : 'lower'}`);
  if (Math.abs(r) >= 0.5) parts.push(`${amount(r)} to the ${r > 0 ? 'right' : 'left'}`);
  return parts.join(' and ');
}
