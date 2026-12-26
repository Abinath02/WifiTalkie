// Site board of the web console (ADR-066): people, trips, dangers, jobs (ADR-067),
// hurt people (ADR-070), everybody out (ADR-071), supplies (ADR-074), shift report. All text is set with textContent
// (never innerHTML) because names and places come from teammates.
(function () {
  'use strict';

  let $ = function (id) {
    return document.getElementById(id);
  };
  let api = null;
  let data = null;
  let level = 'care';
  let when = 'later';
  let left = 'ok';
  // The supply that the form changes, '' for a new one.
  let supplyId = '';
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

  function row(cls, title, lines, buttons) {
    let li = el('li', cls);
    let who = el('div', 'who');
    who.appendChild(el('div', 'name', title));
    lines.forEach(function (l) {
      if (l.text) who.appendChild(el('div', l.warn ? 'status warn' : 'status', l.text));
    });
    li.appendChild(who);
    if (buttons && buttons.length) {
      let box = el('div', 'row-actions');
      buttons.forEach(function (b) {
        box.appendChild(b);
      });
      li.appendChild(box);
    }
    return li;
  }

  function renderAttention() {
    let box = $('attention');
    clear(box);
    data.attention.forEach(function (t) {
      box.appendChild(el('div', '', t));
    });
    show('attention', data.attention.length > 0);
    $('attention').classList.toggle('alarm', !!(data.roll && data.roll.out));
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
          d.canClose ? [confirmButton('safe' + d.id, 'It is over', { do: 'safe', id: d.id })] : []
        )
      );
    });
  }

  // Which handover texts are open. Kept here because the list is drawn again.
  let openCards = {};

  function renderHurt() {
    show('hurt-box', data.hurt.rows.length > 0);
    $('hurt-title').textContent = data.hurt.title;
    let list = $('hurt-list');
    clear(list);
    data.hurt.rows.forEach(function (c) {
      let li = row(
        c.warn ? 'd-stop' : 'd-care',
        c.title,
        [{ text: c.text }, { text: c.state, warn: c.warn }],
        c.canClose
          ? [
              confirmButton('handed' + c.id, 'Ambulance has them', { do: 'handed', id: c.id }),
              confirmButton('well' + c.id, 'No more help needed', { do: 'well', id: c.id }),
            ]
          : []
      );
      let more = el('details');
      more.open = !!openCards[c.id];
      more.addEventListener('toggle', function () {
        openCards[c.id] = more.open;
      });
      more.appendChild(el('summary', '', 'Handover'));
      more.appendChild(el('pre', 'report-text', c.handover));
      li.querySelector('.who').appendChild(more);
      list.appendChild(li);
    });
  }

  function renderJobs() {
    $('job-title').textContent = data.jobs.title;
    let list = $('job-list');
    clear(list);
    data.jobs.rows.forEach(function (j) {
      list.appendChild(
        row(
          j.urgent ? 'd-care' : '',
          (j.urgent ? 'Now: ' : '') + j.what + (j.place ? ' · ' + j.place : ''),
          [
            { text: 'asked by ' + j.text },
            { text: j.state, warn: j.urgent && j.free },
            { text: j.dangers.length ? 'Keep out there: ' + j.dangers.join('; ') : '', warn: true },
          ],
          j.canClose
            ? [
                confirmButton('jobDone' + j.id, 'Done', { do: 'jobDone', id: j.id }),
                confirmButton('jobCancel' + j.id, 'Not needed', { do: 'jobCancel', id: j.id }),
              ]
            : []
        )
      );
    });
  }

  function renderJobPeople() {
    let box = $('job-for');
    let chosen = box.value;
    clear(box);
    [{ id: '', name: 'Anyone' }].concat(data.jobs.people).forEach(function (p) {
      let o = el('option', '', p.name);
      o.value = p.id;
      box.appendChild(o);
    });
    // Someone who left the team is no choice any more.
    box.value = chosen;
    if (box.selectedIndex < 0) box.value = '';
    show('job-for', data.jobs.people.length > 0);
  }

  let LEFT = { ok: 'Enough', low: 'Low', out: 'Nothing left' };

  function renderSupplies() {
    $('supply-title').textContent = data.supplies.title;
    let list = $('supply-list');
    clear(list);
    data.supplies.rows.forEach(function (s) {
      let edit = el('button', 'ghost small-btn', 'Update');
      edit.type = 'button';
      edit.disabled = busy;
      edit.addEventListener('click', function () {
        fillSupplyForm(s);
        $('supply-amount').focus();
      });
      let buttons = [edit];
      if (s.level !== 'ok' && !s.asked) {
        let ask = el('button', 'ghost small-btn', 'Ask for more');
        ask.type = 'button';
        ask.disabled = busy;
        ask.addEventListener('click', function () {
          act({ do: 'supplyAsk', id: s.id });
        });
        buttons.push(ask);
      }
      buttons.push(confirmButton('gone' + s.id, 'Take off', { do: 'supplyGone', id: s.id }));
      list.appendChild(
        row(
          s.level === 'out' ? 'd-stop' : s.level === 'low' ? 'd-care' : '',
          LEFT[s.level] + ': ' + s.what + (s.amount ? ', ' + s.amount : ''),
          [{ text: s.text }, { text: s.asked ? 'Asked for more. ' + s.asked : '' }],
          buttons
        )
      );
    });
  }

  /** Usual words to tap; then the place comes next. */
  function renderWords(name, list) {
    let words = $(name + '-words');
    clear(words);
    list.forEach(function (w) {
      let b = el('button', '', w);
      b.type = 'button';
      b.disabled = busy;
      b.addEventListener('click', function () {
        $(name + '-what').value = w;
        $(name + '-place').focus();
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
          t.canClose ? [confirmButton('back' + t.id, 'Is back', { do: 'back', id: t.id })] : []
        )
      );
    });
  }

  function renderPeopleActions() {
    let out = data.roll && data.roll.out;
    $('roll-status').textContent = !data.roll
      ? ''
      : out
        ? 'EVERYBODY OUT' + (out.text ? ': ' + out.text : '') + '. Called by ' + data.roll.by + '.'
        : 'Roll call by ' + data.roll.by + ' is running.';
    show('roll-status', !!data.roll);
    let box = $('people-actions');
    clear(box);
    if (out && out.canEnd) {
      box.appendChild(confirmButton('outEnd', 'End the evacuation', { do: 'outEnd' }));
    }
    if (data.canLead && !out) {
      box.appendChild(
        data.roll
          ? confirmButton('rollEnd', 'End roll call', { do: 'rollEnd' })
          : confirmButton('roll', 'Start roll call', { do: 'roll' })
      );
    }
    if (data.canCheckIn) {
      [
        ['ok', out ? 'I am out' : 'I am at the hub, OK'],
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

  function renderOut() {
    show('out-form', !(data.roll && data.roll.out));
    if (!$('out-meet').value) $('out-meet').value = data.meet;
    let armedNow = armed === 'out';
    $('out-send').textContent = armedNow ? 'Sure? Press again' : 'Everybody out';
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
    draw('words', data.dangers.words, function () {
      renderWords('danger', data.dangers.words);
    });
    draw('hurt', data.hurt, renderHurt);
    draw('jobs', [data.jobs.title, data.jobs.rows], renderJobs);
    draw('jobWords', data.jobs.words, function () {
      renderWords('job', data.jobs.words);
    });
    draw('supplies', [data.supplies.title, data.supplies.rows], renderSupplies);
    draw('supplyWords', data.supplies.words, function () {
      renderWords('supply', data.supplies.words);
    });
    draw('jobPeople', data.jobs.people, renderJobPeople);
    draw('trips', data.trips, renderTrips);
    draw('people', data.headcount, renderPeople);
    draw('actions', [data.roll, data.canLead, data.canCheckIn], renderPeopleActions);
    draw('out', [data.roll, data.meet], renderOut);
    draw('site', data.site, renderSite);
    draw('report', [data.canLead, data.reportHours, hours], renderReport);
  }

  function press(selector, on) {
    document.querySelectorAll(selector).forEach(function (b) {
      b.classList.toggle('active', on(b));
      b.setAttribute('aria-pressed', on(b) ? 'true' : 'false');
    });
  }

  function setLevel(next) {
    level = next;
    press('#danger-level button', function (b) {
      return b.dataset.level === level;
    });
  }

  function setWhen(next) {
    when = next;
    press('#job-when button', function (b) {
      return b.dataset.when === when;
    });
  }

  function setLeft(next) {
    left = next;
    press('#supply-level button', function (b) {
      return b.dataset.level === left;
    });
    show('supply-amount', left !== 'out');
  }

  /** Null: an empty form for a new item. */
  function fillSupplyForm(s) {
    supplyId = s ? s.id : '';
    $('supply-form-title').textContent = s ? 'Update ' + s.what : 'Add something';
    $('supply-what').value = s ? s.what : '';
    $('supply-place').value = s ? s.place : '';
    $('supply-amount').value = s ? s.amount : '';
    setLeft(s ? s.level : 'ok');
    show('supply-words', !s);
    show('supply-cancel', !!s);
  }

  document.querySelectorAll('#supply-level button').forEach(function (b) {
    b.addEventListener('click', function () {
      setLeft(b.dataset.level);
    });
  });

  $('supply-cancel').addEventListener('click', function () {
    fillSupplyForm(null);
  });

  $('supply-form').addEventListener('submit', function (e) {
    e.preventDefault();
    act({
      do: 'supply',
      id: supplyId,
      what: $('supply-what').value,
      place: $('supply-place').value,
      amount: $('supply-amount').value,
      level: left,
    }).then(function (r) {
      if (r) fillSupplyForm(null);
    });
  });

  function clearJobForm() {
    $('job-what').value = '';
    $('job-place').value = '';
    $('job-for').value = '';
    setWhen('later');
  }

  document.querySelectorAll('#job-when button').forEach(function (b) {
    b.addEventListener('click', function () {
      setWhen(b.dataset.when);
    });
  });

  $('job-form').addEventListener('submit', function (e) {
    e.preventDefault();
    act({
      do: 'job',
      what: $('job-what').value,
      place: $('job-place').value,
      urgent: when === 'now',
      for: $('job-for').value,
    }).then(function (r) {
      if (r) clearJobForm();
    });
  });

  document.querySelectorAll('#danger-level button').forEach(function (b) {
    b.addEventListener('click', function () {
      setLevel(b.dataset.level);
    });
  });

  $('out-form').addEventListener('submit', function (e) {
    e.preventDefault();
    clearTimeout(armedTimer);
    if (armed !== 'out') {
      armed = 'out';
      armedTimer = setTimeout(function () {
        armed = null;
        render();
      }, 4000);
      render();
      return;
    }
    armed = null;
    act({ do: 'out', why: $('out-why').value, meet: $('out-meet').value }).then(function (r) {
      if (r) $('out-why').value = '';
      render();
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
    openCards = {};
    clearTimeout(armedTimer);
    [
      'hurt-list',
      'danger-list',
      'job-list',
      'job-for',
      'supply-list',
      'trip-list',
      'people-list',
      'site-info',
      'attention',
    ].forEach(function (id) {
      clear($(id));
    });
    clearJobForm();
    fillSupplyForm(null);
    $('report-text').textContent = '';
    $('report-note').value = '';
    $('danger-what').value = '';
    $('danger-place').value = '';
    $('out-why').value = '';
    $('out-meet').value = '';
    $('roll-status').textContent = '';
    $('attention').classList.remove('alarm');
    $('site-tab-count').textContent = '';
    setLevel('care');
    setError('');
    show('report-out', false);
    show('hurt-box', false);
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
