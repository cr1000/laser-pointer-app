// device.js: talks to the mount. DESIGN 7 describes the protocol.
//
// Two versions with the same functions: MountDevice for the real mount,
// DemoDevice for trying the app without it. The app doesn't need to know
// which one it has. That's the point of putting them in classes: app.js calls
// device.point(...) and whichever object is in `device` does its own version.
//
// Both report through one function, onChange(), after updating `state`.

const PROTOCOL_VERSION = 2;            // must match config.h in the firmware
const UUID_SERVICE = '7d0a0001-5b1e-4c0f-9a53-2f6c1e84b7a1';
const UUID_CMD     = '7d0a0002-5b1e-4c0f-9a53-2f6c1e84b7a1';
const UUID_STATUS  = '7d0a0003-5b1e-4c0f-9a53-2f6c1e84b7a1';

function freshState() {
  return {
    link: 'off',                       // off, connecting, on
    lit: false,                        // a laser is on right now
    armed: false,                      // on was asked for; dark while moving
    front: true,                       // front = green, back = red
    moving: false,
    secondsLeft: 0,
    arrivals: 0,                       // counts the moves it has finished
    deadZone: false,                   // it refused the last target
    az: null, alt: null,               // where it last said it points
    limits: { pan: [-85.5, 85.5], tilt: [4.3, 175.7], trim: [0, 0] },   // until it reports its own
    firmware: '',
    protocol: null,
  };
}

class MountDevice {
  constructor(onChange, onError) {
    this.onChange = onChange;
    this.onError = onError;            // called with a sentence for the user
    this.state = freshState();
    this.queue = [];                   // commands waiting to be sent
    this.sending = false;
    this.wanted = false;               // false after the user disconnects
  }

  static supported() { return !!(navigator.bluetooth && navigator.bluetooth.requestDevice); }

  async connect() {
    this.wanted = true;
    this.set({ link: 'connecting' });
    try {
      this.bt = await navigator.bluetooth.requestDevice({ filters: [{ services: [UUID_SERVICE] }] });
    } catch (e) {
      this.set({ link: 'off' });
      // Closing the picker is also reported as an error, but isn't one.
      if (e.name !== 'NotFoundError' && e.name !== 'AbortError') this.onError('Bluetooth: ' + e.message);
      return;
    }
    this.bt.addEventListener('gattserverdisconnected', () => this.lost());
    await this.open(1);
  }

  // Opens the link to the chosen mount, trying again a few times.
  async open(tries) {
    this.set({ link: 'connecting' });
    for (let i = 0; i < tries && this.wanted; i++) {
      try {
        if (i) await new Promise(r => setTimeout(r, 1500 * i));
        const server = await this.bt.gatt.connect();
        const service = await server.getPrimaryService(UUID_SERVICE);
        this.cmd = await service.getCharacteristic(UUID_CMD);
        const status = await service.getCharacteristic(UUID_STATUS);
        // Some browsers hand back the same object on a reconnect, so remove
        // the old listener first, or every line would be handled twice.
        this.listener = this.listener || (e => this.receive(e));
        status.removeEventListener('characteristicvaluechanged', this.listener);
        status.addEventListener('characteristicvaluechanged', this.listener);
        await status.startNotifications();
        if (!this.wanted) { this.bt.gatt.disconnect(); return; }
        this.queue = [];
        this.set({ link: 'on' });
        return;
      } catch (e) {
        this.lastError = e;
      }
    }
    this.set({ link: 'off' });
    if (this.wanted) this.onError("Couldn't connect to the mount. Check that it has power and is nearby, then try again.");
  }

  lost() {
    const was = this.state.link;
    this.queue = [];
    // The mount switches its laser off by itself when the link drops.
    this.state = { ...freshState(), limits: this.state.limits };
    this.onChange();
    if (this.wanted && was === 'on') this.open(5);
  }

  disconnect() {
    this.wanted = false;
    if (this.bt && this.bt.gatt.connected) this.bt.gatt.disconnect();
    else this.lost();
  }

  receive(event) {
    const line = new TextDecoder().decode(event.target.value).trim();
    if (readStatusLine(this.state, line)) this.onChange();
  }

  set(changes) { Object.assign(this.state, changes); this.onChange(); }

  // Bluetooth allows one write at a time, so commands wait in a queue. Only
  // the newest direction matters, and laser off goes ahead of everything.
  send(command) {
    if (this.state.link !== 'on') return;
    if ('PHJD'.includes(command[0]))
      this.queue = this.queue.filter(c => !'PHJD'.includes(c[0]));
    if (command === 'L 0') this.queue = ['L 0', ...this.queue.filter(c => c[0] !== 'L')];
    else this.queue.push(command);
    this.pump();
  }

  async pump() {
    if (this.sending) return;
    this.sending = true;
    let failures = 0;
    while (this.queue.length) {
      const command = this.queue.shift();
      try {
        const bytes = new TextEncoder().encode(command);
        if (this.cmd.writeValueWithResponse) await this.cmd.writeValueWithResponse(bytes);
        else await this.cmd.writeValue(bytes);
        failures = 0;
      } catch (e) {
        if (this.state.link !== 'on') break;
        if (++failures < 3) { this.queue.unshift(command); await new Promise(r => setTimeout(r, 100)); continue; }
        // Can't get through. Dropping the link makes the mount go dark.
        this.onError('The mount stopped answering, so the app disconnected. If a laser is still on, unplug the mount.');
        this.sending = false;
        this.disconnect();
        return;
      }
    }
    this.sending = false;
  }

  point(az, alt) { this.send(`P ${az.toFixed(2)} ${alt.toFixed(2)}`); }
  // Jump is always dark on the way. Draw is a slow line with the laser on.
  jump(az, alt)  { this.send(`J ${az.toFixed(2)} ${alt.toFixed(2)}`); }
  draw(az, alt)  { this.send(`D ${az.toFixed(2)} ${alt.toFixed(2)}`); }
  home()         { this.send('H'); }
  laser(on)      { this.send(on ? 'L 1' : 'L 0'); }
  limitMinutes(n) { this.send('T ' + n); }
  refresh()      { this.send('?'); }
}

// Reads one line from the mount into `state`. False if it means nothing to us.
function readStatusLine(state, line) {
  const w = line.split(/\s+/);
  switch (w[0]) {
    case 'S':
      state.front = w[1] !== 'B';
      state.lit = w[2] === '1';
      state.armed = w[3] === '1';
      state.moving = w[4] === '1';
      state.secondsLeft = Number(w[5]) || 0;
      state.deadZone = w[1] === '-';
      return true;
    case 'A':
      state.az = Number(w[1]);
      state.alt = Number(w[2]);
      state.arrivals++;
      return true;
    case 'R':
      state.limits[w[1] === 'P' ? 'pan' : w[1] === 'T' ? 'tilt' : 'trim'] = [Number(w[2]), Number(w[3])];
      return true;
    case 'V':
      state.protocol = Number(w[1]);
      state.firmware = w[2] || '';
      return true;
    case 'OK':
      if (w[1] && 'PHJD'.includes(w[1])) state.deadZone = false;
      return true;
    case 'ERR':
      if (w.includes('DEAD_ZONE')) state.deadZone = true;
      else console.warn('The mount refused a command:', line);
      return true;
  }
  return false;
}

// A pretend mount that behaves like the firmware: same limits, same dead
// zones, about the same speed, dark during big moves, same time limits.
class DemoDevice {
  constructor(onChange) {
    this.onChange = onChange;
    this.state = freshState();
    this.demo = true;
    this.pose = { front: true, pan: 0, tilt: 4.3 };
    this.minutes = 5;
  }
  async connect() {
    Object.assign(this.state, { link: 'on', firmware: 'demo', protocol: PROTOCOL_VERSION });
    this.arrive();
    this.timer = setInterval(() => this.tick(), 250);
    this.onChange();
  }
  disconnect() {
    clearInterval(this.timer);
    clearTimeout(this.moveTimer);
    this.state = freshState();
    this.onChange();
  }
  tick() {
    const s = this.state;
    if (s.armed) {
      s.secondsLeft = Math.max(0, Math.ceil((this.armedUntil - Date.now()) / 1000));
      if (!s.secondsLeft) s.armed = false;
    }
    this.light();
  }
  light() {
    const s = this.state;
    s.lit = s.armed && !this.dark && !s.deadZone;
    this.onChange();
  }
  goTo(p, dark) {
    const size = Math.max(Math.abs(p.pan - this.pose.pan), Math.abs(p.tilt - this.pose.tilt));
    if (p.front !== this.pose.front || size > 5 || dark) this.dark = true;
    clearTimeout(this.moveTimer);
    this.pose = p;
    this.state.front = p.front;
    this.state.deadZone = false;
    if (this.dark) {
      this.state.moving = true;
      this.moveTimer = setTimeout(() => this.arrive(), 400 + size / 60 * 1000);
    } else this.arrive();
    this.light();
  }
  arrive() {
    let { front, pan, tilt } = this.pose;
    if (tilt > 90) { pan += 180; tilt = 180 - tilt; }
    if (!front) { pan += 180; tilt = -tilt; }
    Object.assign(this.state, { az: ((pan % 360) + 360) % 360, alt: tilt, moving: false });
    this.state.arrivals++;
    this.dark = false;
    this.light();
  }
  point(az, alt) { this.aim(az, alt, false); }
  jump(az, alt)  { this.aim(az, alt, true); }
  draw(az, alt) {
    // Lit all the way, at the speed the firmware uses, 5 degrees a second.
    clearTimeout(this.moveTimer);
    const seconds = angleBetween(this.state, { az, alt }) / 5;
    const best = posesFor(az, alt, this.state.limits)[0];
    if (!best) { this.state.deadZone = true; this.light(); return; }
    this.state.moving = true;
    this.moveTimer = setTimeout(() => { this.pose = best; this.arrive(); }, seconds * 1000);
    this.light();
  }
  aim(az, alt, dark) {
    const cost = p => Math.max(Math.abs(p.pan - this.pose.pan), Math.abs(p.tilt - this.pose.tilt));
    const best = posesFor(az, alt, this.state.limits).sort((a, b) => cost(a) - cost(b))[0];
    if (best) this.goTo(best, dark);
    else { this.state.deadZone = true; this.light(); }
  }
  home() { this.goTo({ front: true, pan: 0, tilt: Math.max(0, this.state.limits.tilt[0]) }); }
  laser(on) {
    this.state.armed = on;
    this.armedUntil = Date.now() + this.minutes * 60000;
    this.tick();
  }
  limitMinutes(n) { this.minutes = n; }
  refresh() { this.onChange(); }
}
