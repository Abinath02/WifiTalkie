// Photos and files in the chat of the web console (ADR-069).
(function () {
  'use strict';

  const MAX_BYTES = 10 * 1024 * 1024;
  // As on the phones: longest side in pixels, and JPEG quality.
  const PHOTO_EDGE = 1600;
  const PHOTO_QUALITY = 0.8;

  /** A photo in the chat, in CSS pixels. */
  const SHOW_WIDTH = 340;
  const SHOW_HEIGHT = 260;

  let api = null;
  let checkLogin = null;
  /** The file to send: { kind, name, mime, width, height, blob }. */
  let picked = null;
  let pickNo = 0;
  /** Photo elements by hash, so that a new message does not load every photo again. */
  let photos = new Map();

  let $ = function (id) {
    return document.getElementById(id);
  };

  function el(tag, cls, text) {
    let e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  }

  function sizeText(n) {
    if (n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function address(file) {
    return '/api/file?hash=' + file.hash;
  }

  // ---------- showing ----------

  function openPhoto(file) {
    $('photo-img').src = address(file);
    $('photo-img').alt = file.caption || 'Photo';
    $('photo-save').href = address(file);
    $('photo-save').download = file.name;
    $('photo').showModal();
  }

  function photo(file) {
    let known = photos.get(file.hash);
    if (known) return known;
    let b = el('button', 'photo');
    b.type = 'button';
    let img = new Image();
    img.alt = file.caption || 'Photo';
    // Known before it is loaded, so that the list does not jump.
    if (file.width && file.height) {
      let scale = Math.min(1, SHOW_WIDTH / file.width, SHOW_HEIGHT / file.height);
      img.width = Math.max(1, Math.round(file.width * scale));
      img.height = Math.max(1, Math.round(file.height * scale));
    }
    img.src = address(file);
    img.addEventListener('error', function () {
      photos.delete(file.hash);
    });
    b.appendChild(img);
    b.addEventListener('click', function () {
      openPhoto(file);
    });
    photos.set(file.hash, b);
    return b;
  }

  function getButton(file, room) {
    let b = el('button', 'ghost', file.action === 'retry' ? 'Try again' : 'Get it');
    b.type = 'button';
    b.addEventListener('click', function () {
      b.disabled = true;
      api('/api/file/get', { roomId: room, hash: file.hash }).then(function (r) {
        b.disabled = false;
        if (!r.ok) $('send-error').textContent = r.data.error || 'Could not get that file';
      });
    });
    return b;
  }

  /** Fills a chat row with a photo or file. */
  function render(li, file, room) {
    let here = file.action === 'open';
    if (file.kind === 'photo' && here) {
      // The same photo twice in a channel: an element can only be in one row.
      let p = photo(file);
      if (p.isConnected) {
        photos.delete(file.hash);
        p = photo(file);
      }
      li.appendChild(p);
    } else {
      let title = (file.kind === 'photo' ? '📷 ' : '📎 ') + file.name;
      let head = el(here ? 'a' : 'div', '', title);
      if (here) {
        head.href = address(file);
        head.download = file.name;
      }
      li.appendChild(head);
      li.appendChild(el('div', 'meta', file.status));
      if (file.action === 'download' || file.action === 'retry')
        li.appendChild(getButton(file, room));
    }
    if (file.caption) li.appendChild(el('div', '', file.caption));
  }

  // ---------- sending ----------

  function setPicked(next) {
    picked = next;
    $('send-file').classList.toggle('hidden', !next);
    if (!next) return;
    let what = next.kind === 'photo' ? '📷 Photo' : '📎 ' + next.name + ', sent unchanged';
    $('send-file-name').textContent = what + ' (' + sizeText(next.blob.size) + ')';
    $('send-text').focus();
  }

  /** Smaller and as a new JPEG, which leaves out the place and camera stored in the photo. */
  async function shrink(blob) {
    let src = await createImageBitmap(blob);
    let scale = Math.min(1, PHOTO_EDGE / Math.max(src.width, src.height));
    let canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(src.width * scale));
    canvas.height = Math.max(1, Math.round(src.height * scale));
    let g = canvas.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(src, 0, 0, canvas.width, canvas.height);
    src.close();
    let jpeg = await new Promise(function (done) {
      canvas.toBlob(done, 'image/jpeg', PHOTO_QUALITY);
    });
    if (!jpeg) throw new Error('no image');
    return { kind: 'photo', width: canvas.width, height: canvas.height, blob: jpeg };
  }

  async function pick(file) {
    if (!file) return;
    pickNo += 1;
    let mine = pickNo;
    $('send-error').textContent = '';
    let next = null;
    if (file.type.startsWith('image/')) {
      try {
        next = await shrink(file);
        next.name = (file.name || 'photo').replace(/\.[^.]*$/, '') + '.jpg';
      } catch {
        // Not an image this browser can read: it goes as a file.
      }
    }
    if (mine !== pickNo) return;
    next ??= { kind: 'file', name: file.name || 'file', mime: file.type, blob: file };
    if (next.blob.size === 0 || next.blob.size > MAX_BYTES) {
      setPicked(null);
      $('send-error').textContent = 'File is empty or larger than 10 MB.';
      return;
    }
    setPicked(next);
  }

  function drop() {
    pickNo += 1;
    setPicked(null);
  }

  function metaHeader(room, caption) {
    let meta = {
      roomId: room,
      kind: picked.kind,
      name: picked.name.slice(0, 200),
      mime: picked.mime || '',
      width: picked.width || 0,
      height: picked.height || 0,
      caption: caption,
    };
    let bytes = new TextEncoder().encode(JSON.stringify(meta));
    let text = '';
    bytes.forEach(function (b) {
      text += String.fromCharCode(b);
    });
    return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  /** Sends the picked file with `caption`. Resolves like `api`. */
  async function send(room, caption) {
    let failed = { ok: false, data: { error: 'Could not send that file. Try again.' } };
    try {
      let res = await fetch('/api/file', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-File-Meta': metaHeader(room, caption),
        },
        body: picked.blob,
      });
      if (res.status === 401) checkLogin();
      let data = await res.json();
      if (res.ok) drop();
      return res.ok || data.error ? { ok: res.ok, data: data } : failed;
    } catch {
      // The server may hang up on a login that has ended.
      checkLogin();
      return failed;
    }
  }

  function init(apiFn, checkLoginFn) {
    api = apiFn;
    checkLogin = function () {
      checkLoginFn().catch(function () {});
    };
    $('send-attach').addEventListener('click', function () {
      $('send-pick').click();
    });
    $('send-pick').addEventListener('change', function () {
      pick($('send-pick').files[0]);
      // Choosing the same file again has to count as a change.
      $('send-pick').value = '';
    });
    $('send-file-drop').addEventListener('click', drop);
    $('send-text').addEventListener('paste', function (e) {
      let file = e.clipboardData && e.clipboardData.files[0];
      if (!file) return;
      e.preventDefault();
      pick(file);
    });
    let chat = $('tab-chat');
    chat.addEventListener('dragover', function (e) {
      e.preventDefault();
    });
    chat.addEventListener('drop', function (e) {
      e.preventDefault();
      pick(e.dataTransfer.files[0]);
    });
    $('photo-close').addEventListener('click', function () {
      $('photo').close();
    });
  }

  /** Logged out. */
  function reset() {
    photos = new Map();
    drop();
    $('photo').close();
    $('photo-img').removeAttribute('src');
  }

  window.HubFiles = {
    init: init,
    render: render,
    picked: function () {
      return picked !== null;
    },
    send: send,
    reset: reset,
  };
})();
