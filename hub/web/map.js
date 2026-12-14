// Tiny slippy map for the hub console: OpenStreetMap raster tiles, drag to pan, wheel / buttons
// to zoom, and DOM markers. No third-party script, so the console keeps a strict CSP.
(function () {
  'use strict';

  let TILE = 256;
  let MIN_Z = 2;
  let MAX_Z = 19;
  let TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';

  function worldSize(z) {
    return Math.pow(2, z) * TILE;
  }

  function lonToX(lon, z) {
    return ((lon + 180) / 360) * worldSize(z);
  }

  function latToY(lat, z) {
    let clamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
    let r = (clamped * Math.PI) / 180;
    return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * worldSize(z);
  }

  function xToLon(x, z) {
    return (x / worldSize(z)) * 360 - 180;
  }

  function yToLat(y, z) {
    let n = Math.PI - (2 * Math.PI * y) / worldSize(z);
    return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  }

  function el(tag, cls, text) {
    let e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function SlippyMap(container) {
    this.container = container;
    this.lat = 20;
    this.lon = 0;
    this.zoom = 2;
    this.tiles = new Map();
    this.markers = [];
    this.tileLayer = el('div');
    this.markerLayer = el('div');
    container.appendChild(this.tileLayer);
    container.appendChild(this.markerLayer);

    let zoom = el('div', 'zoom');
    let plus = el('button', '', '+');
    let minus = el('button', '', '−');
    plus.type = minus.type = 'button';
    plus.setAttribute('aria-label', 'Zoom in');
    minus.setAttribute('aria-label', 'Zoom out');
    let self = this;
    plus.addEventListener('click', function () {
      self.setView(self.lat, self.lon, self.zoom + 1);
    });
    minus.addEventListener('click', function () {
      self.setView(self.lat, self.lon, self.zoom - 1);
    });
    zoom.appendChild(plus);
    zoom.appendChild(minus);
    container.appendChild(zoom);

    let attrib = el('div', 'attrib');
    attrib.appendChild(document.createTextNode('© '));
    let a = el('a', '', 'OpenStreetMap');
    a.href = 'https://www.openstreetmap.org/copyright';
    a.target = '_blank';
    a.rel = 'noopener';
    attrib.appendChild(a);
    attrib.appendChild(document.createTextNode(' contributors'));
    container.appendChild(attrib);

    this.emptyNote = el('div', 'empty hidden');
    container.appendChild(this.emptyNote);

    this.bindDrag();
    container.addEventListener(
      'wheel',
      function (e) {
        e.preventDefault();
        self.setView(self.lat, self.lon, self.zoom + (e.deltaY < 0 ? 1 : -1));
      },
      { passive: false }
    );
    if (window.ResizeObserver) {
      new ResizeObserver(function () {
        self.render();
      }).observe(container);
    }
  }

  SlippyMap.prototype.bindDrag = function () {
    let self = this;
    let drag = null;
    this.container.addEventListener('pointerdown', function (e) {
      if (e.target.closest && e.target.closest('button, a, .marker')) return;
      drag = {
        x: e.clientX,
        y: e.clientY,
        cx: lonToX(self.lon, self.zoom),
        cy: latToY(self.lat, self.zoom),
      };
      self.container.setPointerCapture(e.pointerId);
    });
    this.container.addEventListener('pointermove', function (e) {
      if (!drag) return;
      let cx = drag.cx - (e.clientX - drag.x);
      let cy = drag.cy - (e.clientY - drag.y);
      self.lat = yToLat(Math.max(0, Math.min(worldSize(self.zoom), cy)), self.zoom);
      self.lon = xToLon(cx, self.zoom);
      self.render();
    });
    let end = function () {
      drag = null;
    };
    this.container.addEventListener('pointerup', end);
    this.container.addEventListener('pointercancel', end);
  };

  SlippyMap.prototype.setView = function (lat, lon, zoom) {
    this.lat = lat;
    this.lon = ((((lon + 180) % 360) + 360) % 360) - 180;
    this.zoom = Math.max(MIN_Z, Math.min(MAX_Z, Math.round(zoom)));
    this.render();
  };

  /** Centers on the points; picks the largest zoom that shows them all. */
  SlippyMap.prototype.fit = function (points) {
    // A hidden map (narrow layout, other tab open) has no size; fit again once it is shown.
    if (!points.length || !this.container.clientWidth) return false;
    let w = this.container.clientWidth;
    let h = this.container.clientHeight || 300;
    let minLat = Infinity,
      maxLat = -Infinity,
      minLon = Infinity,
      maxLon = -Infinity;
    points.forEach(function (p) {
      minLat = Math.min(minLat, p.lat);
      maxLat = Math.max(maxLat, p.lat);
      minLon = Math.min(minLon, p.lon);
      maxLon = Math.max(maxLon, p.lon);
    });
    let z = 17;
    while (z > MIN_Z) {
      let dx = lonToX(maxLon, z) - lonToX(minLon, z);
      let dy = latToY(minLat, z) - latToY(maxLat, z);
      if (dx < w - 80 && dy < h - 80) break;
      z -= 1;
    }
    this.setView((minLat + maxLat) / 2, (minLon + maxLon) / 2, z);
    return true;
  };

  /** markers: [{ id, lat, lon, kind: 'person' | 'pin', text, label }] */
  SlippyMap.prototype.setMarkers = function (markers) {
    this.markers = markers;
    this.markerLayer.textContent = '';
    let self = this;
    markers.forEach(function (m) {
      let node = el('div', 'marker' + (m.kind === 'pin' ? ' pin' : ''));
      let body = el('div', m.kind === 'pin' ? 'flag' : 'dot', m.text);
      node.appendChild(body);
      if (m.label) node.appendChild(el('div', 'label', m.label));
      node.title = m.title || m.label || '';
      m.node = node;
      self.markerLayer.appendChild(node);
    });
    this.render();
  };

  SlippyMap.prototype.setEmptyNote = function (text) {
    this.emptyNote.textContent = text || '';
    this.emptyNote.classList.toggle('hidden', !text);
  };

  SlippyMap.prototype.render = function () {
    let w = this.container.clientWidth;
    let h = this.container.clientHeight;
    if (!w || !h) return;
    let z = this.zoom;
    let n = Math.pow(2, z);
    let cx = lonToX(this.lon, z);
    let cy = latToY(this.lat, z);
    let left = cx - w / 2;
    let top = cy - h / 2;
    let x0 = Math.floor(left / TILE);
    let x1 = Math.floor((left + w) / TILE);
    let y0 = Math.max(0, Math.floor(top / TILE));
    let y1 = Math.min(n - 1, Math.floor((top + h) / TILE));
    let keep = new Set();
    for (let ty = y0; ty <= y1; ty += 1) {
      for (let tx = x0; tx <= x1; tx += 1) {
        let wrapped = ((tx % n) + n) % n;
        let key = z + '/' + tx + '/' + ty;
        keep.add(key);
        let img = this.tiles.get(key);
        if (!img) {
          img = new Image();
          img.className = 'tile';
          img.alt = '';
          img.referrerPolicy = 'strict-origin-when-cross-origin';
          img.decoding = 'async';
          img.src = TILE_URL.replace('{z}', z).replace('{x}', wrapped).replace('{y}', ty);
          this.tiles.set(key, img);
          this.tileLayer.appendChild(img);
        }
        img.style.left = Math.round(tx * TILE - left) + 'px';
        img.style.top = Math.round(ty * TILE - top) + 'px';
      }
    }
    let self = this;
    this.tiles.forEach(function (img, key) {
      if (!keep.has(key)) {
        img.remove();
        self.tiles.delete(key);
      }
    });
    this.markers.forEach(function (m) {
      if (!m.node) return;
      m.node.style.left = Math.round(lonToX(m.lon, z) - left) + 'px';
      m.node.style.top = Math.round(latToY(m.lat, z) - top) + 'px';
    });
  };

  window.SlippyMap = SlippyMap;
})();
