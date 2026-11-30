// No DOM media element or browser decoder is involved in this facade.
let generation = Date.now() * 1000;
const nextToken = () => ++generation;
const abort = () => new DOMException('Native audio request superseded', 'AbortError');
const finite = (value) => Number.isFinite(value) ? Math.max(0, value) : 0;

export class NativeMedia extends EventTarget {
  constructor(bridge, volume = 0.15) {
    super();
    this.bridge = bridge;
    this.token = nextToken();
    this._src = '';
    this._volume = volume;
    this._rate = 1;
    this._muted = false;
    this._position = 0;
    this.duration = NaN;
    this.readyState = 0;
    this.paused = true;
    this.ended = false;
    this.seeking = false;
    this.loop = false;
    this.error = null;
    this.preload = 'metadata';
    this.buffered = { length: 0, start() { throw new RangeError(); }, end() { throw new RangeError(); } };
    this._loaded = false;
    this._pending = null;
    this._intent = 0;
    this._polling = false;
    this._buffering = false;
    this.nextCrossfade = 0;
    this._crossfade = 0;
  }
  prepareTransition(seconds) {
    if (!this._loaded || this.paused || this.ended || !Number.isFinite(seconds) || seconds <= 0) return false;
    this.nextCrossfade = Math.min(30, seconds);
    return true;
  }
  emit(name) { this.dispatchEvent(new Event(name)); }
  get src() { return this._src; }
  set src(value) {
    const seconds = value ? this.nextCrossfade : 0;
    if (seconds > 0) {
      // Invalidate facade work without silencing the outgoing native sink.
      this.token = nextToken();
      ++this._intent;
      this.nextCrossfade = 0;
      this._crossfade = seconds;
      this._loaded = false;
      this._pending = null;
      this._position = 0;
      this.duration = NaN;
      this.readyState = 0;
      this.paused = true;
      this.ended = false;
      this.error = null;
      this._buffering = false;
    } else {
      this.stop();
    }
    this._src = String(value || '');
  }
  get currentSrc() { return this.src; }
  getAttribute(name) { return name === 'src' ? this.src || null : null; }
  removeAttribute(name) { if (name === 'src') this.src = ''; }
  get playbackRate() { return this._rate; }
  set playbackRate(value) {
    if (![0.5, 0.75, 1, 1.25, 1.5, 2].includes(value) || value === this._rate) return;
    this._rate = value;
    if (this._loaded) {
      const token = this.token;
      this.control('rate', value).catch((error) => this.report(error, token));
    }
    this.emit('ratechange');
  }
  get currentTime() { return this._position; }
  set currentTime(value) {
    this._position = finite(value);
    if (this._loaded) {
      this.emit('seeking');
      const token = this.token;
      this.control('seek', this._position).then(() => { if (token === this.token) this.emit('seeked'); }).catch(() => {});
    }
    this.emit('timeupdate');
  }
  get volume() { return this._volume; }
  set volume(value) {
    if (!Number.isFinite(value)) return;
    this._volume = Math.max(0, Math.min(1, value));
    this.syncVolume();
  }
  get muted() { return this._muted; }
  set muted(value) { this._muted = Boolean(value); this.syncVolume(); }
  get gain() { return this.muted ? 0 : this.volume; }
  syncVolume() {
    if (this._loaded) this.control('volume', this.gain).catch(() => {});
    this.emit('volumechange');
  }
  async control(action, value = null) {
    const token = this.token;
    const result = await this.bridge.control({ token, action, value });
    if (token !== this.token) throw abort();
    return result;
  }
  report(error, token) {
    if (token !== this.token || error?.name === 'AbortError') return;
    this.error = { code: 3, message: String(error) };
    this.emit('error');
  }
  async prepare() {
    if (this._pending) return this._pending;
    if (this._loaded) return;
    if (!this.src) throw new DOMException('No native audio source', 'NotSupportedError');
    const token = this.token;
    const crossfade = this._crossfade;
    this.emit('loadstart');
    this._pending = (async () => {
      await this._fence;
      if (token !== this.token) throw abort();
      await this.bridge.load({ token, url: this.src, volume: this.gain, position: this.currentTime, autoplay: false, crossfade });
      if (token !== this.token) throw abort();
      this._loaded = true;
      // Metadata listeners may restore position. Await their seek before resume.
      const status = await this.bridge.status();
      if (token !== this.token) throw abort();
      if (status?.token === token) this.duration = finite(status.duration);
      this._buffering = Boolean(status?.buffering);
      this.readyState = this._buffering ? 2 : 4;
      this.emit('durationchange');
      this.emit('loadedmetadata');
      // A seek cancels the outgoing tail; normal transition preparation must not.
      if (!crossfade) await this.control('seek', this.currentTime);
      await this.control('volume', this.gain);
      await this.control('rate', this.playbackRate);
      this.emit('loadeddata');
      this.emit(this._buffering ? 'waiting' : 'canplay');
    })();
    try { await this._pending; }
    finally { if (token === this.token) this._pending = null; }
  }
  load() {
    if (!this.src) { this.stop(); return; }
    const token = this.token;
    return this.prepare().catch((error) => this.report(error, token));
  }
  async play() {
    if (this.ended) {
      const source = this.src;
      this.src = source;
    }
    const token = this.token;
    const intent = ++this._intent;
    try {
      await this.prepare();
      if (token !== this.token || intent !== this._intent) throw abort();
      await this.control('resume');
      if (token !== this.token || intent !== this._intent) throw abort();
      this.paused = false;
      this.ended = false;
      this.emit('play');
      this.emit(this._buffering ? 'waiting' : 'playing');
    } catch (error) {
      if (token !== this.token || intent !== this._intent) throw abort();
      this.report(error, token);
      throw error;
    }
  }
  pause() {
    if (this._crossfade && !this._loaded) { this.stop(); return; }
    this.nextCrossfade = 0;
    ++this._intent;
    this.paused = true;
    // Fence an in-flight resume with a later pause on the same native token.
    this.control('pause').catch(() => {});
    this.emit('pause');
  }
  stop() {
    this.nextCrossfade = 0;
    this._crossfade = 0;
    this.token = nextToken();
    ++this._intent;
    // Cancel is issued immediately, not chained behind a slow decoder load.
    const token = this.token;
    this._fence = Promise.resolve(this.bridge.cancel({ token }));
    this._fence.catch((error) => this.report(error, token));
    this._src = '';
    this._loaded = false;
    this._pending = null;
    this._position = 0;
    this.duration = NaN;
    this.readyState = 0;
    this.paused = true;
    this.ended = false;
    this.error = null;
    this._buffering = false;
    this.emit('pause');
    this.emit('emptied');
  }
  async poll() {
    if (this._polling || this._pending || !this._loaded) return;
    this._polling = true;
    const token = this.token;
    const intent = this._intent;
    try {
      const status = await this.bridge.status();
      if (token !== this.token || status?.token !== token || intent !== this._intent) return;
      if (status.error) {
        if (this.error?.message !== status.error) this.report(status.error, token);
        return;
      }
      const buffering = Boolean(status.buffering);
      if (buffering !== this._buffering) {
        this._buffering = buffering;
        this.readyState = buffering ? 2 : 4;
        if (buffering) { if (!this.paused) this.emit('waiting'); }
        else { this.emit('canplay'); if (!this.paused) this.emit('playing'); }
      }
      this._position = finite(status.position);
      const duration = finite(status.duration);
      if (duration !== this.duration) { this.duration = duration; this.emit('durationchange'); }
      this.emit('timeupdate');
      if (status.ended && !buffering && !this.ended && !this.paused) {
        this.ended = true;
        this.paused = true;
        if (this.loop) { void this.play().catch(() => {}); }
        else this.emit('ended');
      } else if (!status.ended) {
        const paused = !status.playing || status.paused;
        if (paused !== this.paused) {
          this.paused = paused;
          this.emit(paused ? 'pause' : buffering ? 'waiting' : 'playing');
        }
      }
    } catch (error) { this.report(error, token); }
    finally { this._polling = false; }
  }
}
