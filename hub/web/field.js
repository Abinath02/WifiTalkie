// Site board of the web console (ADR-066): people, trips, dangers, shift report. All text is set
// with textContent (never innerHTML) because names and places come from teammates.
(function () {
  'use strict';

  let $ = function (id) {
    return document.getElementById(id);
  };
  let api = null;
  let data = null;
  let level = 'care';
  let hours = 12;
  let busy = false;
  // The button that was pressed once and waits for the second press. Kept here because a new
  // message redraws the lists.
  let armed = null;
  let armedTimer = null;

  function el(tag, cls, text) {
    let e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function show(id, on) {
    $(id).classList.toggle('hidden', !on);
  }

  function setError(msg) {
    $('field-error').textContent = msg || '';
  }

  function setBusy(on) {
    busy = on;
    document.querySelectorAll('#tab-site button').forEach(function (b) {
      b.disabled = on;
    });
  }

  function act(body) {
    if (busy) return Promise.resolve(null);
    setError('');
    setBusy(true);
    return api('/api/field', body).then(
      function (r) {
        setBusy(false);
        if (!r.ok) setError(r.data.error || 'That did not work. Try again.');
        load();
        return r.ok ? r.data : null;
      },
      function () {
        setBusy(false);
        setError('The hub did not answer. Try again.');
        return null;
      }
    );
  }

  /** A button that needs a second press within 4 seconds. */
  function confirmButton(key, label, body) {
    let b = el('button', 'ghost small-btn', armed === key ? 'Sure? Press again' : label);
    b.type = 'button';
    b.disabled = busy;
    b.dataset.key = key;
    b.addEventListener('click', function () {
      clearTimeout(armedTimer);
      if (armed === key) {
        armed = null;
        act(body);
        return;
      }
      armed = key;
      armedTimer = setTimeout(function () {
        armed = null;
        render();
      }, 4000);
      render();
      // The button was drawn again: keep the keyboard on it.
      let again = document.querySelector('[data-key="' + key + '"]');
      if (again) again.focus();
    });
    return b;
  }

  function row(cls, title, lines, button) {
    let li = el('li', cls);
    let who = el('div', 'who');
    who.appendChild(el('div', 'name', title));
    lines.forEach(function (l) {
      if (l.text) who.appendChild(el('div', l.warn ? 'status warn' : 'status', l.text));
    });
    li.appendChild(who);
    if (button) li.appendChild(button);
    return li;
  }

  function renderAttention() {
    let box = $('attention');
    clear(box);
    data.attention.forEach(function (t) {
      box.appendChild(el('div', '', t));
    });
    show('attention', data.attention.length > 0);
    $('site-tab-count').textContent =
      data.attention.length > 0 ? ' (' + data.attention.length + ')' : '';
  }

  function renderDangers() {
    $('danger-title').textContent = data.dangers.title;
    let list = $('danger-list');
    clear(list);
    data.dangers.rows.forEach(function (d) {
      list.appendChild(
        row(
          'd-' + d.level,
          (d.level === 'stop' ? 'Keep out: ' : '') + d.what + ' · ' + (d.place || 'whole site'),
          [
            { text: d.text },
            { text: d.here.length ? 'There now: ' + d.here.join(', ') : '', warn: true },
          ],
          d.canClose ? confirmButton('safe' + d.id, 'It is over', { do: 'safe', id: d.id }) : null
        )
      );
    });
  }

  function renderWords() {
    let words = $('danger-words');
    clear(words);
    data.dangers.words.forEach(function (w) {
      let b = el('button', '', w);
      b.type = 'button';
      b.disabled = busy;
      b.addEventListener('click', function () {
        $('danger-what').value = w;
        $('danger-place').focus();
      });
      words.appendChild(b);
    });
  }

  function renderTrips() {
    $('trip-title').textContent = data.trips.title;
    let list = $('trip-list');
    clear(list);
    data.trips.rows.forEach(function (t) {
      list.appendChild(
        row(
          t.late ? 'late' : '',
          t.name + (t.place ? ' · ' + t.place : ''),
          [
            { text: t.text, warn: t.late },
            { text: t.dangers.length ? 'Danger there: ' + t.dangers.join('; ') : '', warn: true },
          ],
          t.canClose ? confirmButton('back' + t.id, 'Is back', { do: 'back', id: t.id }) : null
        )
      );
    });
  }

  function renderPeopleActions() {
    $('roll-status').textContent = data.roll ? 'Roll call by ' + data.roll.by + ' is running.' : '';
    show('roll-status', !!data.roll);
    let box = $('people-actions');
    clear(box);
    if (data.canLead) {
      box.appendChild(
        data.roll
          ? confirmButton('rollEnd', 'End roll call', { do: 'rollEnd' })
          : confirmButton('roll', 'Start roll call', { do: 'roll' })
      );
    }
    if (data.canCheckIn) {
      [
        ['ok', 'I am at the hub, OK'],
        ['off', 'Nobody at the hub'],
      ].forEach(function (c) {
        let b = el('button', 'ghost small-btn', c[1]);
        b.type = 'button';
        b.disabled = busy;
        b.addEventListener('click', function () {
          act({ do: 'checkIn', state: c[0] });
        });
        box.appendChild(b);
      });
    }
  }

  function renderPeople() {
    $('people-title').textContent = data.headcount.title;
    let list = $('people-list');
    clear(list);
    data.headcount.rows.forEach(function (p) {
      let bad = p.state === 'help' || p.state === 'missing' || p.state === 'late';
      list.appendChild(
        row('s-' + p.state, p.isSelf ? p.name + ' (this hub)' : p.name, [
          { text: p.text, warn: bad },
        ])
      );
    });
  }

  function renderSite() {
    let box = $('site-info');
    clear(box);
    show('site-info-box', !!data.site);
    if (!data.site) return;
    data.site.lines.forEach(function (l) {
      let p = el('p');
      p.appendChild(el('strong', '', l.label + ': '));
      p.appendChild(document.createTextNode(l.text));
      box.appendChild(p);
    });
    box.appendChild(el('p', 'muted small', 'Written by ' + data.site.by));
  }

  function renderReport() {
    show('report-box', data.canLead);
    let box = $('report-hours');
    clear(box);
    data.reportHours.forEach(function (h) {
      let b = el('button', h === hours ? 'active' : '', 'Last ' + h + ' h');
      b.type = 'button';
      b.disabled = busy;
      b.addEventListener('click', function () {
        hours = h;
        render();
      });
      box.appendChild(b);
    });
  }

  // Every new message loads the board again. Only what changed is drawn again, so that a button
  // does not vanish under a finger or lose the keyboard focus.
  let drawn = {};
  function draw(name, value, fn) {
    let key = JSON.stringify([value, armed]);
    if (drawn[name] === key) return;
    drawn[name] = key;
    fn();
  }

  function render() {
    if (!data) return;
    draw('attention', data.attention, renderAttention);
    draw('dangers', [data.dangers.title, data.dangers.rows], renderDangers);
    draw('words', data.dangers.words, renderWords);
    draw('trips', data.trips, renderTrips);
    draw('people', data.headcount, renderPeople);
    draw('actions', [data.roll, data.canLead, data.canCheckIn], renderPeopleActions);
    draw('site', data.site, renderSite);
    draw('report', [data.canLead, data.reportHours, hours], renderReport);
  }

  function setLevel(next) {
    level = next;
    document.querySelectorAll('#danger-level button').forEach(function (b) {
      let on = b.dataset.level === level;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  document.querySelectorAll('#danger-level button').forEach(function (b) {
    b.addEventListener('click', function () {
      setLevel(b.dataset.level);
    });
  });

  $('danger-form').addEventListener('submit', function (e) {
    e.preventDefault();
    act({
      do: 'danger',
      what: $('danger-what').value,
      place: $('danger-place').value,
      level: level,
    }).then(function (r) {
      if (!r) return;
      $('danger-what').value = '';
      $('danger-place').value = '';
      setLevel('care');
    });
  });

  $('report-make').addEventListener('click', function () {
    show('report-out', false);
    act({ do: 'report', hours: hours, note: $('report-note').value }).then(function (r) {
      if (!r) return;
      $('report-text').textContent = r.report;
      $('report-copy').textContent = 'Copy';
      show('report-out', true);
    });
  });

  $('report-copy').addEventListener('click', function () {
    let text = $('report-text').textContent;
    let done = function () {
      $('report-copy').textContent = 'Copied';
    };
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(done, function () {
        setError('Could not copy. Select the text instead.');
      });
      return;
    }
    // Plain http page: only the old way is allowed.
    let range = document.createRange();
    range.selectNodeContents($('report-text'));
    let sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    if (document.execCommand('copy')) done();
  });

  $('report-save').addEventListener('click', function () {
    let url = URL.createObjectURL(
      new Blob([$('report-text').textContent], { type: 'text/plain;charset=utf-8' })
    );
    let a = document.createElement('a');
    a.href = url;
    a.download = 'shift-report.txt';
    a.click();
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 1000);
  });

  $('attention').addEventListener('click', function () {
    let tab = document.querySelector('.tabs button[data-tab="site"]');
    tab.click();
    $('tab-site').scrollIntoView({ block: 'start' });
  });

  function load() {
    return api('/api/field').then(
      function (r) {
        if (!r.ok) return;
        data = r.data;
        render();
      },
      function () {
        // logged out, or the hub is away: the event stream reconnects
      }
    );
  }

  /** After a logout: names and places must not stay on the screen. */
  function reset() {
    data = null;
    drawn = {};
    armed = null;
    clearTimeout(armedTimer);
    ['danger-list', 'trip-list', 'people-list', 'site-info', 'attention'].forEach(function (id) {
      clear($(id));
    });
    $('report-text').textContent = '';
    $('report-note').value = '';
    $('danger-what').value = '';
    $('danger-place').value = '';
    $('site-tab-count').textContent = '';
    setLevel('care');
    setError('');
    show('report-out', false);
    show('attention', false);
  }

  // "Late" comes with time, not with a message.
  setInterval(function () {
    if (data && !document.hidden) load();
  }, 30000);
  document.addEventListener('visibilitychange', function () {
    if (data && !document.hidden) load();
  });

  window.HubField = {
    init: function (apiFn) {
      api = apiFn;
    },
    load: load,
    reset: reset,
  };
})();
