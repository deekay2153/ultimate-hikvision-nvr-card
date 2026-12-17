/* Ultimate Hikvision NVR card: the layer that makes the wall work in any house.
 *
 *  - Defaults: the wall layout, live tiles, 5 columns (2 on a phone).
 *  - Zero config: when the card's options do not list cameras (`fast_live`),
 *    every channel the integration reports gets its Home Assistant camera
 *    entity and that camera's motion sensors, and the first PTZ channel gets
 *    the joystick and its named presets. Anything set in the options wins.
 *  - The joystick drives the camera through the integration's own services
 *    (hikvision_nvr.ptz and ptz_aim) instead of hand-made scripts. Setting
 *    `script:` in `ptz.joystick` still uses your scripts.
 */
(() => {
  const TAG = "ultimate-nvr-card";
  const STICK = "arcane-ptz-joystick";
  const ZOOM_SPEED = 60;

  // ---- defaults and zero config -------------------------------------------------
  customElements.whenDefined(TAG).then(() => {
    const proto = customElements.get(TAG).prototype;
    if (proto.__ultimate) return;
    proto.__ultimate = true;

    const originalSetConfig = proto.setConfig;
    proto.setConfig = function (config) {
      originalSetConfig.call(this, {
        layout: "wall",
        live_tiles: true,
        columns: 5,
        columns_narrow: 2,
        ...(config || {}),
      });
      this._ultAuto = false;
    };

    const isMotion = (hass, id) => {
      const state = hass.states[id];
      const kind = state && state.attributes && state.attributes.device_class;
      return kind === "motion" || kind === "occupancy";
    };

    const autoConfig = (host) => {
      const config = host._config || {};
      const device = host._device;
      const hass = host._hass;
      const next = { ...config };
      if (!config.fast_live) {
        const fast = {};
        for (const channel of device.channels || []) {
          if (!channel.entity_id) continue; // no camera entity: the card's own live view
          const entry = { entity: channel.entity_id };
          const registry = hass.entities || {};
          const owner = registry[channel.entity_id] && registry[channel.entity_id].device_id;
          if (owner) {
            const motion = Object.values(registry)
              .filter((e) => e.device_id === owner && e.entity_id.startsWith("binary_sensor."))
              .map((e) => e.entity_id)
              .filter((id) => isMotion(hass, id));
            if (motion.length) entry.motion = motion;
          }
          fast[channel.id] = entry;
        }
        next.fast_live = fast;
      }
      if (config.ptz === undefined) {
        const ptz = (device.channels || []).find((channel) => channel.ptz);
        if (ptz) {
          next.ptz = {
            channel: ptz.id,
            joystick: { service: "hikvision_nvr", device_id: device.id, channel: ptz.id },
            presets: "auto",
          };
        }
      } else if (config.ptz && !(config.ptz.joystick && config.ptz.joystick.script)) {
        next.ptz = {
          ...config.ptz,
          joystick: {
            service: "hikvision_nvr",
            device_id: device.id,
            channel: Number(config.ptz.channel),
            ...(config.ptz.joystick || {}),
          },
        };
      }
      // A twin-lens camera (a panoramic lens that steers a PTZ, e.g. TandemVu)
      // shows up as two channels at one address. It spots people and vehicles
      // on the panoramic lens only, so the PTZ borrows that lens's markers.
      // Exactly one other channel at the address: an encoder or a multi-lens
      // camera (three or more channels at one address) is never linked.
      if (next.ptz && next.ptz.linked === undefined) {
        const channels = device.channels || [];
        const own = channels.find((channel) => channel.id === Number(next.ptz.channel));
        const twins = own && own.ip_address
          ? channels.filter((channel) => channel.id !== own.id && channel.ip_address === own.ip_address).map((c) => c.id)
          : [];
        if (twins.length === 1) next.ptz = { ...next.ptz, linked: twins };
      }
      host._config = next;
      // Slots with no camera (offline) are left off unless asked for.
      if (!config.channels && config.show_offline !== true && Array.isArray(host._channels)) {
        const online = host._channels.filter((channel) => channel.online !== false);
        if (online.length) {
          host._channels = online;
          if (!online.some((channel) => channel.id === host._selected)) host._selected = online[0].id;
        }
      }
      if (next.ptz && next.ptz.presets === "auto") loadPresets(host);
    };

    // The camera's named presets become the "Views" list.
    const loadPresets = async (host) => {
      const ptz = host._config.ptz;
      ptz.presets = [];
      try {
        const reply = await host._hass.callService(
          "hikvision_nvr",
          "ptz_presets",
          { channel: Number(ptz.channel), device_id: host._device.id },
          undefined,
          false,
          true
        );
        const list = (reply && reply.response && reply.response.presets) || [];
        ptz.presets = list.map((p) => ({ name: p.name, preset: p.id, icon: "mdi:target" }));
        const W = proto.__flWall;
        if (ptz.presets.length && W && W.refreshPtz) W.refreshPtz(host);
      } catch (err) {
        console.info("ultimate-nvr-card: no PTZ preset list", err);
      }
    };

    const originalRender = proto._render;
    proto._render = function (...args) {
      if (!this._ultAuto && this._device && this._hass) {
        this._ultAuto = true;
        try {
          autoConfig(this);
        } catch (err) {
          console.warn("ultimate-nvr-card: automatic setup failed", err);
        }
      }
      return originalRender.apply(this, args);
    };
  });

  // ---- standard-definition streams shown at their real shape --------------------
  // Analogue (TVI / AHD) recorders often send the small stream as 704x576 or
  // 720x480 and the like: a widescreen picture packed into a nearly square
  // frame, meant to be stretched back out when shown. A browser shows those
  // pixels as they are, so the picture comes out squashed. Any video or still
  // picture on the card with one of these sizes is stretched to `sd_aspect`
  // (default 16:9; "4:3" for old 4:3 cameras; "off" leaves them as they are).
  //
  // The stretch uses the CSS `scale` property, not `transform`: the camera
  // player zooms and pans with `transform` and the two combine instead of
  // overwriting each other. A player that redraws its video can still wipe
  // the inline style, so every check compares what is really on the element
  // (0.1.5 only remembered what it had set, and never put it back).
  const SD_SIZES = new Set([
    "704x576", "720x576", "704x480", "720x480",
    "352x288", "352x240", "960x576", "960x480",
  ]);
  const ASPECTS = { "16:9": 16 / 9, "4:3": 4 / 3 };

  customElements.whenDefined(TAG).then(() => {
    const proto = customElements.get(TAG).prototype;
    if (proto.__ultSdAspect) return;
    proto.__ultSdAspect = true;

    const target = (host) => {
      const option = host._config && host._config.sd_aspect;
      if (option === "off" || option === false) return 0;
      return ASPECTS[option] || ASPECTS["16:9"];
    };

    const clear = (el) => {
      if (el.__ultSdScale) {
        el.__ultSdScale = null;
        el.__ultSdWant = null;
        if (el.style.scale) el.style.scale = "";
        if (el.__ultSdClip) el.style.clipPath = "";
        el.__ultSdClip = null;
      }
    };

    // Scale the element about its centre so the picture it draws (contain or
    // cover) has the wanted shape instead of the frame's own.
    const fit = (el, want) => {
      const w = el.tagName === "VIDEO" ? el.videoWidth : el.naturalWidth;
      const h = el.tagName === "VIDEO" ? el.videoHeight : el.naturalHeight;
      // Layout size: `scale` does not change it.
      const W = el.offsetWidth;
      const H = el.offsetHeight;
      if (!want || !SD_SIZES.has(`${w}x${h}`) || !W || !H) {
        clear(el);
        return;
      }
      // "fill" already stretches the picture to the box, so leave it alone.
      const objectFit = getComputedStyle(el).objectFit;
      if (objectFit !== "cover" && objectFit !== "contain") {
        clear(el);
        return;
      }
      const cover = objectFit === "cover";
      const size = (aspect) => {
        const wide = W / H > aspect;
        // contain: the side that runs out first; cover: the other one.
        return wide !== cover ? [H * aspect, H] : [W, W / aspect];
      };
      const [nw, nh] = size(w / h);
      const [tw, th] = size(want);
      let sx = tw / nw;
      let sy = th / nh;
      let clip = "";
      if (cover) {
        // A covering picture must still fill its box: grow it until neither
        // side is short, then clip it back to the box it had.
        const k = 1 / Math.min(sx, sy);
        sx *= k;
        sy *= k;
        const ix = ((1 - 1 / sx) / 2) * 100;
        const iy = ((1 - 1 / sy) / 2) * 100;
        clip = `inset(${iy.toFixed(2)}% ${ix.toFixed(2)}%)`;
      }
      const value = `${sx.toFixed(4)} ${sy.toFixed(4)}`;
      // The browser rewrites values in its own form ("1.4500" -> "1.45"), so
      // remember what it shows after our write and compare with that; a
      // compare against our own string would rewrite on every check.
      if (el.__ultSdWant !== value + clip || el.style.scale !== el.__ultSdScale ||
          el.style.clipPath !== (el.__ultSdClip || "")) {
        el.__ultSdWant = value + clip;
        el.style.transformOrigin = "center";
        el.style.scale = value;
        el.style.clipPath = clip;
        el.__ultSdScale = el.style.scale;
        el.__ultSdClip = el.style.clipPath || null;
      }
    };

    const pictures = (root) => {
      const out = [];
      const stack = [root];
      while (stack.length) {
        const node = stack.pop();
        if (!node) continue;
        if (node.tagName === "VIDEO" || node.tagName === "IMG") out.push(node);
        if (node.shadowRoot) stack.push(...node.shadowRoot.children);
        if (node.children) stack.push(...node.children);
      }
      return out;
    };

    const watch = (host, el) => {
      if (el.__ultSdWatch) return;
      el.__ultSdWatch = true;
      const again = () => fit(el, target(host));
      el.addEventListener(el.tagName === "VIDEO" ? "loadedmetadata" : "load", again);
      if (el.tagName === "VIDEO") el.addEventListener("resize", again);
      if (window.ResizeObserver) new ResizeObserver(again).observe(el);
      // Put the stretch straight back if the player rewrites the style.
      if (window.MutationObserver) {
        new MutationObserver(() => {
          if (el.__ultSdScale && (el.style.scale !== el.__ultSdScale ||
              el.style.clipPath !== (el.__ultSdClip || ""))) again();
        }).observe(el, { attributes: true, attributeFilter: ["style"] });
      }
    };

    // `sd_debug: true`: a small panel on the card listing every picture it
    // holds, with the size the browser reports, the box it is drawn in and the
    // stretch applied. For pinning down a picture that comes out the wrong
    // shape on one device (a screenshot of the panel says it all).
    const report = (host, list) => {
      const root = host.shadowRoot;
      let panel = root.querySelector(".ult-sd-debug");
      if (!(host._config && host._config.sd_debug)) {
        if (panel) panel.remove();
        return;
      }
      if (!panel) {
        panel = document.createElement("pre");
        panel.className = "ult-sd-debug";
        panel.style.cssText =
          "position:fixed;left:8px;bottom:8px;z-index:2147483647;margin:0;" +
          "padding:6px 8px;max-width:calc(100vw - 16px);overflow:hidden;" +
          "white-space:pre-wrap;font:11px/1.35 monospace;color:#fff;" +
          "background:rgba(0,0,0,.78);border-radius:6px;pointer-events:none";
        root.appendChild(panel);
      }
      const n = (v) => Math.round(v);
      // Every video, and the pictures big enough to matter: the timeline's
      // small thumbnails would push the useful lines off the screen.
      const shown = list.filter((el) => el.tagName === "VIDEO" || el.offsetWidth >= 120);
      const lines = shown.map((el) => {
        const w = el.tagName === "VIDEO" ? el.videoWidth : el.naturalWidth;
        const h = el.tagName === "VIDEO" ? el.videoHeight : el.naturalHeight;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return (
          `${el.tagName === "VIDEO" ? "video" : "image"} ${w}x${h}` +
          ` box ${el.offsetWidth}x${el.offsetHeight}` +
          ` shown ${n(r.width)}x${n(r.height)}@${n(r.left)},${n(r.top)}` +
          ` fit ${cs.objectFit} scale ${el.style.scale || "-"}` +
          (cs.transform && cs.transform !== "none" ? ` transform ${cs.transform}` : "")
        );
      });
      const ua = navigator.userAgent.replace(/^Mozilla\/5\.0 /, "");
      panel.textContent =
        `card __CARD_VERSION__ sd_aspect ${(host._config && host._config.sd_aspect) || "16:9"}\n` +
        `${ua}\n${lines.join("\n") || "no pictures"}` +
        (list.length > shown.length ? `\n+${list.length - shown.length} small pictures` : "");
    };

    const scan = (host) => {
      if (!host.isConnected) {
        clearInterval(host._ultSdTimer);
        host._ultSdTimer = null;
        return;
      }
      const want = target(host);
      const list = pictures(host.shadowRoot);
      for (const el of list) {
        watch(host, el);
        fit(el, want);
      }
      try {
        report(host, list);
      } catch (_) {
        /* the readout must never stop the stretch */
      }
    };

    // New players appear inside the card at any time (camera switches, live
    // tiles, replays), so look for them every couple of seconds while shown.
    const start = (host) => {
      if (host._ultSdTimer || !host.shadowRoot) return;
      host._ultSdTimer = setInterval(() => scan(host), 2000);
      scan(host);
    };

    const originalRender = proto._render;
    proto._render = function (...args) {
      const result = originalRender.apply(this, args);
      start(this);
      return result;
    };
    const originalConnected = proto.connectedCallback;
    proto.connectedCallback = function (...args) {
      const result = originalConnected ? originalConnected.apply(this, args) : undefined;
      if (this._config) start(this);
      return result;
    };
  });

  // ---- the joystick through the integration -----------------------------------
  customElements.whenDefined(STICK).then(() => {
    const P = customElements.get(STICK).prototype;
    if (P.__ultimateService) return;
    P.__ultimateService = true;
    // Set by the layer above when no script of your own was given.
    const service = (el) => (el._config && el._config.service === "hikvision_nvr" ? el._config : null);
    const target = (c) => ({
      channel: Number(c.channel),
      ...(c.device_id ? { device_id: c.device_id } : {}),
    });
    const send = (el, name, data) =>
      el._hass
        .callService("hikvision_nvr", name, data)
        .catch((err) => console.warn("ultimate-nvr-card: PTZ call failed", err));

    const originalCall = P._call;
    P._call = function (script, data) {
      const c = service(this);
      if (!c) return originalCall.call(this, script, data);
      if (!this._hass || !script) return Promise.resolve();
      const t = target(c);
      const speed = Number(c.zoom_speed) || ZOOM_SPEED;
      if (script === this._aimScript) return send(this, "ptz_aim", { ...t, ...(data || {}) });
      if (script === this._zoomIn) return send(this, "ptz", { ...t, zoom: speed, duration: 0 });
      if (script === this._zoomOut) return send(this, "ptz", { ...t, zoom: -speed, duration: 0 });
      if (script === this._zoomStop) return send(this, "ptz", { ...t, duration: 0 });
      if (script === this._zoomOutFull) return send(this, "ptz", { ...t, zoom: -100, duration: 4 });
      return Promise.resolve();
    };

    const originalPump = P._pump;
    P._pump = async function () {
      const c = service(this);
      if (!c) return originalPump.call(this);
      if (this._busy || !this._hass) return;
      const t = this._target;
      if (this._sent && this._sent.pan === t.pan && this._sent.tilt === t.tilt) return;
      this._busy = true;
      this._sent = t;
      // Continuous move (duration 0) until the next call; 0 / 0 stops.
      await send(this, "ptz", { ...target(c), pan: t.pan, tilt: t.tilt, duration: 0 });
      await new Promise((resolve) => setTimeout(resolve, 60));
      this._busy = false;
      this._pump();
    };
  });

  // ---- card picker ---------------------------------------------------------------
  window.customCards = window.customCards || [];
  if (!window.customCards.some((c) => c.type === TAG)) {
    window.customCards.push({
      type: TAG,
      name: "Ultimate Hikvision NVR",
      description: "Camera wall for a Hikvision recorder: live grid, PTZ joystick, person / vehicle timeline.",
      preview: false,
      documentationURL: "https://github.com/deekay2153/ultimate-hikvision-nvr-card",
    });
  }
})();
