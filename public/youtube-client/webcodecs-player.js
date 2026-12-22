/*
 * WCPlayer — WebCodecs player (v2 engine).
 *
 * Demuxes fragmented MP4 with mp4box.js (BSD-3-Clause, vendored
 * beside this file) and decodes H.264/AAC with WebCodecs,
 * rendering video to <canvas> and audio through WebAudio. The
 * bytes come from whatever the server hands it — direct files,
 * the HLS fMP4 feeder, or the live remux pipe — and some of
 * those paths remux or transcode server-side before the bytes
 * reach here; this file only demuxes and decodes what arrives.
 * No <video> element is used, so nothing here is affected by
 * the car's out-of-Park video pause.
 *
 * Clean-room implementation written for this project.
 *
 * API:
 *   var p = new WCPlayer(canvas, hooks);
 *   hooks: { onFirstFrame(), onEnded(), onError(err),
 *            onBuffering(bool), onAudioState(state) }
 *   p.load(streamInfo, startSec, { paused }) — streamInfo as
 *     /api/v2 returns it; paused loads (and draws the first
 *     frame) without ever starting the clock
 *   p.play() / p.pause() / p.seekTo(sec) / p.destroy()
 *   p.position() / p.bufferedAhead() / p.setVolume(0..1) / p.stats()
 *   p.paused (bool)
 *   p.audioState() — 'running' | 'suspended' (context blocked,
 *     clock frozen: call p.resumeAudio() from a tap) |
 *     'unavailable' (no audio track/decoder; video continues) |
 *     'pending' (track not ready yet)
 */
(function () {
  'use strict';

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  var FREQ_INDEX = { 96000: 0, 88200: 1, 64000: 2, 48000: 3, 44100: 4, 32000: 5, 24000: 6, 22050: 7, 16000: 8, 12000: 9, 11025: 10, 8000: 11, 7350: 12 };

  // AudioSpecificConfig (the WebCodecs description for AAC) built
  // from the codec parameters: objectType(5) | freqIndex(4) | chans(4).
  function buildASC(objectType, sampleRate, channels) {
    var fi = FREQ_INDEX[sampleRate];
    if (fi == null) fi = 4;
    var v = (objectType << 11) | (fi << 7) | ((channels || 2) << 3);
    return new Uint8Array([(v >> 8) & 0xff, v & 0xff]);
  }

  // Serialize an mp4box box (avcC/hvcC) to its payload bytes.
  function boxPayload(box) {
    var DS = window.MP4Box && window.MP4Box.DataStream;
    if (!box || !DS) return null;
    var ds = new DS(undefined, 0, DS.BIG_ENDIAN);
    box.write(ds);
    return new Uint8Array(ds.buffer, 8); // skip size+type header
  }

  // Build an AVCDecoderConfigurationRecord from mp4box's parsed avcC box.
  // This exists because the browser build of mp4box does NOT expose
  // MP4Box.DataStream on its global (the Node/CommonJS build does), so
  // boxPayload() returns null in the browser — and a VideoDecoder
  // configured without this description rejects every AVCC chunk
  // ("A key frame is required after configure()..."). The record is a
  // plain concatenation of the parsed fields; verified byte-identical
  // to the avcC payload in the source file.
  function buildAvcCDescription(a) {
    if (!a || !a.SPS || !a.PPS) return null;
    var parts = [new Uint8Array([
      a.configurationVersion, a.AVCProfileIndication, a.profile_compatibility,
      a.AVCLevelIndication, 0xfc | (a.lengthSizeMinusOne & 3), 0xe0 | (a.nb_SPS_nalus & 31),
    ])];
    var i, n;
    for (i = 0; i < a.SPS.length; i++) {
      n = a.SPS[i];
      parts.push(new Uint8Array([(n.length >> 8) & 255, n.length & 255]), n.nalu);
    }
    parts.push(new Uint8Array([a.nb_PPS_nalus & 255]));
    for (i = 0; i < a.PPS.length; i++) {
      n = a.PPS[i];
      parts.push(new Uint8Array([(n.length >> 8) & 255, n.length & 255]), n.nalu);
    }
    if (a.ext && a.ext.length) parts.push(a.ext);
    var total = 0;
    for (i = 0; i < parts.length; i++) total += parts[i].length;
    var out = new Uint8Array(total), off = 0;
    for (i = 0; i < parts.length; i++) { out.set(parts[i], off); off += parts[i].length; }
    return out;
  }

  // ------------------------------------------------------------------
  // TrackFeed: one fMP4 URL -> demuxed samples for its track(s).
  // Emits chunk init objects: { type, timestamp(us), duration(us), data }
  // ------------------------------------------------------------------
  function TrackFeed(url, hooks) {
    this.url = url;
    this.hooks = hooks; // { onTrackReady(kind, cfg), onChunk(kind, chunk), onEnded(), onError(e), queueAheadSec() }
    this.aborted = false;
    this.file = null;
    this.offset = 0;
    this.initBytes = [];       // appended chunks until first samples (init segment cache, for seeks)
    this.initDone = false;
    this.baseCts = {};         // per kind: first sample cts (timeline zero)
    this.timeOffsetUs = 0;     // added to chunk timestamps (remux streams start mid-timeline at ~0)
    this.ended = false;
    this._abort = null;
    this.fragments = null;     // [{t, off}] segment index from the server (sidx), when the file has one
    this._shift = null;        // {from, base}: after a byte jump, appended bytes are re-based to base + (real - from)
    this.readTimeoutMs = 45000; // no bytes this long while playing = dead connection (see _pump)
    this._wireFile();
  }

  TrackFeed.prototype._wireFile = function () {
    var self = this;
    var file = window.MP4Box.createFile();
    this.file = file;
    file.onError = function (e) {
      var err = new Error('demux: ' + e);
      err.code = 'demux-failed';
      self.hooks.onError(err);
    };
    file.onReady = function (info) {
      var tracks = (info.videoTracks || []).map(function (t) { return [t, 'video']; })
        .concat((info.audioTracks || []).map(function (t) { return [t, 'audio']; }));
      tracks.forEach(function (pair) {
        var t = pair[0], kind = pair[1];
        var cfg = { codec: t.codec, timescale: t.timescale, trackId: t.id };
        if (kind === 'video') {
          cfg.width = t.video.width; cfg.height = t.video.height;
          try {
            var trak = file.getTrackById(t.id);
            var entry = trak.mdia.minf.stbl.stsd.entries[0];
            cfg.description = entry.avcC ? buildAvcCDescription(entry.avcC) : boxPayload(entry.hvcC);
          } catch (e) { cfg.description = null; }
        } else {
          cfg.sampleRate = t.audio.sample_rate; cfg.channels = t.audio.channel_count;
          // Prefer the real AudioSpecificConfig from the init
          // segment's esds over a synthesized one: when the two
          // disagree (SBR/PS signaling, channel config, sample
          // rate), Chrome's AAC decoder accepts chunks and then
          // silently never emits output — seen live 2026-12-10
          // (aFed climbing, aOut stuck at 0, no error).
          cfg.description = null;
          try {
            var atrack = file.getTrackById(t.id);
            var aentry = atrack.mdia.minf.stbl.stsd.entries[0];
            var descs = aentry && aentry.esds && aentry.esds.esd && aentry.esds.esd.descs;
            (descs || []).forEach(function (d) {
              (d.descs || []).forEach(function (dd) {
                if (dd.tag === 5 && dd.data && dd.data.length) cfg.description = dd.data;
              });
            });
          } catch (e) { cfg.description = null; }
          if (!cfg.description) {
            var ot = parseInt(String(t.codec).split('.')[2], 10);
            cfg.description = buildASC(isNaN(ot) ? 2 : ot, cfg.sampleRate, cfg.channels);
          }
          // mp4box reports ffmpeg-written audio tracks as bare
          // "mp4a.40" (no object type): AudioDecoder.isConfigSupported
          // rejects that string, so no decoder is ever created and
          // the stream is silent — YouTube live remux, 2026-12-15
          // (beacons: adec null, aFed 0, video playing fine).
          // Complete the codec from the ASC's audioObjectType
          // (first 5 bits of the description): AAC-LC -> mp4a.40.2.
          var cparts = String(cfg.codec || '').split('.');
          if (cparts.length === 2 && cparts[0] === 'mp4a' && cfg.description && cfg.description.length) {
            var aot = (cfg.description[0] >> 3) & 0x1f;
            if (aot) cfg.codec = cfg.codec + '.' + aot;
          }
          cfg.descLen = cfg.description ? cfg.description.length : 0;
        }
        file.setExtractionOptions(t.id, kind, { nbSamples: 24 });
        self.hooks.onTrackReady(kind, cfg);
      });
      file.start();
    };
    file.onSamples = function (id, kind, samples) {
      for (var i = 0; i < samples.length; i++) {
        var s = samples[i];
        // How far the parsed index reaches, in absolute seconds.
        // The seek chase watches this grow instead of re-seeking.
        var atSec = s.cts / s.timescale;
        if (atSec > (self.indexTime || 0)) self.indexTime = atSec;
        if (self.baseCts[kind] == null) {
          self.baseCts[kind] = s.cts;
          // Raw first-sample time before rebasing: tells us whether
          // a mid-file HLS entry segment carries absolute tfdt
          // (true content start) or a restarted zero — needed to
          // fix CC offset after skips.
          self.baseTsSec = self.baseTsSec || {};
          self.baseTsSec[kind] = Math.round(s.cts / s.timescale * 1000) / 1000;
        }
        self.initDone = true;
        var data = s.data;
        if (kind === 'audio') {
          // Some AAC copies carry ADTS framing inside MP4 samples;
          // WebCodecs wants raw frames. Detect once from the first
          // sample's sync word and strip headers from then on.
          if (self._adts == null) {
            self._adts = data.length > 7 && data[0] === 0xff && (data[1] & 0xf6) === 0xf0;
            self.audioHeadHex = Array.from(data.subarray(0, 8)).map(function (b) {
              return b.toString(16).padStart(2, '0');
            }).join('');
          }
          if (self._adts) {
            var hdrLen = 7 + ((data[1] & 1) ? 0 : 2);
            if (data.length > hdrLen) data = data.subarray(hdrLen);
          }
        }
        self.hooks.onChunk(kind, {
          type: kind === 'video' ? (s.is_sync ? 'key' : 'delta') : 'key',
          // absoluteTs feeds (HLS entry segments) carry true
          // timeline timestamps in tfdt; use them raw. Rebasing
          // to an estimated segment start put position — and CC
          // lookup — seconds off after skips (live: entry claimed
          // 72s, true start 74.x).
          timestamp: self.absoluteTs
            ? Math.round(s.cts * 1e6 / s.timescale)
            : Math.round((s.cts - self.baseCts[kind]) * 1e6 / s.timescale) + self.timeOffsetUs,
          duration: Math.round(s.duration * 1e6 / s.timescale),
          data: data,
        });
      }
      if (samples.length) file.releaseUsedSamples(id, samples[samples.length - 1].number);
    };
  };

  TrackFeed.prototype.start = function () { this._pump(0, null); };

  TrackFeed.prototype._pump = async function (fromOffset, rangeHeader) {
    var self = this;
    var gen = this._gen || 0;
    var ac = new AbortController();
    this._abort = ac;
    try {
      var headers = {};
      if (rangeHeader) headers.Range = rangeHeader;
      var res = await fetch(this.url, { headers: headers, signal: ac.signal, credentials: 'same-origin' });
      if (!res.ok && res.status !== 206) {
        // The media endpoint answers failures with a JSON error
        // body ({error, detail}) — busy, token expired, upstream
        // unreachable. Plumb that code/detail through so the
        // client can show the server's actual reason instead of a
        // bare HTTP status. Non-JSON bodies (an upstream error
        // page passed through) are not read: they can be large
        // and carry nothing the UI may show.
        var merr = new Error('media fetch HTTP ' + res.status);
        merr.code = 'media-fetch-failed';
        merr.httpStatus = res.status;
        try {
          var ctype = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
          if (/json/i.test(ctype)) {
            var mbody = await res.json();
            if (mbody && mbody.error) merr.code = String(mbody.error);
            if (mbody && mbody.detail) merr.detail = String(mbody.detail);
          } else if (res.body && res.body.cancel) {
            res.body.cancel();
          }
        } catch (e2) { /* body unreadable: the HTTP status stands */ }
        throw merr;
      }
      var reader = res.body.getReader();
      this.offset = fromOffset;
      for (;;) {
        // Backpressure: stop pulling bytes when the player already
        // holds plenty of undecoded media for this file's track(s).
        // Buffer well ahead: segment production on the server
        // can stall for tens of seconds (debrid source pace),
        // and a 45s cushion drained to silence live. 75s absorbs
        // typical stalls without unbounded memory.
        while (!self.aborted && gen === (self._gen || 0) && self.hooks.queueAheadSec(self.carriesVideo ? 'video' : 'audio') > 75) await sleep(150);
        if (self.aborted || gen !== (self._gen || 0)) return;
        // A connection killed silently by a proxy (no FIN, no
        // error) leaves reader.read() pending forever: no bytes,
        // no onError, and the player starves behind a frozen
        // picture while its clock runs on. Healthy stalls still
        // deliver bytes — the HLS feeder emits a keepalive free
        // box every ~15s while it retries a segment — so 45s of
        // total silence while playing is a dead connection, and
        // it must surface as one. Paused playback is exempt: the
        // user may resume minutes later, and the backpressure
        // wait above already covers the not-reading case.
        var readPromise = reader.read();
        var readSince = Date.now();
        var r = null;
        for (;;) {
          var raced = await Promise.race([
            readPromise.then(function (v) { return { v: v }; }),
            sleep(5000).then(function () { return null; }),
          ]);
          if (raced) { r = raced.v; break; }
          if (self.aborted || gen !== (self._gen || 0)) return;
          if (self.hooks.isPlaying && !self.hooks.isPlaying()) { readSince = Date.now(); continue; }
          if (Date.now() - readSince > self.readTimeoutMs) {
            try { ac.abort(); } catch (e) {}
            var rerr = new Error('media read timeout');
            rerr.code = 'media-network-failed';
            throw rerr;
          }
        }
        if (r.done) break;
        var chunk = r.value;
        var ab = chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength);
        ab.fileStart = this._shift ? this._shift.base + (this.offset - this._shift.from) : this.offset;
        this.offset += chunk.byteLength;
        if (!this.initDone) this.initBytes.push({ ab: ab, fileStart: ab.fileStart });
        this.file.appendBuffer(ab);
      }
      try { this.file.flush(); } catch (e) {}
      this.ended = true;
      this.hooks.onEnded();
    } catch (e) {
      if (this.aborted || (e && e.name === 'AbortError')) return;
      // A rejected fetch (server unreachable, connection dropped
      // mid-stream) arrives as a bare TypeError; tag it so the
      // client can say "connection lost" instead of guessing.
      if (e && !e.code && e.name === 'TypeError') e.code = 'media-network-failed';
      this.hooks.onError(e);
    }
  };

  // Seek via the parsed index: returns the keyframe time the feed
  // restarts from, or null when the index can't answer (caller falls
  // back to a from-zero restart with decode-drop).
  //
  // mp4box's seek is designed for THIS file object: seekTrack resets
  // each track's nextSample, and seek() adjusts the returned offset
  // past any data already sitting in the file's stream buffers. The
  // parser then continues from its retained state when the download
  // resumes at that offset. Replacing the file (an earlier version
  // rewired a fresh parser and replayed the init segment) loses all
  // of that: the new parser's read position sits at the end of the
  // moov while the resumed download appends at the seek offset, the
  // gap between them can never be parsed across, and no sample is
  // ever delivered again — a seek froze playback permanently
  // (verified live 2026-12-09: 3.6MB appended after a seek, zero
  // samples out).
  //
  // Note the index only covers what has been parsed so far: seeking
  // past it clamps to the last parsed keyframe and returns THAT
  // time. The player detects the clamp and re-seeks as the index
  // grows (see WCPlayer's seek chase).
  TrackFeed.prototype.seekTo = function (sec) {
    var res = null;
    try { res = this.file && this.file.seek(sec, true); } catch (e) { res = null; }
    if (!res || typeof res.offset !== 'number') return null;
    this._gen = (this._gen || 0) + 1;
    if (this._abort) try { this._abort.abort(); } catch (e) {}
    this.ended = false;
    this._pump(res.offset, 'bytes=' + res.offset + '-');
    return res.time;
  };

  // Byte jump: restart the download at the fragment that contains
  // `sec`, using the segment index the server parsed from the file's
  // sidx box. The parser is rebuilt around that fragment — the
  // cached init segment is replayed, then the fragment's bytes are
  // appended as if they immediately followed it (the _shift mapping
  // in _pump). The parser therefore sees one contiguous, well-formed
  // file that simply starts at the target fragment; no gap is ever
  // presented to it (a real gap is what froze seeks in the first
  // place). baseCts and indexTime live on the feed rather than the
  // parser, so chunk timestamps stay on the absolute timeline
  // across the rebuild. Returns the fragment's start time, or null
  // when this feed can't jump (no table, or the init segment isn't
  // cached yet) — the caller then uses the index seek / chase.
  TrackFeed.prototype.jumpTo = function (sec) {
    if (!this.fragments || !this.fragments.length || !this.initDone || !this.initBytes.length) return null;
    var initSeg = this._initSegment();
    if (!initSeg) return null;
    var frag = this.fragments[0];
    for (var i = 0; i < this.fragments.length; i++) {
      if (this.fragments[i].t <= sec + 0.001) frag = this.fragments[i]; else break;
    }
    this._gen = (this._gen || 0) + 1;
    if (this._abort) try { this._abort.abort(); } catch (e) {}
    this.ended = false;
    this._wireFile();
    var ab = initSeg.buffer.slice(initSeg.byteOffset, initSeg.byteOffset + initSeg.byteLength);
    ab.fileStart = 0;
    try { this.file.appendBuffer(ab); } catch (e) { return null; }
    this._shift = { from: frag.off, base: initSeg.byteLength };
    this._pump(frag.off, 'bytes=' + frag.off + '-');
    return frag.t;
  };

  // The exact init segment: the concatenated cached head bytes cut
  // at the first moof box, so the rebuilt parser's stream ends on a
  // box boundary. (Replaying the raw network chunks instead would
  // end mid-mdat — the parser would then swallow the target
  // fragment as that fragment's remaining payload and stall with
  // zero samples, however much data arrived. Verified in the jump
  // rig: both downloads ran to EOF, nothing was ever emitted.)
  TrackFeed.prototype._initSegment = function () {
    if (this._initSegCache) return this._initSegCache;
    var total = 0;
    for (var i = 0; i < this.initBytes.length; i++) total += this.initBytes[i].ab.byteLength;
    var all = new Uint8Array(total);
    var off = 0;
    for (var j = 0; j < this.initBytes.length; j++) {
      all.set(new Uint8Array(this.initBytes[j].ab), off);
      off += this.initBytes[j].ab.byteLength;
    }
    var dv = new DataView(all.buffer);
    var pos = 0;
    while (pos + 8 <= all.length) {
      var size = dv.getUint32(pos);
      var type = String.fromCharCode(all[pos + 4], all[pos + 5], all[pos + 6], all[pos + 7]);
      if (size === 1) { if (pos + 16 > all.length) return null; size = Number(dv.getBigUint64(pos + 8)); }
      if (size === 0 || size < 8) return null;
      if (type === 'moof') {
        this._initSegCache = all.subarray(0, pos);
        return this._initSegCache;
      }
      pos += size;
    }
    return null;
  };

  TrackFeed.prototype.destroy = function () {
    this.aborted = true;
    if (this._abort) try { this._abort.abort(); } catch (e) {}
  };

  // ------------------------------------------------------------------
  // WCPlayer
  // ------------------------------------------------------------------
  function WCPlayer(canvas, hooks) {
    this.canvas = canvas;
    this.ctx2d = canvas.getContext('2d');
    this.hooks = hooks || {};
    this.destroyed = false;
    this.paused = true;
    this.info = null;
    this.duration = null;
    this.feeds = [];
    this.vdec = null; this.adec = null;
    this.vcfg = null; this.acfg = null;
    this.vQueue = []; this.aQueue = [];       // EncodedChunk init objects awaiting decode
    this.vFeedIdx = 0; this.aFeedIdx = 0;     // decode cursors into the queues
    this.frames = [];                          // decoded VideoFrames awaiting their timestamp
    this.audioCtx = null; this.gain = null;
    // Pending volume: setVolume() may arrive before load()
    // creates the gain node (the client sets it first), so the
    // value is stored here and applied whenever a gain node is
    // created — the slider must never lie about audible volume
    // after a restart (next video, quality/audio switch, seek).
    this.volume = 1;
    this.sources = [];                         // scheduled BufferSources (for teardown)
    this.audioOut = [];                        // decoded AudioData awaiting scheduling
    this.clockBaseCtx = 0; this.clockBaseMedia = 0; this.pausedPos = 0;
    this.started = false;                      // clock running (first frame drawn)
    this.dropUntilUs = 0;
    this.endedFired = false;
    this.framesRendered = 0;
    this.buffering = false;
    // Audio honesty state. audioExpected: the stream-info lists
    // an audio (or combined av) track. audioTrackReady: the
    // demuxer reported it. audioUnavailable: definitively no
    // audible path (no track, no AudioDecoder, unsupported
    // codec, decoder error, no AudioContext) — set only on a
    // definitive outcome so the UI never flashes the notice
    // while the track is still arriving.
    this.audioExpected = false;
    this.audioTrackReady = false;
    this.audioUnavailable = false;
    this.fatal = false; // set by _fatal; freezes all state repainting
    this._raf = 0;
    // Free-running-clock guard (2026-12-21): position is derived
    // from the AudioContext clock, which advances whether or not
    // any media is actually being rendered. When the decoders or
    // the render loop wedge (or data starves), the raw clock ran
    // minutes past the frozen picture, the progress bar marched
    // on, and Jellyfin's resume point was corrupted ahead of
    // anything Ian had seen. _lastDrawnTs anchors position to
    // media that truly reached the screen; the watchdog below
    // freezes the clock at that anchor (+ epsilon, or the end of
    // scheduled audio) and, if data is queued but nothing has
    // rendered or sounded for 8s on a visible page, fails loudly
    // with Retry at the freeze frame instead of lying.
    this._lastDrawnTs = null;
    this._lastProgressWall = 0;
    this._wdFrames = 0;
    this._wdSched = 0;
    this._watchdogTimer = null;
  }

  WCPlayer.supported = function () {
    if (typeof VideoDecoder === 'undefined' || !window.isSecureContext) return Promise.resolve(false);
    return VideoDecoder.isConfigSupported({ codec: 'avc1.64001f', codedWidth: 1280, codedHeight: 720 })
      .then(function (r) { return !!(r && r.supported); })
      .catch(function () { return false; });
  };

  // Build (and start) the TrackFeeds for a streamInfo: one combined
  // 'av' feed, or separate video/audio feeds. Used by load() and by
  // seekTo()'s from-zero fallback, which previously carried its own
  // copy of this construction. The copies had diverged: the fallback
  // never set timeOffsetUs/absoluteTs, so a from-zero restart of a
  // remux/HLS stream would have rebased chunk timestamps to ~0
  // instead of the source's absolute timeline. This helper follows
  // load()'s version for both callers — the fallback gaining
  // timeOffsetUs/absoluteTs is a deliberate fix of that divergence.
  WCPlayer.prototype._makeFeeds = function (info) {
    var self = this;
    var byKind = {};
    (info.tracks || []).forEach(function (t) { byKind[t.kind] = t; });
    var feedHooks = {
      onTrackReady: function (kind, cfg) { self._onTrackReady(kind, cfg); },
      onChunk: function (kind, chunk) { self._onChunk(kind, chunk); },
      onEnded: function () { self._maybeEnded(); },
      onError: function (e) { self._fatal(e); },
      queueAheadSec: function (kind) { return self._queueAheadSec(kind); },
      isPlaying: function () { return !self.paused; },
    };
    var feeds = [];
    if (byKind.av) {
      var fav = new TrackFeed(this._abs(byKind.av.url), feedHooks);
      fav.carriesVideo = true;
      fav.fragments = byKind.av.fragments || null;
      feeds.push(fav);
    } else {
      if (byKind.video) {
        var fv = new TrackFeed(this._abs(byKind.video.url), feedHooks);
        fv.carriesVideo = true;
        fv.fragments = byKind.video.fragments || null;
        feeds.push(fv);
      }
      if (byKind.audio) {
        var fa = new TrackFeed(this._abs(byKind.audio.url), feedHooks);
        fa.fragments = byKind.audio.fragments || null;
        feeds.push(fa);
      }
    }
    // A remuxed stream's bytes start at ~0 but its content starts
    // mid-timeline; the server reports that offset so chunk
    // timestamps (and therefore position, gating, captions and
    // progress) stay on the source's absolute timeline.
    var offsetUs = info.absoluteTs ? 0 : Math.round((info.timeOffset || 0) * 1e6);
    feeds.forEach(function (f) {
      f.timeOffsetUs = offsetUs;
      f.absoluteTs = !!info.absoluteTs;
      f.start();
    });
    return feeds;
  };

  // Blank the canvas. A new playback must never sit on the
  // previous video's last frame while it loads.
  WCPlayer.prototype.clearFrame = function () {
    this._lastDrawn = null;
    try {
      this.ctx2d.fillStyle = '#000';
      this.ctx2d.fillRect(0, 0, this.canvas.width, this.canvas.height);
    } catch (e) {}
  };

  WCPlayer.prototype.load = function (info, startSec, opts) {
    // A new load is the one way out of the fatal freeze (the
    // client normally builds a fresh player per play, but load()
    // on a reused instance must revive it the same way).
    this.fatal = false;
    this.info = info;
    this.duration = (typeof info.duration === 'number' && info.duration > 0) ? info.duration : null;
    this.pausedPos = Math.max(0, startSec || 0);
    this.dropUntilUs = this.pausedPos * 1e6;
    this.started = false;
    this.endedFired = false;
    this._lastDrawnTs = null;
    this._lastProgressWall = performance.now();
    this._wdFrames = this.framesRendered;
    this._wdSched = this._aSched || 0;
    if (this._watchdogTimer) clearInterval(this._watchdogTimer);
    var wdSelf = this;
    this._watchdogTimer = setInterval(function () { wdSelf._watchdogTick(); }, 500);
    this.clearFrame();
    var kinds = (info.tracks || []).map(function (t) { return t.kind; });
    this.audioExpected = kinds.indexOf('audio') >= 0 || kinds.indexOf('av') >= 0;
    this.audioTrackReady = false;
    // No audio track in the stream at all is a definitive
    // outcome, known before any bytes arrive.
    this.audioUnavailable = !this.audioExpected;
    // A resume load starts the feeds at byte 0, but the target is
    // mid-file: once every feed has its init segment cached and its
    // fragment index (so a byte jump is possible), jump straight
    // there instead of decoding-and-dropping everything from 0.
    // For a resume minutes in, that decode-drop is minutes of
    // "Buffering…" with no first frame (seen live 2026-12-14:
    // resume at 552s, full-file 200 fetch, firstFrame false at
    // 6s and 15s). Restart-seek streams (HLS/remux) already start
    // at the target server-side, so they need no client jump.
    this._pendingStartSeek = (startSec > 0 && info.seekMode !== 'restart') ? startSec : null;
    try {
      this.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      this.gain = this.audioCtx.createGain();
      this.gain.gain.value = this.volume;
      this.gain.connect(this.audioCtx.destination);
      var self = this;
      this.audioCtx.onstatechange = function () { self._notifyAudioState(); };
    } catch (e) {
      // No AudioContext: the clock falls back to performance.now
      // and video plays, but there is definitively no sound.
      this.audioCtx = null;
      this.audioUnavailable = true;
    }
    this.feeds = this._makeFeeds(info);
    this._raf = requestAnimationFrame(this._render.bind(this));
    if (opts && opts.paused) {
      // Paused load (seek/quality/audio restart while paused,
      // return-from-search): stay paused from the first byte.
      // The render loop still draws the first frame at the
      // target so the passenger sees where they are; the clock
      // never starts until play(). Loading-then-pausing raced
      // audible playback and lost the paused state on restarts.
      this.paused = true;
      if (this.audioCtx && this.audioCtx.state === 'running') {
        try { this.audioCtx.suspend(); } catch (e) {}
      }
      this._notifyAudioState();
    } else {
      // The user tapped play to get here: start as soon as media flows.
      this.paused = true; // play() flips it and resumes the context
      this.play();
    }
  };

  // The audible truth, for the client's state line. 'suspended'
  // only counts as a problem when the user has NOT paused:
  // pause() suspends the context on purpose. A suspended
  // context while "playing" freezes the clock (position is
  // derived from ctx.currentTime), so the client must say
  // "tap for sound", never "Playing".
  WCPlayer.prototype.audioState = function () {
    if (!this.audioCtx) return 'unavailable';
    // A suspended context freezes the clock even when there
    // is no audio decoder — that blocked state outranks
    // unavailable, or the UI would claim Playing over a
    // frozen picture. (audioUnavailable stays readable on
    // the player for the no-audio notice itself.)
    if (!this.paused && this.audioCtx.state !== 'running') return 'suspended';
    if (this.audioUnavailable) return 'unavailable';
    if (!this.audioTrackReady || !this.adec) return 'pending';
    return this.audioCtx.state === 'running' ? 'running' : 'suspended';
  };

  WCPlayer.prototype._notifyAudioState = function () {
    if (this.hooks.onAudioState) {
      try { this.hooks.onAudioState(this.audioState()); } catch (e) {}
    }
  };

  WCPlayer.prototype._audioGone = function () {
    // Audio loss is survivable — the video clock takes over —
    // but it is no longer silent about being silent.
    this.adec = null;
    if (!this.audioUnavailable) {
      this.audioUnavailable = true;
      this._notifyAudioState();
    }
  };

  // Resume a blocked context from a user tap. Resolves to the
  // resulting audioState; a rejected/still-suspended resume
  // leaves the tap-for-sound affordance up.
  WCPlayer.prototype.resumeAudio = function () {
    var self = this;
    if (!this.audioCtx) return Promise.resolve(this.audioState());
    var done = function () { self._notifyAudioState(); return self.audioState(); };
    try {
      var r = this.audioCtx.resume();
      if (r && r.then) return r.then(done, done);
    } catch (e) {}
    return Promise.resolve(done());
  };

  WCPlayer.prototype._abs = function (u) {
    return new URL(u, window.location.href).href;
  };

  // Decoder failures arrive as bare DOMExceptions (EncodingError,
  // InvalidStateError, "key frame required"…) with no code the
  // client can map to a sentence. Tag them, keeping the raw
  // message for the diagnostic beacon.
  WCPlayer.prototype._decoderFatal = function (e) {
    var err = e instanceof Error ? e : new Error(String(e));
    if (!err.code) err.code = 'decoder-failed';
    this._fatal(err);
  };

  WCPlayer.prototype._onTrackReady = function (kind, cfg) {
    var self = this;
    if (this.destroyed) return;
    if (kind === 'video') {
      this.vcfg = cfg;
      var config = { codec: cfg.codec, codedWidth: cfg.width, codedHeight: cfg.height, hardwareAcceleration: 'no-preference', optimizeForLatency: false };
      if (cfg.description) config.description = cfg.description;
      VideoDecoder.isConfigSupported(config).then(function (r) {
        if (self.destroyed) return;
        if (!r || !r.supported) return self._fatal(Object.assign(new Error('WebCodecs cannot decode ' + cfg.codec), { code: 'codec-unsupported' }));
        self._closeDecoder('v');
        self.vdec = new VideoDecoder({
          output: function (frame) { self._onVideoFrame(frame); },
          error: function (e) { self._decoderFatal(e); },
        });
        self.vdec.configure(config);
        // A fresh decoder can only start from a keyframe. After a
        // seek the chunk stream can resume mid-GOP (the demuxer's
        // seek skips already-delivered samples, keyframes included),
        // and feeding it delta chunks makes decode() throw a burst
        // of "key frame required" errors until the next keyframe.
        self._needKey = true;
        self._pumpDecoders();
        self._maybePendingStartSeek();
      }).catch(function (e) { self._decoderFatal(e); });
    } else {
      this.acfg = cfg;
      this.audioTrackReady = true;
      // A seek rebuilds decoders from the stored config; a
      // previously-failed audio path gets a fresh chance, but
      // the unavailable flag clears only once a decoder is
      // actually configured (below) — clearing here would
      // flicker the notice off during every seek rebuild.
      if (typeof AudioDecoder === 'undefined' || !this.audioCtx) { this._audioGone(); return; }
      var aconfig = { codec: cfg.codec, sampleRate: cfg.sampleRate, numberOfChannels: cfg.channels };
      if (cfg.description) aconfig.description = cfg.description;
      AudioDecoder.isConfigSupported(aconfig).then(function (r) {
        if (self.destroyed) return;
        // Unsupported audio codec: video keeps playing (this
        // was never fatal), but the client now says so.
        if (!r || !r.supported) { self._audioGone(); return; }
        self._closeDecoder('a');
        self.adec = new AudioDecoder({
          output: function (data) { self._onAudioData(data); },
          error: function () { self._audioGone(); },
        });
        try { self.adec.configure(aconfig); } catch (e) { self._audioGone(); return; }
        self.audioUnavailable = false;
        self._notifyAudioState();
        self._pumpDecoders();
      }).catch(function () { if (!self.destroyed) self._audioGone(); });
    }
  };

  WCPlayer.prototype._onChunk = function (kind, chunk) {
    if (this.destroyed || this.fatal) return;
    // During a seek chase the intermediate samples only exist to
    // grow the parser's index (which happens inside the feed,
    // whether the player keeps the chunk or not). Dropping them
    // here saves a full decode of everything between the clamp
    // point and the target.
    if (this._chase && chunk.timestamp < (this._chase.target - 1) * 1e6) return;
    if (kind === 'video') this.vQueue.push(chunk); else this.aQueue.push(chunk);
    this._pumpDecoders();
    this._maybePendingStartSeek();
  };

  // Fire a pending resume jump as soon as it is possible: every
  // feed has its init segment and fragment index, and the video
  // decoder exists (so the seek doesn't stack onto a still-pending
  // decoder rebuild). Checked on chunk arrival AND on decoder
  // readiness — media can arrive in a few large batches before
  // isConfigSupported resolves, and a chunk-only check would
  // then never fire. If the conditions never arrive, playback
  // proceeds as before (decode-drop from 0) — the fix can only
  // make the start faster, never slower.
  WCPlayer.prototype._maybePendingStartSeek = function () {
    if (this._pendingStartSeek != null && this.vdec && this.feeds.length && this.feeds.every(function (f) { return f.initDone && f.fragments && f.fragments.length; })) {
      var t = this._pendingStartSeek;
      this._pendingStartSeek = null;
      this.seekTo(t);
    }
  };

  WCPlayer.prototype._queueAheadSec = function (kind) {
    // While a seek chase is active the feeds must pull as fast as
    // the network allows — the parsed index can only reach the seek
    // target if the bytes arrive.
    if (this._chase) return 0;
    var pos = this.position();
    var ahead = 0;
    // Per-kind gating: a feed's pump is gated ONLY by its own
    // kind's tail. The shared (max-of-both) version deadlocked
    // after every jump — the audio feed (small, fast) parses to
    // end-of-file in ~2s, its tail sits hundreds of seconds ahead
    // of the frozen playhead, the gate closes for BOTH pumps, the
    // video pump never delivers the target fragment, no new chunks
    // arrive, _pumpDecoders never runs, and the already-queued
    // video chunks (including keepable frames past the drop
    // cutoff) sit unfed with the decoder idle. The clock never
    // starts, and only another seek restarts the race (seen live
    // 2026-12-14: resume at 2201s, jump fired in ~1s, 81 frames
    // out then frozen, aq 2568, vq 38 unfed, frames 0 — and Ian's
    // production seeks with aq 3203, vq 0). Audio is ~1.2MB per
    // 75s, so capping it separately costs nothing; video keeps
    // its 75s cushion.
    if ((!kind || kind === 'video') && this.vQueue.length) {
      var last = this.vQueue[this.vQueue.length - 1];
      ahead = Math.max(ahead, last.timestamp / 1e6 - pos);
    }
    if ((!kind || kind === 'audio') && this.aQueue.length) {
      var la = this.aQueue[this.aQueue.length - 1];
      ahead = Math.max(ahead, la.timestamp / 1e6 - pos);
    }
    return ahead;
  };

  WCPlayer.prototype._pumpDecoders = function () {
    if (this.destroyed || this.fatal) return;
    var posUs = this.position() * 1e6;
    // Video: keep the decoder fed while it has room. The binding
    // constraint is the decoded-frame buffer: those frames are full
    // GPU images, and if the decoder outruns the renderer the buffer
    // cap evicts the oldest frames — the very ones the renderer is
    // waiting for — and the picture livelocks on an early frame while
    // the clock runs on. A timestamp-only gate is not enough: at
    // 60fps a 120-frame buffer holds 2s, less than a 4s decode lead,
    // so the head frame kept receding from the playhead (seen live
    // 2026-12-09: 590 frames decoded, 31 drawn, buffer pinned full).
    // Gate on the buffer level itself, with the timestamp as a cap.
    while (this.vdec && this.vdec.state === 'configured' && this.vdec.decodeQueueSize < 8 && this.vFeedIdx < this.vQueue.length) {
      if (this.frames.length >= 60) break;
      var c = this.vQueue[this.vFeedIdx];
      // While paused (load or seek), decode only far enough to
      // draw the target frame: an ungated paused seek decoded
      // minutes of media into the frame/audio buffers. The
      // pre-start window is wider (10s) because restart/HLS
      // streams can start a few seconds past the nominal
      // target; the playing window stays 3s.
      if ((this.started || this.paused) && c.timestamp > posUs + (this.started ? 3e6 : 10e6)) break;
      this.vFeedIdx++;
      if (this._needKey) {
        if (c.type !== 'key') continue; // wait for a keyframe to open the fresh decoder
        this._needKey = false;
      }
      this._fedV = (this._fedV || 0) + 1;
      try { this.vdec.decode(new EncodedVideoChunk(c)); } catch (e) { this._decoderFatal(e); return; }
    }
    // Audio: decode at most ~2.5s ahead of the playhead — decoded
    // AudioData waiting around is memory, and pause/seek rewinds the
    // cursor rather than trying to un-schedule sources.
    while (this.adec && this.adec.state === 'configured' && this.adec.decodeQueueSize < 16 && this.aFeedIdx < this.aQueue.length) {
      var ac = this.aQueue[this.aFeedIdx];
      if ((this.started || this.paused) && ac.timestamp > posUs + (this.started ? 2.5e6 : 10e6)) break;
      this.aFeedIdx++;
      this._fedA = (this._fedA || 0) + 1;
      try { this.adec.decode(new EncodedAudioChunk(ac)); } catch (e) { this._audioGone(); break; }
    }
    // Trim consumed chunks well behind the playhead.
    var cutUs = posUs - 10e6;
    while (this.vFeedIdx > 40 && this.vQueue[20] && this.vQueue[20].timestamp < cutUs) { this.vQueue.splice(0, 20); this.vFeedIdx -= 20; }
    while (this.aFeedIdx > 40 && this.aQueue[20] && this.aQueue[20].timestamp < cutUs) { this.aQueue.splice(0, 20); this.aFeedIdx -= 20; }
  };

  WCPlayer.prototype._onVideoFrame = function (frame) {
    if (this.destroyed) { try { frame.close(); } catch (e) {} return; }
    this._framesIn = (this._framesIn || 0) + 1;
    this._lastFrameTs = frame.timestamp / 1e6;
    if (frame.timestamp < this.dropUntilUs - 20000) { try { frame.close(); } catch (e) {} return; }
    this.frames.push(frame);
    if (this.frames.length > 120) { var old = this.frames.shift(); try { old.close(); } catch (e) {} }
  };

  WCPlayer.prototype._onAudioData = function (data) {
    if (this.destroyed) { try { data.close(); } catch (e) {} return; }
    this._aOut = (this._aOut || 0) + 1;
    this.audioOut.push(data);
    this._scheduleAudio();
  };

  // Convert decoded AudioData to an AudioBuffer.
  WCPlayer.prototype._toBuffer = function (data) {
    var ctx = this.audioCtx;
    var frames = data.numberOfFrames, chans = data.numberOfChannels;
    var buf = ctx.createBuffer(chans, frames, data.sampleRate);
    var fmt = data.format || 'f32-planar';
    for (var ch = 0; ch < chans; ch++) {
      var out = buf.getChannelData(ch);
      if (fmt === 'f32-planar' || fmt === 'f32') {
        var tmp = new Float32Array(data.allocationSize({ planeIndex: fmt === 'f32' ? 0 : ch }) / 4);
        data.copyTo(tmp, { planeIndex: fmt === 'f32' ? 0 : ch });
        if (fmt === 'f32') { for (var i = 0; i < frames; i++) out[i] = tmp[i * chans + ch]; }
        else out.set(tmp.subarray(0, frames));
      } else { // s16 variants
        var tmp16 = new Int16Array(data.allocationSize({ planeIndex: fmt === 's16' ? 0 : ch }) / 2);
        data.copyTo(tmp16, { planeIndex: fmt === 's16' ? 0 : ch });
        if (fmt === 's16') { for (var j = 0; j < frames; j++) out[j] = tmp16[j * chans + ch] / 32768; }
        else { for (var k = 0; k < frames; k++) out[k] = tmp16[k] / 32768; }
      }
    }
    return buf;
  };

  WCPlayer.prototype._scheduleAudio = function () {
    if (!this.audioCtx || !this.started || this.paused) return;
    var self = this;
    while (this.audioOut.length) {
      var data = this.audioOut[0];
      var tsSec = data.timestamp / 1e6;
      var when = this.clockBaseCtx + (tsSec - this.clockBaseMedia);
      if (when < this.audioCtx.currentTime - 0.3) { // hopelessly late: drop
        this._aDropped = (this._aDropped || 0) + 1;
        this.audioOut.shift(); try { data.close(); } catch (e) {} continue;
      }
      if (when > this.audioCtx.currentTime + 0.35) break; // schedule horizon
      this.audioOut.shift();
      var buf;
      try { buf = this._toBuffer(data); } catch (e) { try { data.close(); } catch (e2) {} continue; }
      try { data.close(); } catch (e) {}
      // Gapless chaining: place each buffer exactly where the
      // previous one ends instead of at its raw timestamp.
      // Container timestamps jitter by a few ms (Matroska-sourced
      // audio especially); scheduling by timestamp turns that
      // jitter into tiny gaps/overlaps heard as clicks. Only
      // resync to the timestamp when the chain has drifted far
      // from it (seek, stall, segment discontinuity).
      // Resync to the timestamp whenever the chain has drifted
      // more than 20ms from it. The chain exists only to smooth
      // sub-20ms container timestamp jitter (which would click);
      // anything larger is real drift, and letting it ride
      // accumulates into permanent A/V desync.
      if (this._nextAudioCtx != null && Math.abs(when - this._nextAudioCtx) < 0.02) {
        when = this._nextAudioCtx;
      }
      when = Math.max(when, this.audioCtx.currentTime);
      var src = this.audioCtx.createBufferSource();
      src.buffer = buf;
      src.connect(this.gain);
      src.start(when);
      this._nextAudioCtx = when + buf.duration;
      this._aSched = (this._aSched || 0) + 1;
      this.sources.push(src);
      src.onended = function () {
        var i = self.sources.indexOf(src);
        if (i >= 0) self.sources.splice(i, 1);
      };
    }
  };

  WCPlayer.prototype._nowSec = function () {
    if (this.audioCtx) return this.audioCtx.currentTime;
    return performance.now() / 1000;
  };

  WCPlayer.prototype.position = function () {
    if (!this.started) return this.pausedPos;
    if (this.paused) return this.pausedPos;
    var p = this.clockBaseMedia + (this._nowSec() - this.clockBaseCtx);
    // Never report past presented media (+ epsilon): between
    // watchdog ticks the raw clock may already have outrun a
    // wedge, and every consumer of position() — seek UI,
    // Jellyfin progress, local resume — must stay truthful.
    p = Math.min(p, this._mediaCap(p));
    if (this.duration != null) p = Math.min(p, this.duration);
    return Math.max(0, p);
  };

  // The furthest media time that has actually been presented:
  // the last drawn frame, or the end of audio already scheduled
  // on the context (background audio playback, where rAF stops
  // but sound continues, must be allowed to advance). A decoded
  // frame waiting in the buffer may raise the cap to its own
  // timestamp as the clock reaches it (sparse/low-fps content),
  // but never beyond it.
  WCPlayer.prototype._mediaCap = function (rawPos) {
    var cap = this.pausedPos || 0;
    if (this._lastDrawnTs != null) cap = Math.max(cap, this._lastDrawnTs);
    if (this._nextAudioCtx != null) {
      cap = Math.max(cap, this.clockBaseMedia + (this._nextAudioCtx - this.clockBaseCtx));
    }
    if (this.frames.length) {
      var nextTs = this.frames[0].timestamp / 1e6;
      if (nextTs > cap) cap = Math.max(cap, Math.min(nextTs, rawPos));
    }
    return cap + 1; // epsilon: a frame's own duration, scheduling jitter
  };

  WCPlayer.prototype._watchdogTick = function () {
    if (this.destroyed || this.fatal || !this.started || this.paused || this.endedFired) return;
    var now = performance.now();
    if (this.framesRendered !== this._wdFrames || (this._aSched || 0) !== this._wdSched) {
      this._wdFrames = this.framesRendered;
      this._wdSched = this._aSched || 0;
      this._lastProgressWall = now;
    }
    // A suspended context freezes the clock itself; the
    // tap-for-sound state owns that case, not the watchdog.
    if (this.audioCtx && this.audioCtx.state !== 'running') {
      this._lastProgressWall = now;
      return;
    }
    var raw = this.clockBaseMedia + (this._nowSec() - this.clockBaseCtx);
    var cap = this._mediaCap(raw);
    if (raw > cap) {
      // The clock has outrun presented media (decoder/render
      // wedge or data starvation): rebase it back to the cap so
      // position, progress reporting and audio scheduling stay
      // anchored to the freeze point. When media recovers it
      // resumes from there instead of being dropped as "late".
      this.clockBaseCtx += raw - cap;
      raw = cap;
    }
    var hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    if (hidden) {
      // rAF stops on a hidden page while audio may legitimately
      // continue; never fatal there. The cap above still keeps
      // position truthful, and the 8s visible-page clock starts
      // when the page returns, giving the render loop its chance
      // to catch up before any failure is declared.
      this._lastProgressWall = now;
      return;
    }
    if (now - this._lastProgressWall <= 8000) return;
    // Nothing rendered or sounded for 8s on a visible page. If
    // media is queued ahead, the pipeline is wedged — fail with
    // Retry at the last drawn frame. If nothing is queued, this
    // is a network stall: position is frozen at the cap and the
    // buffering state is honest, so keep waiting (the feeder's
    // in-order segment retry can legitimately take minutes).
    var vTail = this.vQueue.length ? this.vQueue[this.vQueue.length - 1].timestamp / 1e6 : 0;
    var aTail = this.aQueue.length ? this.aQueue[this.aQueue.length - 1].timestamp / 1e6 : 0;
    var dataQueued = vTail > cap + 1 || aTail > cap + 1 || this.frames.length > 1 || this.audioOut.length > 0;
    if (!dataQueued) return;
    var err = new Error('playback stalled: no frame or audio progress');
    err.code = 'playback-stalled';
    err.retryPos = this._lastDrawnTs != null ? this._lastDrawnTs : Math.max(0, cap - 1);
    this._fatal(err);
  };

  WCPlayer.prototype.bufferedAhead = function () {
    // Playable picture ahead of the playhead: the VIDEO queue
    // tail. The audio queue parses to end-of-file within
    // seconds on VOD, so a max-of-both figure claimed hundreds
    // of buffered seconds that could not be watched.
    if (this.vQueue.length) {
      var last = this.vQueue[this.vQueue.length - 1];
      return Math.max(0, last.timestamp / 1e6 - this.position());
    }
    return 0;
  };

  WCPlayer.prototype.play = function () {
    if (this.destroyed || this.fatal || !this.paused) return;
    this.paused = false;
    this._lastProgressWall = performance.now();
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      // May stay suspended (autoplay policy): the clock then
      // stays frozen and audioState() reports 'suspended' so
      // the client can offer tap-for-sound instead of lying
      // about Playing. onstatechange notifies either way.
      try {
        var r = this.audioCtx.resume();
        if (r && r.catch) r.catch(function () {});
      } catch (e) {}
    }
    if (this.started) {
      // Resume the clock from the frozen position.
      this.clockBaseMedia = this.pausedPos;
      this.clockBaseCtx = this._nowSec();
      this._nextAudioCtx = null;
      this._scheduleAudio();
    }
    this._pumpDecoders();
    this._notifyAudioState();
  };

  WCPlayer.prototype.pause = function () {
    if (this.destroyed || this.fatal || this.paused) return;
    this.pausedPos = this.position();
    this.paused = true;
    if (this.audioCtx && this.audioCtx.state === 'running') {
      // Suspending the context freezes every scheduled source
      // mid-flight; resume() picks them up sample-accurately.
      try { this.audioCtx.suspend(); } catch (e) {}
    }
    this._notifyAudioState();
  };

  WCPlayer.prototype.seekTo = function (sec) {
    if (this.destroyed || this.fatal) return;
    var self = this;
    this._clearChase();
    var target = Math.max(0, this.duration != null ? Math.min(sec, this.duration - 0.3) : sec);
    var wasPaused = this.paused;
    this._lastDrawnTs = null;
    this._lastProgressWall = performance.now();
    this.pausedPos = target;
    this.dropUntilUs = target * 1e6;
    this.started = false;
    this.endedFired = false;
    // Drop decoded output and queued chunks at/before the target;
    // feeds first try an index seek (byte-offset restart).
    this.frames.forEach(function (f) { try { f.close(); } catch (e) {} });
    this.frames = [];
    this.audioOut.forEach(function (d) { try { d.close(); } catch (e) {} });
    this.audioOut = [];
    this.sources.forEach(function (s) { try { s.stop(); } catch (e) {} });
    this.sources = [];
    var videoRap = null;
    var indexSeekOk = true;
    // Byte jump first: when every feed has a segment index and its
    // init segment cached, jump straight to the target's fragment.
    // All-or-nothing — the precheck mirrors jumpTo's own conditions
    // so no feed is left half-jumped when another can't.
    var jumped = false;
    var canJump = this.feeds.length > 0 && this.feeds.every(function (f) {
      return f.fragments && f.fragments.length && f.initDone && f.initBytes.length;
    });
    if (canJump) {
      var jOk = true;
      this.feeds.forEach(function (f) {
        var rt = f.jumpTo(target);
        if (rt == null) jOk = false;
        else if (f.carriesVideo) videoRap = rt;
      });
      jumped = jOk;
    }
    if (!jumped) {
      this.feeds.forEach(function (f) {
        var rt = f.seekTo(target);
        if (rt == null) indexSeekOk = false;
        else if (f.carriesVideo) videoRap = rt;
      });
    }
    if (!indexSeekOk) {
      // No usable index: restart the feeds from zero and decode-drop
      // up to the target (correct, just slower for deep seeks).
      this.feeds.forEach(function (f) { f.destroy(); });
      this.feeds = this._makeFeeds(this.info || {});
    }
    // Rebuild chunk cursors: everything queued from before the seek
    // belongs to the old timeline position.
    this.vQueue = []; this.aQueue = []; this.vFeedIdx = 0; this.aFeedIdx = 0;
    this._closeDecoder('v'); this._closeDecoder('a');
    if (indexSeekOk) {
      // Same-file seek: no new parse means no new onTrackReady, so
      // rebuild the decoders from the stored configs right away.
      // (After a byte jump the rebuilt parser does re-report its
      // tracks; rebuilding here too is harmless — same configs.)
      if (this.vcfg) this._onTrackReady('video', this.vcfg);
      if (this.acfg) this._onTrackReady('audio', this.acfg);
      if (!jumped && videoRap != null && videoRap < target - 0.5) {
        // The parsed index didn't reach the target — mp4box clamped
        // the restart to its last parsed keyframe. Chase it: re-seek
        // as more of the file gets parsed (the feeds fetch ungated
        // while a chase is active) until the index arrives.
        this._chase = { target: target, tries: 0, rap: videoRap };
        this._chaseTimer = setInterval(function () { self._chaseStep(); }, 1000);
      }
    }
    // (On the from-zero fallback path the fresh feeds re-report their
    // tracks, which reconfigures the decoders then.)
    // Paused stays paused across the seek — explicitly, both
    // ways. The render loop draws the target frame while
    // paused and clears buffering; resume continues from the
    // seeked position. A playing seek keeps playing (or stays
    // in tap-for-sound if the context is blocked).
    this.paused = wasPaused;
    if (wasPaused && this.audioCtx && this.audioCtx.state === 'running') {
      try { this.audioCtx.suspend(); } catch (e) {}
    }
    this._lastDrawn = null;
    this._setBuffering(true);
    this._pumpDecoders();
  };

  WCPlayer.prototype._clearChase = function () {
    if (this._chaseTimer) { clearInterval(this._chaseTimer); this._chaseTimer = null; }
    this._chase = null;
  };

  WCPlayer.prototype._chaseStep = function () {
    if (this.destroyed || !this._chase) { this._clearChase(); return; }
    var target = this._chase.target;
    this._chase.tries++;
    // Do NOT re-seek here: each feed seek aborts and restarts its
    // download, and on a slow path the restart costs more than the
    // interval between steps — an earlier version of this chase
    // re-sought every 800ms and the downloads never delivered a
    // single chunk (verified in the seek rig: feed offsets frozen
    // for 30s). The clamped download already running IS what grows
    // the index; just watch it, and seek once when it arrives.
    var idx = 0;
    this.feeds.forEach(function (f) {
      if (f.carriesVideo && (f.indexTime || 0) > idx) idx = f.indexTime;
    });
    if (idx > (this._chase.rap || 0)) this._chase.rap = idx;
    if (idx >= target - 0.5) {
      this.feeds.forEach(function (f) { f.seekTo(target); });
      this._clearChase();
    } else if (this._chase.tries >= 90) {
      // ~90s without arrival (very slow network): land on the best
      // point the index has reached and play from there rather
      // than buffering forever — the user can seek again.
      var best = Math.min(this._chase.rap || 0, target);
      var landed = null;
      this.feeds.forEach(function (f) {
        var rt = f.seekTo(best);
        if (rt != null && f.carriesVideo) landed = rt;
      });
      var at = landed != null ? landed : best;
      this.dropUntilUs = at * 1e6;
      this.pausedPos = at;
      this._clearChase();
    }
  };

  WCPlayer.prototype.setVolume = function (v) {
    v = Number(v);
    if (!isFinite(v)) return;
    this.volume = Math.max(0, Math.min(1, v));
    if (this.gain) try { this.gain.gain.value = this.volume; } catch (e) {}
  };

  WCPlayer.prototype.stats = function () {
    return {
      framesRendered: this.framesRendered,
      // Actual decoded dimensions from the demuxed track —
      // what is really on screen, not what was requested.
      width: this.vcfg ? this.vcfg.width : null,
      height: this.vcfg ? this.vcfg.height : null,
      bufferedAhead: this.bufferedAhead(),
      audioState: this.audioState(),
      paused: this.paused,
      started: this.started,
      lastDrawnTs: this._lastDrawnTs,
    };
  };

  WCPlayer.prototype._closeDecoder = function (which) {
    var d = which === 'v' ? this.vdec : this.adec;
    if (d) { try { d.close(); } catch (e) {} }
    if (which === 'v') this.vdec = null; else this.adec = null;
  };

  WCPlayer.prototype._maybeEnded = function () {
    if (this.endedFired || this.destroyed || this.fatal) return;
    var feedsDone = this.feeds.every(function (f) { return f.ended; });
    if (!feedsDone || !this.started) return;
    if (this.vFeedIdx < this.vQueue.length) return;
    var pos = this.position();
    if (this.duration != null && pos < this.duration - 1.5) return;
    // The renderer retains the final frame in this.frames (the
    // canvas keeps showing it), so a frames.length guard here
    // meant onEnded could never fire. Ended is: feeds done,
    // queue drained, and the clock has reached the last frame
    // (live: no duration, so the last frame is the marker;
    // paused-behind-live correctly waits until resume catches
    // up to it).
    if (this.frames.length) {
      var lastTs = this.frames[this.frames.length - 1].timestamp / 1e6;
      if (pos < lastTs - 0.05 && !(this.duration != null && pos >= this.duration - 1.5)) return;
    }
    this.endedFired = true;
    this.paused = true;
    this.pausedPos = this.position();
    if (this.hooks.onEnded) this.hooks.onEnded();
  };

  WCPlayer.prototype._setBuffering = function (b) {
    if (this.fatal) return; // the error display owns the state now
    if (this.buffering === b) return;
    this.buffering = b;
    if (this.hooks.onBuffering) this.hooks.onBuffering(b);
  };

  WCPlayer.prototype._render = function () {
    if (this.destroyed || this.fatal) return;
    this._raf = requestAnimationFrame(this._render.bind(this));
    if (this.paused) {
      // Paused load/seek: decode-and-draw the target frame
      // while staying paused. The old early-return left the
      // previous frame (or black) under a permanent
      // "Buffering…" overlay — the frame was decoded and
      // queued, just never drawn, and buffering never cleared.
      if (!this.started) {
        if (this.frames.length) {
          var pf = this.frames[0];
          this.started = true;
          this.clockBaseMedia = pf.timestamp / 1e6;
          this.clockBaseCtx = this._nowSec();
          this._nextAudioCtx = null;
          // Resume continues from the frame actually shown
          // (the first at/after the target), not a stale seek
          // target behind it.
          this.pausedPos = this.clockBaseMedia;
          try {
            this.ctx2d.drawImage(pf, 0, 0, this.canvas.width, this.canvas.height);
            this.framesRendered++;
            this._lastDrawn = pf;
            this._lastDrawnTs = pf.timestamp / 1e6;
          } catch (e) {}
          this._setBuffering(false);
          if (this.hooks.onFirstFrame) this.hooks.onFirstFrame();
          this._pumpDecoders();
        } else if (this.feeds.length && this.feeds.every(function (x) { return x.ended; }) &&
                   this.vFeedIdx >= this.vQueue.length &&
                   this.duration != null && this.pausedPos >= this.duration - 1.5) {
          // Paused seek into the last moments and the feeds
          // already ended with nothing to draw: that is the
          // end, not eternal buffering.
          this.started = true;
          this.clockBaseMedia = this.pausedPos;
          this.clockBaseCtx = this._nowSec();
          this._setBuffering(false);
          this._maybeEnded();
        } else {
          this._setBuffering(true);
        }
      }
      return;
    }
    var pos = this.position();
    // Start the clock on the first drawable frame.
    if (!this.started) {
      if (this.frames.length) {
        this.started = true;
        this.clockBaseMedia = this.frames[0].timestamp / 1e6;
        this.clockBaseCtx = this._nowSec();
        this._nextAudioCtx = null;
        this.pausedPos = this.clockBaseMedia;
        if (this.hooks.onFirstFrame) this.hooks.onFirstFrame();
        this._scheduleAudio();
      } else {
        this._setBuffering(true);
        return;
      }
    }
    // Advance: drop frames that are behind, draw the current one.
    var drew = false;
    while (this.frames.length > 1 && this.frames[1].timestamp / 1e6 <= pos + 0.001) {
      var f0 = this.frames.shift();
      try { f0.close(); } catch (e) {}
    }
    var f = this.frames[0];
    if (f && f.timestamp / 1e6 <= pos + 0.05) {
      // Draw each distinct frame once; the canvas retains the image
      // between frames, so redrawing on every rAF tick only wastes
      // GPU and inflates the rendered-frame count.
      if (f !== this._lastDrawn) {
        try {
          this.ctx2d.drawImage(f, 0, 0, this.canvas.width, this.canvas.height);
          this.framesRendered++;
          this._lastDrawn = f;
          this._lastDrawnTs = f.timestamp / 1e6;
        } catch (e) {}
      }
      drew = true;
    }
    var starving = !drew && this.frames.length === 0 && !this.feeds.every(function (x) { return x.ended; });
    this._setBuffering(starving);
    if (!starving) this._pumpDecoders();
    this._scheduleAudio();
    this._maybeEnded();
  };

  // Fatal: playback cannot continue. Freeze everything — the
  // error display owns the state from here until a new load().
  // Without this, the render loop kept reporting buffering, the
  // audio kept playing behind the error, and a Pause tap could
  // repaint "Paused" over the failure. Idempotent: the first
  // error wins, later ones (the other feed failing too, a
  // decoder erroring on teardown) are noise.
  WCPlayer.prototype._fatal = function (e) {
    if (this.destroyed || this.fatal) return;
    this.fatal = true;
    if (this._watchdogTimer) { clearInterval(this._watchdogTimer); this._watchdogTimer = null; }
    this.pausedPos = this.position();
    this.paused = true;
    this.started = false;
    this._clearChase();
    if (this._raf) cancelAnimationFrame(this._raf);
    this.feeds.forEach(function (f) { f.destroy(); });
    this.sources.forEach(function (s) { try { s.stop(); } catch (err) {} });
    this.sources = [];
    this.audioOut.forEach(function (d) { try { d.close(); } catch (err) {} });
    this.audioOut = [];
    if (this.audioCtx && this.audioCtx.state === 'running') {
      try { this.audioCtx.suspend(); } catch (err) {}
    }
    this._closeDecoder('v'); this._closeDecoder('a');
    if (this.hooks.onError) {
      // DOMExceptions are not instanceof Error; wrapping one must
      // keep its code/detail/name or the client loses the mapping.
      var err = e instanceof Error ? e : new Error(String(e && e.message || e));
      if (e && e.code && !err.code) err.code = e.code;
      if (e && e.detail && !err.detail) err.detail = e.detail;
      if (e && typeof e.retryPos === 'number' && typeof err.retryPos !== 'number') err.retryPos = e.retryPos;
      if (e && e.name && err.name === 'Error') err.name = e.name;
      this.hooks.onError(err);
    }
  };

  WCPlayer.prototype.destroy = function () {
    this.destroyed = true;
    if (this._watchdogTimer) { clearInterval(this._watchdogTimer); this._watchdogTimer = null; }
    this._clearChase();
    if (this._raf) cancelAnimationFrame(this._raf);
    this.feeds.forEach(function (f) { f.destroy(); });
    this.feeds = [];
    this._closeDecoder('v'); this._closeDecoder('a');
    this.frames.forEach(function (f) { try { f.close(); } catch (e) {} });
    this.frames = [];
    this.audioOut.forEach(function (d) { try { d.close(); } catch (e) {} });
    this.audioOut = [];
    this.sources.forEach(function (s) { try { s.stop(); } catch (e) {} });
    this.sources = [];
    if (this.audioCtx) { try { this.audioCtx.close(); } catch (e) {} this.audioCtx = null; }
  };

  window.WCPlayer = WCPlayer;
  window.TrackFeed = TrackFeed; // exposed for the Node demux test
})();
