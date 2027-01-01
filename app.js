// app.js: the page. Reads the phone's sensors, fills the screens, and keeps
// sending the chosen target's direction to the mount.
//
// The rule for the laser button: it always shows what the mount reports,
// never what the app hopes it did.

const $ = id => document.getElementById(id);

// ---------- things kept on the phone ----------

const store = {
  get(key, fallback) {
    try { return JSON.parse(localStorage.getItem('lp.' + key)) ?? fallback; }
    catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem('lp.' + key, JSON.stringify(value)); } catch { /* private mode */ }
  },
};

let here    = store.get('here', null);     // { lat, lon, height, from }
let orbit   = store.get('orbit', null);    // { omm } or { line1, line2 }, plus fetched
let recent  = store.get('recent', []);     // places
let minutes = store.get('minutes', 5);
let issRecord = null;

let target = null;                         // what's selected
let homing = false;                        // the last order was "go home"
let device = null;
let armedBefore = false;
let userTurnedOff = false;

const now = () => new Date();
const POINT_EVERY = { iss: 1000, constellation: 10000, planet: 10000, star: 10000, place: 10000 };
const KEEPALIVE_MS = 10000;                // the mount goes dark after 60 s of silence

// ---------- messages ----------

function say(text) {
  $('message').querySelector('span').textContent = text;
  $('message').hidden = !text;
}
$('message').querySelector('button').onclick = () => say('');

function note(el, text, warn) {
  el.textContent = text;
  el.hidden = !text;
  el.classList.toggle('warn', !!warn);
}

// ---------- text for directions ----------

const POINTS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
const compassPoint = az => POINTS[Math.round(az / 22.5) % 16];

function directionText(d) {
  const up = Math.abs(d.alt) < 0.05 ? 0 : d.alt;
  return `${compassPoint(d.az)} ${d.az.toFixed(0) % 360}°, ${Math.abs(up).toFixed(0)}° ${up >= 0 ? 'up' : 'down'}`;
}

function distanceText(km) {
  const f = n => Math.round(n).toLocaleString('en-US');
  return `${f(km / 1.609344)} mi (${f(km)} km)`;
}

// "40.69, -74.04" to numbers, or null.
function readCoordinates(text) {
  const m = text.trim().match(/^(-?\d+(?:\.\d+)?)\s*°?\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*°?$/);
  if (!m) return null;
  const lat = Number(m[1]), lon = Number(m[2]);
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
}

// ---------- the device ----------

function linkOn() { return !!device && device.state.link === 'on'; }

function useDevice(d) {
  if (device) device.disconnect();
  device = d;
  armedBefore = false;
  d.connect();
}

let linkBefore = 'off', limitsBefore = '', protocolChecked = false;

function deviceChanged() {
  if (!device) return;
  const s = device.state;
  const justConnected = s.link === 'on' && linkBefore !== 'on';
  linkBefore = s.link;                     // first, because refresh() can call back here
  if (justConnected) {
    protocolChecked = false;
    device.limitMinutes(minutes);
    device.refresh();
    if (target) pointNow();
    else homing = false;
  }
  // The mount has just told us how far it can turn: aim again with that.
  const limits = JSON.stringify(s.limits);
  if (limits !== limitsBefore) {
    limitsBefore = limits;
    if (target && s.link === 'on' && !tracing) pointNow();
  }
  if (s.protocol !== null && !protocolChecked) {
    protocolChecked = true;
    if (s.protocol !== PROTOCOL_VERSION)
      say(`The mount's firmware and this app don't match (${s.protocol} and ${PROTOCOL_VERSION}). Update the older one.`);
  }
  if (armedBefore && !s.armed && !userTurnedOff && s.link === 'on')
    say('The mount turned the laser off by itself: the time limit ran out, or it stopped hearing from the phone.');
  if (s.armed !== armedBefore) userTurnedOff = false;
  armedBefore = s.armed;
  showDevice();
}

$('connect').onclick = () => {
  if (device && device.state.link !== 'off') { device.disconnect(); device = null; showDevice(); return; }
  if (!MountDevice.supported()) {
    say("This browser can't use Bluetooth. On the iPhone, open this page in the Bluefy app. On a computer, use Chrome.");
    return;
  }
  useDevice(new MountDevice(deviceChanged, say));
};

$('demo').onclick = () => {
  if (device && device.demo) { device.disconnect(); device = null; showDevice(); return; }
  useDevice(new DemoDevice(deviceChanged));
  openTab('sky');
};

$('laser').onclick = () => {
  if (!linkOn()) return;
  const on = !device.state.armed;
  userTurnedOff = !on;
  device.laser(on);
};

function showDevice() {
  const s = device ? device.state : freshState();
  const on = s.link === 'on';
  $('linkText').textContent = on ? (device.demo ? 'Demo, no mount' : 'Connected')
    : s.link === 'connecting' ? 'Connecting…' : 'Not connected';
  $('connect').textContent = on ? 'Disconnect' : s.link === 'connecting' ? 'Cancel' : 'Connect';
  $('demo').textContent = device && device.demo ? 'Leave the demo' : 'Try it without the mount';
  $('mountText').textContent = on
    ? `Firmware ${s.firmware || 'unknown'}. Pan ${s.limits.pan.map(v => v.toFixed(0)).join('° to ')}°, tilt ${s.limits.tilt.map(v => v.toFixed(0)).join('° to ')}°.`
    : 'Not connected.';

  const b = $('laser');
  b.disabled = !on;
  b.textContent = s.armed ? 'Laser off' : 'Laser on';
  b.setAttribute('aria-pressed', s.armed);
  b.classList.toggle('lit', s.lit);
  b.classList.toggle('up', s.front);
  b.classList.toggle('down', !s.front);

  $('goHome').disabled = !on;
  const level = s.alt !== null && homing && !s.moving ? Math.abs(s.alt) : 0;
  $('homeNote').textContent = !on ? 'Connect to the mount first.'
    : level > 0.5 ? `The beam is ${s.alt.toFixed(1)}° above level because of the mount's travel limits. Its compass direction is still right.` : '';
  showTarget();
}

// ---------- pointing ----------

let lastSent = 0;

function shared(date) {
  return { rotation: here && starRotation(here, date), issRecord };
}

function targetDirection() {
  return target && here ? directionOf(target, here, now(), { issRecord }) : null;
}

const limitsNow = () => (device ? device.state : freshState()).limits;

// Where to really aim: at the target, or as close to it as the mount can get.
const aimFor = d => d && nearestReachable(d.az, d.alt, limitsNow());

function pointNow() {
  lastSent = Date.now();
  if (!linkOn()) return;
  const aim = aimFor(targetDirection());
  if (aim) device.point(aim.az, aim.alt);
  else device.refresh();
}

function choose(t) {
  if (!here) { say('Set your location first, in Settings.'); openTab('settings'); return; }
  stopTracing();
  tracePaused = false;
  target = t;
  homing = false;
  if (t.kind === 'place') {
    recent = [t, ...recent.filter(p => p.id !== t.id)].slice(0, 20);
    store.set('recent', recent);
  }
  pointNow();
  showTarget();
  showLists();
  keepAwake();
}

$('goHome').onclick = () => {
  stopTracing();
  target = null;
  homing = true;
  if (linkOn()) { device.home(); lastSent = Date.now(); }
  showDevice();
  showLists();
};

const timeLeft = s => `${Math.floor(s.secondsLeft / 60)}:${String(s.secondsLeft % 60).padStart(2, '0')}`;

function showTarget() {
  const s = device ? device.state : freshState();
  const d = targetDirection();
  const beam = $('beam');
  const aim = aimFor(d);
  const shown = aim || (homing && s.alt !== null ? { az: s.az, alt: s.alt } : null);
  $('targetName').textContent = target ? target.name : homing ? 'Home position' : 'Pick a target';
  $('targetDir').textContent = shown ? directionText(d || shown) : '';
  const off = d ? offsetText(aim, d) : '';
  $('targetMiss').textContent = off ? `As close as the mount can turn. ${target.name} is ${off}.` : '';
  if (shown) {
    beam.setAttribute('x2', 44 * Math.cos(shown.alt * DEG));
    beam.setAttribute('y2', -44 * Math.sin(shown.alt * DEG));
    beam.setAttribute('class', (shown.alt >= 0 ? 'up' : 'down') + (s.lit ? ' lit' : ''));
  } else beam.setAttribute('class', '');

  let text = '', warn = false;
  if (target && !d) { text = 'No orbit data yet. Get it in Settings.'; warn = true; }
  else if (s.link !== 'on') text = shown ? 'Connect to point at it' : '';
  else if (s.deadZone) { text = "The mount can't turn that far"; warn = true; }
  else if (tracing && s.lit) text = `Tracing, ${timeLeft(s)} left`;
  else if (s.moving && s.armed && !s.lit) text = 'Moving, laser dark';
  else if (s.moving) text = 'Moving';
  else if (s.lit) text = `Laser on, ${timeLeft(s)} left`;
  else if (target) text = target.kind === 'place' ? 'Pointing' : 'Tracking';
  if (!warn && target && target.kind === 'place' && d && !s.lit && !s.moving) text += (text ? ', ' : '') + distanceText(d.km);
  $('targetNote').textContent = text;
  $('targetNote').classList.toggle('warn', warn);
  showTraceBar();
}

// ---------- tracing a constellation ----------
// With the laser on: wait at the center, draw every line, go back, repeat.
// The mount draws one line at a time and reports each arrival.

let tracing = null;                        // { stopped, line, lines, complete } while it runs
let tracePaused = false;                   // the Stop button was pressed

const sleep = ms => new Promise(r => setTimeout(r, ms));

function stopTracing() {
  if (tracing) tracing.stopped = true;
  tracing = null;
}

function maybeTrace() {
  if (tracing || tracePaused || !target || target.kind !== 'constellation' || !linkOn()) return;
  const s = device.state;
  if (s.lit && !s.moving) traceFigure(target, device);
}

async function traceFigure(t, d) {
  const run = tracing = { stopped: false, line: 0, lines: 0, complete: true };
  const ok = () => !run.stopped && device === d && d.state.link === 'on' && d.state.armed;
  // Sends one move and waits for the mount to say it has arrived.
  const move = async (kind, p) => {
    const before = d.state.arrivals, started = Date.now();
    lastSent = started;
    if (kind === 'draw') d.draw(p.az, p.alt); else d.jump(p.az, p.alt);
    while (ok() && d.state.arrivals === before && Date.now() - started < 25000) await sleep(30);
    return ok() && d.state.arrivals !== before;
  };
  const wait = async ms => { for (let i = 0; i < ms && ok(); i += 100) await sleep(100); return ok(); };

  while (await wait(2500)) {
    const { strokes, complete } = figureStrokes(t, here, now(), d.state.limits);
    run.complete = complete;
    run.lines = strokes.reduce((n, s) => n + s.length - 1, 0);
    run.line = 0;
    if (!run.lines) break;
    let fine = true;
    for (const stroke of strokes) {
      fine = await move('jump', stroke[0]);
      for (let i = 1; fine && i < stroke.length; i++) {
        run.line++;
        showTarget();
        fine = await move('draw', stroke[i]);
      }
      if (!fine) break;
    }
    if (!fine) break;
    const center = aimFor(directionOf(t, here, now()));
    if (!await move('jump', center)) break;
  }
  // Ended here by itself, such as when the laser's time ran out. If it was
  // stopped for a new target, that target is already on its way.
  if (tracing === run) {
    tracing = null;
    if (!run.lines && d.state.armed) tracePaused = true;     // nothing to draw: don't keep trying
    pointNow();
    showTarget();
  }
}

function showTraceBar() {
  const show = !!target && target.kind === 'constellation' && linkOn();
  $('traceBar').hidden = !show;
  if (!show) return;
  const s = device.state;
  const { strokes, complete } = figureStrokes(target, here, now(), s.limits);
  const part = complete ? '' : ' The parts the mount can\'t turn to are left out.';
  $('traceText').textContent = !strokes.length ? "The mount can't turn far enough to trace any of it."
    : (tracing && tracing.line ? `Line ${tracing.line} of ${tracing.lines}.` : tracePaused ? 'Tracing is stopped.'
      : s.armed ? 'Tracing starts at the center.' : 'Turn the laser on to trace it.') + part;
  $('traceButton').hidden = !strokes.length || (!tracing && !tracePaused);
  $('traceButton').textContent = tracePaused ? 'Trace' : 'Stop tracing';
}

$('traceButton').onclick = () => {
  tracePaused = !tracePaused;
  if (tracePaused) { stopTracing(); pointNow(); }
  showTarget();
};

// One heartbeat for everything that repeats.
setInterval(() => {
  if (document.hidden) return;
  if (linkOn() && !tracing) {
    const every = target ? POINT_EVERY[target.kind] : KEEPALIVE_MS;
    if (Date.now() - lastSent >= every) pointNow();
  }
  maybeTrace();
  showTarget();
}, 500);

// Leaving the app stops the tracking, so the laser must not stay on.
function leaving() {
  stopTracing();
  if (linkOn() && device.state.armed) { userTurnedOff = true; device.laser(false); }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) leaving();
  else { lastSent = 0; showLists(); keepAwake(); }
});
window.addEventListener('pagehide', leaving);

// ---------- keep the screen on ----------

let wakeLock = null, awakeBy = '';
async function keepAwake() {
  // Bluefy has its own call for this. False means "don't dim".
  try {
    if (navigator.bluetooth && navigator.bluetooth.setScreenDimEnabled) {
      await navigator.bluetooth.setScreenDimEnabled(false);
      awakeBy = "Bluefy's own setting";
    }
  } catch { /* try the standard way */ }
  try {
    if (navigator.wakeLock && (!wakeLock || wakeLock.released)) wakeLock = await navigator.wakeLock.request('screen');
    if (wakeLock && !wakeLock.released) awakeBy = awakeBy || 'the standard wake lock';
  } catch { /* the phone will lock as usual, and the mount goes dark */ }
  return awakeBy;
}

// ---------- lists ----------

const sky = skyTargets();
const figures = constellationTargets();

function makeRow(t, d) {
  const li = document.createElement('li');
  const b = document.createElement('button');
  const miss = d ? angleBetween(d, aimFor(d)) : 0;
  li.className = !d ? 'blocked' : d.alt >= 0 ? 'up' : 'down';
  b.setAttribute('aria-pressed', !!target && target.id === t.id);
  const add = (cls, text) => {
    const s = document.createElement('span');
    s.className = cls;
    s.textContent = text;                  // textContent, so names can't inject HTML
    b.append(s);
  };
  add('name', t.name);
  add('dir', d ? directionText(d) : '–');
  add('sub', t.kind === 'star' ? t.constellation : t.kind === 'planet' ? kindOf(t.name)
    : t.kind === 'constellation' ? t.meaning : t.kind === 'iss' ? 'Satellite' : t.detail || '');
  add('where', !d ? (t.kind === 'iss' ? 'No orbit data yet' : '') : miss >= 0.5 ? `Closest it can turn: ${miss < 1 ? 'under 1' : Math.round(miss)}° off`
    : t.kind === 'place' ? distanceText(d.km) : d.alt >= 0 ? 'Above the horizon' : 'Through the Earth');
  b.onclick = () => choose(t);
  li.append(b);
  return li;
}

const kindOf = name => name === 'Sun' ? 'Star' : name === 'Moon' ? "Earth's moon" : 'Planet';

function showSky() {
  note($('skyNote'), here ? '' : 'Set your location in Settings to see where everything is.');
  const date = now(), sh = shared(date);
  const words = $('skyFilter').value.trim().toLowerCase();
  const rows = [];
  for (const t of sky) {
    if (words && !(t.name + ' ' + (t.constellation || '')).toLowerCase().includes(words)) continue;
    const d = here ? directionOf(t, here, date, sh) : null;
    if ($('upOnly').checked && !(d && d.alt >= 0)) continue;
    const mag = t.kind === 'planet' ? Astronomy.Illumination(t.name, date).mag : t.mag;
    rows.push([mag, t, d]);
  }
  rows.sort((a, b) => a[0] - b[0]);
  $('skyList').replaceChildren(...rows.map(([, t, d]) => makeRow(t, d)));
  if (here && !rows.length) note($('skyNote'), 'Nothing matches.');
}

function showFigures() {
  note($('figureNote'), here ? '' : 'Set your location in Settings to see where everything is.');
  const date = now(), sh = shared(date);
  const words = $('figureFilter').value.trim().toLowerCase();
  const rows = [];
  for (const t of figures) {                // already sorted, the easiest to see first
    if (words && !(t.name + ' ' + t.meaning).toLowerCase().includes(words)) continue;
    const d = here ? directionOf(t, here, date, sh) : null;
    if ($('figureUp').checked && !(d && d.alt >= 0)) continue;
    rows.push(makeRow(t, d));
  }
  $('figureList').replaceChildren(...rows);
  if (here && !rows.length) note($('figureNote'), 'Nothing matches.');
}

function showPlaces() {
  const row = p => makeRow(p, here ? placeDirection(here, p) : null);
  $('placeResults').replaceChildren(...results.map(row));
  $('placeRecent').replaceChildren(...recent.map(row));
  $('recentTitle').hidden = !recent.length;
}

function showLists() {
  if (!$('tab-sky').hidden) showSky();
  if (!$('tab-constellations').hidden) showFigures();
  if (!$('tab-places').hidden) showPlaces();
}
setInterval(() => { if (!document.hidden) showLists(); }, 10000);
$('skyFilter').oninput = showSky;
$('upOnly').onchange = showSky;
$('figureFilter').oninput = showFigures;
$('figureUp').onchange = showFigures;

// ---------- places ----------

let results = [], lastSearch = 0;
const searches = new Map();              // don't ask the same thing twice

function makePlace(name, detail, lat, lon) {
  return { id: `place:${lat.toFixed(5)},${lon.toFixed(5)}`, kind: 'place', name, detail, lat, lon, height: 0 };
}

async function searchPlaces(query) {
  const c = readCoordinates(query);
  if (c) return [makePlace(`${c.lat}, ${c.lon}`, 'Coordinates', c.lat, c.lon)];
  const key = query.toLowerCase();
  if (searches.has(key)) return searches.get(key);
  // The service allows one request a second.
  const wait = lastSearch + 1100 - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastSearch = Date.now();
  const r = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&q=' + encodeURIComponent(query));
  if (!r.ok) throw new Error('the search service answered ' + r.status);
  const found = (await r.json()).map(p => {
    const [first, ...rest] = p.display_name.split(', ');
    return makePlace(p.name || first, rest.join(', '), Number(p.lat), Number(p.lon));
  });
  searches.set(key, found);
  return found;
}

$('placeForm').onsubmit = async e => {
  e.preventDefault();
  const q = $('placeQuery').value.trim();
  if (!q) return;
  $('placeQuery').blur();                  // puts the keyboard away
  note($('placeNote'), 'Searching…');
  try {
    results = await searchPlaces(q);
    note($('placeNote'), results.length ? '' : 'Nothing found. Try a city and country.');
  } catch (err) {
    results = [];
    note($('placeNote'), `Search needs the internet, and it didn't work (${err.message}). Coordinates and recent places still do.`);
  }
  showPlaces();
};

// ---------- location ----------

function setHere(h) {
  here = h;
  store.set('here', here);
  showHere();
  showLists();
  if (target) pointNow();
}

function showHere() {
  $('hereText').textContent = here
    ? `${here.lat.toFixed(4)}, ${here.lon.toFixed(4)} (${here.from})`
    : 'Not set. The app needs it to know where everything is in your sky.';
}

function askLocation() {
  return new Promise((ok, fail) => {
    if (!navigator.geolocation) return fail(new Error('this browser has no location service'));
    navigator.geolocation.getCurrentPosition(p => ok({
      lat: p.coords.latitude, lon: p.coords.longitude, height: p.coords.altitude || 0,
      from: 'from the phone, ' + new Date().toLocaleDateString(),
    }), fail, { enableHighAccuracy: false, timeout: 20000, maximumAge: 600000 });
  });
}

$('locate').onclick = async () => {
  $('hereText').textContent = 'Looking…';
  try { setHere(await askLocation()); }
  catch (e) { showHere(); say(`Couldn't get the location (${e.message}). You can type it instead.`); }
};

$('hereForm').onsubmit = e => {
  e.preventDefault();
  const c = readCoordinates($('hereInput').value);
  if (!c) { say('Type latitude and longitude like this: 40.69, -74.04. West and south are negative.'); return; }
  setHere({ ...c, height: 0, from: 'typed in' });
  $('hereInput').value = '';
};

// ---------- space station orbit ----------

const DAY = 86400000;

function useOrbit() {
  issRecord = null;
  if (orbit) {
    try {
      const rec = orbitRecord(orbit);
      if (!rec.error) issRecord = rec;
    } catch { /* leave it empty */ }
  }
  showOrbit();
}

function showOrbit() {
  if (!issRecord) { $('orbitText').textContent = 'None yet. It needs the internet once.'; return; }
  const days = (Date.now() - orbitDate(issRecord)) / DAY;
  $('orbitText').textContent = `Measured ${days < 1 ? 'less than a day' : Math.round(days) + ' days'} ago.` +
    (days > 7 ? " That's old, so the station may be well off. Update it." : '');
}

// Asks CelesTrak, then a second service. CelesTrak updates every 2 hours and
// asks not to be called more often than that.
async function loadOrbit(force) {
  const age = orbit ? Date.now() - orbit.fetched : Infinity;
  if (age < (force ? 2 * 3600000 : DAY)) return 'recent enough already';
  const errors = [];
  for (const [name, url, read] of [
    ['CelesTrak', 'https://celestrak.org/NORAD/elements/gp.php?CATNR=25544&FORMAT=JSON', j => ({ omm: j[0] })],
    ['wheretheiss.at', 'https://api.wheretheiss.at/v1/satellites/25544/tles', j => ({ line1: j.line1, line2: j.line2 })],
  ]) {
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error('answered ' + r.status);
      const got = read(await r.json());
      const rec = orbitRecord(got);
      if (rec.error || !isFinite(orbitDate(rec))) throw new Error('sent something unreadable');
      orbit = { ...got, fetched: Date.now() };
      store.set('orbit', orbit);
      useOrbit();
      showLists();
      return 'from ' + name;
    } catch (e) { errors.push(`${name}: ${e.message}`); }
  }
  throw new Error(errors.join('; '));
}

$('orbitRefresh').onclick = async () => {
  $('orbitText').textContent = 'Updating…';
  try {
    const how = await loadOrbit(true);
    showOrbit();
    $('orbitText').textContent += ` Now ${how}.`;
  } catch (e) { showOrbit(); say(`Couldn't update the orbit (${e.message}).`); }
};

$('orbitUse').onclick = () => {
  const lines = $('orbitPaste').value.split('\n').map(l => l.trim());
  const line1 = lines.find(l => /^1 25544/.test(l)), line2 = lines.find(l => /^2 25544/.test(l));
  if (!line1 || !line2) { say('Paste both lines. They start with "1 25544" and "2 25544".'); return; }
  orbit = { line1, line2, fetched: Date.now() };
  useOrbit();
  if (!issRecord) { say("Those lines can't be read."); return; }
  store.set('orbit', orbit);
  $('orbitPaste').value = '';
  showLists();
};

// ---------- compass ----------
// The iPhone gives a magnetic heading to web pages. True north is that plus
// the declination, which depends on where you are.

let heading = null, compassOn = false;

function onHeading(e) {
  if (typeof e.webkitCompassHeading !== 'number' || e.webkitCompassAccuracy < 0) return;
  heading = { magnetic: e.webkitCompassHeading, accuracy: e.webkitCompassAccuracy };
  if (!$('tab-align').hidden) showCompass();
}

async function startCompass() {
  if (compassOn) return;
  if (typeof DeviceOrientationEvent === 'undefined') throw new Error('this browser has no compass');
  // The iPhone asks permission, and only right after a tap.
  if (DeviceOrientationEvent.requestPermission &&
      await DeviceOrientationEvent.requestPermission() !== 'granted') throw new Error('permission was refused');
  window.addEventListener('deviceorientation', onHeading);
  compassOn = true;
}

const declination = () => here ? geomag.declination(here.lat, here.lon, now()) : 0;

function trueHeading() {
  return heading && (((heading.magnetic + declination()) % 360) + 360) % 360;
}

function showCompass() {
  $('compass').hidden = !compassOn;
  if (!heading) {
    $('turnBy').textContent = '–';
    $('turnText').textContent = 'Waiting for the compass…';
    return;
  }
  const t = trueHeading();
  const off = Math.round(t > 180 ? t - 360 : t);
  $('rose').setAttribute('transform', `rotate(${-t})`);
  $('turnBy').textContent = Math.abs(off) + '°';
  $('turnText').textContent = off === 0 ? 'Pointing at true north'
    : `Turn the mount ${off > 0 ? 'left' : 'right'}, seen from above`;
  $('compassNote').textContent = `Accuracy about ±${Math.round(heading.accuracy)}°. ` +
    (here ? `Corrected ${Math.abs(declination()).toFixed(1)}° for true north.`
          : 'Set your location, or this is magnetic north, not true north.');
}

$('rose').innerHTML = ['N', 'E', 'S', 'W'].map((c, i) =>
  `<text class="${c.toLowerCase()}" transform="rotate(${i * 90})" y="-62">${c}</text>`).join('') +
  Array.from({ length: 36 }, (_, i) => `<line y1="-98" y2="${i % 9 ? -91 : -84}" class="ring" transform="rotate(${i * 10})"/>`).join('');

$('startCompass').onclick = async () => {
  try { await startCompass(); showCompass(); }
  catch (e) { say(`The compass didn't start (${e.message}).`); }
};

// ---------- phone check ----------

$('runCheck').onclick = async () => {
  const list = $('checkList');
  list.replaceChildren();
  const add = name => {
    const dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = name;
    dd.textContent = 'Checking…';
    list.append(dt, dd);
    return text => { dd.textContent = text; };
  };
  const bt = add('Bluetooth'), compass = add('Compass'), loc = add('Location'), awake = add('Screen stays on'),
        iss = add('Space station orbit'), search = add('Place search'), mem = add('Remembers settings');
  // The compass goes first: its permission question needs a fresh tap.
  const compassStarted = startCompass().then(() => '', e => e.message);

  bt(MountDevice.supported() ? 'Works' : 'Not in this browser. Open the page in Bluefy.');
  mem((() => { store.set('test', 7); return store.get('test') === 7; })() ? 'Works' : "No: you'll have to set your location each time");
  keepAwake().then(by => awake(by ? `Works, using ${by}` : 'No. The phone will lock as usual, and the laser goes off'));
  // Location before the compass result, because true north needs it.
  try { setHere(await askLocation()); loc(`Works: ${here.lat.toFixed(3)}, ${here.lon.toFixed(3)}`); }
  catch (e) { loc(`No (${e.message}). You can type it instead.`); }
  loadOrbit(true).then(how => iss('Works, ' + how), e => iss(`No (${e.message})`));
  searchPlaces('Paris, France').then(r => search(r.length ? 'Works' : 'Answered, but found nothing'), e => search(`No (${e.message})`));
  const problem = await compassStarted;
  if (problem) { compass(`No (${problem})`); return; }
  await new Promise(r => setTimeout(r, 1500));
  compass(heading ? `Works: magnetic ${heading.magnetic.toFixed(0)}°, true ${trueHeading().toFixed(0)}°. Compare with the iPhone's Compass app.`
                  : 'Started, but no heading arrives from it');
};

// ---------- tabs, settings, safety notice ----------

function openTab(name) {
  for (const b of document.querySelectorAll('nav button')) {
    const on = b.dataset.tab === name;
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    $('tab-' + b.dataset.tab).hidden = !on;
  }
  document.querySelector('main').scrollTop = 0;
  showLists();
  if (name === 'align') showCompass();
  if (name === 'settings') { showHere(); showOrbit(); }
}
for (const b of document.querySelectorAll('nav button')) b.onclick = () => openTab(b.dataset.tab);

$('minutes').value = minutes;
$('minutes').onchange = () => {
  minutes = Number($('minutes').value);
  store.set('minutes', minutes);
  if (linkOn()) device.limitMinutes(minutes);
};

$('safetyOk').onclick = () => { store.set('safetySeen', true); $('safety').close(); };
$('showSafety').onclick = () => $('safety').showModal();
$('safety').addEventListener('cancel', e => { if (!store.get('safetySeen', false)) e.preventDefault(); });

// ---------- start ----------

useOrbit();
showHere();
openTab(here ? 'sky' : 'settings');
showDevice();
if (!store.get('safetySeen', false)) $('safety').showModal();
loadOrbit(false).catch(() => {});          // quietly; the ISS row says if it's missing
