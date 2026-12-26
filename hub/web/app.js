// WifiTalkie hub web console. Plain DOM + fetch + Server-Sent Events; all text is set with
// textContent (never innerHTML) because names and messages come from teammates.
(function () {
  'use strict';

  let $ = function (id) {
    return document.getElementById(id);
  };
  let state = null;
  let room = null;
  let map = null;
  let mapFitted = false;
  let events = null;
  let mapData = { positions: [], pins: [] };

  function show(id, on) {
    $(id).classList.toggle('hidden', !on);
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function el(tag, cls, text) {
    let e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }

  function api(path, body) {
    let opts =
      body === undefined
        ? {}
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          };
    return fetch(path, Object.assign({ credentials: 'same-origin' }, opts)).then(function (res) {
      return res
        .json()
        .catch(function () {
          return {};
        })
        .then(function (data) {
          if (res.status === 401 && path !== '/api/login') {
            showLogin();
            throw new Error('auth');
          }
          return { status: res.status, ok: res.ok, data: data };
        });
    });
  }

  function timeText(sec) {
    let d = new Date(sec * 1000);
    let now = new Date();
    let hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === now.toDateString() ? hm : d.toLocaleDateString() + ' ' + hm;
  }

  function ageText(ms) {
    if (ms < 10000) return 'now';
    if (ms < 60000) return Math.floor(ms / 1000) + ' s ago';
    return Math.floor(ms / 60000) + ' min ago';
  }

  window.HubField.init(api);
  window.HubFiles.init(api, refreshState);

  // ---------- login ----------

  function showLogin() {
    window.HubVoice.stop();
    window.HubField.reset();
    window.HubFiles.reset();
    if (events) {
      events.close();
      events = null;
    }
    show('login', true);
    show('join', false);
    show('console', false);
    show('logout', false);
    show('sos', false);
    $('team').textContent = '';
    $('pin').focus();
  }

  $('login-form').addEventListener('submit', function (e) {
    e.preventDefault();
    $('login-error').textContent = '';
    api('/api/login', { pin: $('pin').value }).then(function (r) {
      if (!r.ok) {
        $('login-error').textContent = r.data.error || 'Could not log in';
        return;
      }
      $('pin').value = '';
      start();
    });
  });

  $('logout').addEventListener('click', function () {
    api('/api/logout', {}).then(showLogin, showLogin);
  });

  // ---------- join ----------

  function joinError(msg) {
    $('join-error').textContent = msg || '';
  }

  $('invite-check').addEventListener('click', function () {
    joinError('');
    api('/api/join/preview', { invite: $('invite').value }).then(function (r) {
      let box = $('invite-preview');
      clear(box);
      if (!r.ok) {
        show('invite-preview', false);
        show('step-request', false);
        return joinError(r.data.error);
      }
      box.appendChild(el('div', '', 'Team: ' + r.data.teamName));
      let fp = el('div');
      fp.appendChild(document.createTextNode('Fingerprint: '));
      fp.appendChild(el('code', '', r.data.fingerprint));
      box.appendChild(fp);
      box.appendChild(
        el(
          'div',
          'muted small',
          'Check that the admin phone shows the same fingerprint before you continue.'
        )
      );
      show('invite-preview', true);
      show('step-request', true);
    });
  });

  function showRequest(text) {
    $('request-text').value = text;
    let qrBox = $('request-qr');
    clear(qrBox);
    try {
      let qr = window.qrcode(0, 'M');
      qr.addData(text);
      qr.make();
      let img = new Image();
      img.alt = 'Join request QR code';
      img.src = qr.createDataURL(4, 2);
      qrBox.appendChild(img);
    } catch {
      qrBox.appendChild(el('p', 'muted', 'QR code could not be drawn; use the text.'));
    }
    show('request-out', true);
    show('step-welcome', true);
  }

  $('request-make').addEventListener('click', function () {
    joinError('');
    let path =
      state && state.hub.status === 'pinned' && $('invite').value.trim() === ''
        ? '/api/join/again'
        : '/api/join/request';
    api(path, { name: $('hub-name').value }).then(function (r) {
      if (!r.ok) return joinError(r.data.error);
      showRequest(r.data.requestText);
    });
  });

  $('request-copy').addEventListener('click', function () {
    let t = $('request-text');
    t.select();
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(t.value);
    else document.execCommand('copy');
  });

  $('welcome-accept').addEventListener('click', function () {
    joinError('');
    let btn = $('welcome-accept');
    btn.disabled = true;
    api('/api/join/welcome', { welcome: $('welcome').value }).then(function (r) {
      btn.disabled = false;
      if (!r.ok) return joinError(r.data.error);
      $('welcome').value = '';
      refreshState();
    });
  });

  // ---------- console ----------

  function renderHeader() {
    let h = state.hub;
    let bits = [];
    if (h.teamName) bits.push(h.teamName);
    if (h.name) bits.push('as ' + h.name);
    bits.push(h.links + (h.links === 1 ? ' link' : ' links'));
    (state.bridges || []).forEach(function (b) {
      bits.push(
        b.connected
          ? 'bridged to ' + b.name + ' (' + b.remoteOnline + ' online there)'
          : 'bridge to ' + b.name + ': connecting'
      );
    });
    $('team').textContent = bits.join(' · ');
    $('foot').textContent =
      'Hub ' +
      h.ip +
      ' · tcp ' +
      h.tcpPort +
      ' · udp ' +
      h.udpPort +
      (h.fingerprint ? ' · team ' + h.fingerprint : '');
  }

  function renderSos() {
    let box = $('sos');
    clear(box);
    state.sos.forEach(function (a) {
      box.appendChild(
        el(
          'div',
          '',
          'SOS: ' +
            a.author +
            ' (' +
            a.reason +
            ') on Ch ' +
            a.roomId +
            ' at ' +
            timeText(a.claimedAt)
        )
      );
    });
    show('sos', state.sos.length > 0);
  }

  function renderRoster() {
    $('online-count').textContent = '(' + state.onlineCount + ' online)';
    let talkers = $('talkers');
    clear(talkers);
    state.talkers.forEach(function (t) {
      talkers.appendChild(el('div', 'talker', t.name + ' is talking on Ch ' + t.roomId));
    });
    let list = $('roster');
    clear(list);
    state.members.forEach(function (m) {
      let li = el('li', 'p-' + m.presence);
      li.appendChild(el('div', 'avatar', m.initial));
      let who = el('div', 'who');
      who.appendChild(el('div', 'name', m.isSelf ? m.name + ' (this hub)' : m.name));
      let status = m.talkingRoomId ? 'Talking on Ch ' + m.talkingRoomId : m.statusText;
      who.appendChild(el('div', 'status', status));
      li.appendChild(who);
      li.appendChild(el('span', 'badge', m.roleText));
      list.appendChild(li);
    });
    $('unknown').textContent =
      state.unknownNearby > 0 ? state.unknownNearby + ' unknown device(s) nearby' : '';
  }

  function renderRooms() {
    let box = $('rooms');
    clear(box);
    if (room === null && state.rooms.length) room = state.rooms[0].roomId;
    state.rooms.forEach(function (r) {
      let b = el('button', r.roomId === room ? 'active' : '', r.label);
      b.type = 'button';
      b.addEventListener('click', function () {
        room = r.roomId;
        renderRooms();
        loadChat();
      });
      box.appendChild(b);
    });
  }

  function loadChat() {
    if (room === null) return;
    let wanted = room;
    api('/api/chat?room=' + wanted).then(function (r) {
      if (!r.ok || wanted !== room) return;
      let list = $('messages');
      clear(list);
      r.data.messages.forEach(function (m) {
        let li = el('li', (m.isSelf ? 'self ' : '') + 'k-' + m.kind);
        li.appendChild(el('div', 'meta', m.author + ' · ' + timeText(m.claimedAt)));
        if (m.file) window.HubFiles.render(li, m.file, wanted);
        else li.appendChild(el('div', '', m.text));
        list.appendChild(li);
      });
      if (r.data.messages.length === 0)
        list.appendChild(el('li', 'muted', 'No messages on this channel yet.'));
      if (stickBottom || list.dataset.room !== String(wanted)) scrollChatToBottom();
      list.dataset.room = String(wanted);
    });
  }

  // Follow new messages unless the reader scrolled up. While the chat tab is hidden (narrow
  // layout) the list has no height, so the scroll is redone when the tab is shown.
  let stickBottom = true;
  function scrollChatToBottom() {
    let list = $('messages');
    list.scrollTop = list.scrollHeight;
    stickBottom = true;
  }
  $('messages').addEventListener('scroll', function () {
    let list = $('messages');
    if (list.clientHeight === 0) return;
    stickBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  });

  let sending = false;
  $('send-form').addEventListener('submit', function (e) {
    e.preventDefault();
    let input = $('send-text');
    let text = input.value;
    let files = window.HubFiles;
    if (room === null || sending || !(text.trim() || files.picked())) return;
    $('send-error').textContent = '';
    sending = true;
    input.disabled = true;
    $('send-go').textContent = files.picked() ? 'Sending…' : 'Send';
    let sent = files.picked()
      ? files.send(room, text)
      : api('/api/chat', { roomId: room, text: text });
    sent.then(function (r) {
      sending = false;
      input.disabled = false;
      $('send-go').textContent = 'Send';
      if (!r.ok) {
        $('send-error').textContent = r.data.error || 'Could not send';
        return;
      }
      input.value = '';
      input.focus();
      stickBottom = true;
      loadChat();
    });
  });

  function initials(name) {
    return (name || '?').trim().charAt(0).toUpperCase() || '?';
  }

  function loadMap() {
    api('/api/map').then(function (r) {
      if (!r.ok) return;
      mapData = r.data;
      renderMap();
    });
  }

  function renderMap() {
    if (!map) map = new window.SlippyMap($('map'));
    let markers = [];
    mapData.positions.forEach(function (p) {
      markers.push({
        id: 'p' + p.peerIdHex,
        lat: p.lat,
        lon: p.lon,
        kind: 'person',
        text: initials(p.name),
        label: p.name,
        title: p.name + ', ' + ageText(p.ageMs) + ', ±' + p.accuracyM + ' m',
      });
    });
    mapData.pins.forEach(function (p) {
      markers.push({
        id: 'pin' + p.id,
        lat: p.lat,
        lon: p.lon,
        kind: 'pin',
        text: p.label || 'Pin',
        title: p.label + ' by ' + p.author + ' (Ch ' + p.roomId + ')',
      });
    });
    map.setMarkers(markers);
    map.setEmptyNote(
      markers.length
        ? ''
        : 'No shared positions or pins yet. Teammates turn on location sharing in the Map tab.'
    );
    if (!mapFitted && markers.length) mapFitted = map.fit(markers);
    let list = $('map-list');
    clear(list);
    markers.forEach(function (m) {
      let li = el('li', '', (m.kind === 'pin' ? 'Pin: ' : '') + (m.title || m.label));
      li.addEventListener('click', function () {
        map.setView(m.lat, m.lon, Math.max(map.zoom, 16));
      });
      list.appendChild(li);
    });
  }

  $('map-fit').addEventListener('click', function () {
    if (map) map.fit(map.markers);
  });

  document.querySelectorAll('.tabs button').forEach(function (b) {
    b.addEventListener('click', function () {
      document.querySelectorAll('.tabs button').forEach(function (x) {
        x.classList.toggle('active', x === b);
      });
      document.querySelectorAll('.tab').forEach(function (t) {
        t.classList.toggle('active', t.id === 'tab-' + b.dataset.tab);
      });
      if (b.dataset.tab === 'map' && map) {
        map.render();
        if (!mapFitted && map.markers.length) mapFitted = map.fit(map.markers);
      }
      if (b.dataset.tab === 'chat' && stickBottom) scrollChatToBottom();
    });
  });

  function refreshState() {
    return api('/api/state').then(function (r) {
      if (!r.ok) return;
      let wasMember = state && (state.hub.status === 'member' || state.hub.status === 'admin');
      state = r.data;
      let member = state.hub.status === 'member' || state.hub.status === 'admin';
      show('login', false);
      show('logout', true);
      show('join', !member);
      show('console', member);
      renderHeader();
      if (!member) {
        show('sos', false);
        if (state.hub.status === 'pinned') show('step-request', true);
        return;
      }
      renderSos();
      renderRoster();
      renderRooms();
      window.HubVoice.update(state.rooms, state.talkers);
      if (!wasMember) {
        loadChat();
        loadMap();
        window.HubField.load();
      }
    });
  }

  function connectEvents() {
    if (events) events.close();
    events = new EventSource('/api/events');
    events.addEventListener('state', refreshState);
    events.addEventListener('chat', loadChat);
    events.addEventListener('map', loadMap);
    events.addEventListener('field', window.HubField.load);
    events.onopen = function () {
      refreshState();
      window.HubField.load();
    };
  }

  function start() {
    api('/api/session').then(function (r) {
      if (!r.data.authed) return showLogin();
      window.HubVoice.start(r.data);
      refreshState().then(function () {
        connectEvents();
        if (state && (state.hub.status === 'member' || state.hub.status === 'admin')) {
          loadChat();
          loadMap();
          window.HubField.load();
        }
      });
    });
  }

  setInterval(function () {
    if (
      state &&
      (state.hub.status === 'member' || state.hub.status === 'admin') &&
      mapData.positions.length
    )
      renderMap();
  }, 15000);

  start();
})();
