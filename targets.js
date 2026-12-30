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
    case 'star':   return starDirection(target, shared.rotation || starRotation(here, date), date);
    case 'iss':    return shared.issRecord ? issDirection(shared.issRecord, here, date) : null;
    case 'place':  return placeDirection(here, target);
  }
  return null;
}

// ---------- can the mount reach it? ----------

// The same rule as solvePose() in the firmware: green front laser above the
// horizon, red back laser below, each with a normal and a flipped pose.
// Returns the poses that fit, [{ front, pan, tilt }].
function posesFor(az, alt, limits) {
  const wrap = d => { d = ((d % 360) + 360) % 360; return d > 180 ? d - 360 : d; };
  const all = alt >= 0
    ? [{ front: true, pan: wrap(az), tilt: alt }, { front: true, pan: wrap(az + 180), tilt: 180 - alt }]
    : [{ front: false, pan: wrap(az + 180), tilt: -alt }, { front: false, pan: wrap(az), tilt: 180 + alt }];
  return all.filter(p => p.pan >= limits.pan[0] && p.pan <= limits.pan[1] &&
                         p.tilt >= limits.tilt[0] && p.tilt <= limits.tilt[1]);
}

const canReach = (az, alt, limits) => posesFor(az, alt, limits).length > 0;
