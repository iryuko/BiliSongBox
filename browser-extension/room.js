(() => {
  if (window !== window.top) return;
  const panelSelector = '#chat-items, #chat-history-list .chat-items';
  const rowSelector = '.danmaku-item, .chat-item[data-danmaku]';
  const ignored = '.system-msg, .welcome-msg, .gift-item, .super-chat-item, .superchat-item, .guard-buy';
  const currentRoom = () => /^\/(?:blanc\/)?([1-9]\d{0,18})\/?$/.exec(location.pathname)?.[1];
  chrome.runtime.onMessage.addListener((message,sender,reply)=>{
    if (sender.id===chrome.runtime.id && message?.type==='songbox:current-room') reply(currentRoom() || null);
  });
  let current;

  function dropBatch(page) {
    page.pending = [];
    page.batch = null;
  }
  function message(page, fields) {
    return chrome.runtime.sendMessage({ type: 'room', loading: document.readyState === 'loading', canonicalRoomId: page.canonicalRoomId, body: {
      roomId: page.roomId, sessionId: page.sessionId, panelReady: page.panelReady, lease: page.lease, ...fields,
    } });
  }
  async function send(page) {
    if (current !== page) return;
    if (page.sending) { page.changed = true; return; }
    page.sending = true;
    page.changed = false;
    if (!page.batch && page.lease && page.pending.length) {
      page.batch = { batchNo: page.ack + 1, events: page.pending.splice(0, 16) };
    }
    const batch = page.batch;
    let again = false;
    try {
      const result = await message(page, batch ? { ...batch, panelReady: true } : {});
      if (current !== page) return;
      if (result.ok) {
        if (!result.active || page.lease !== result.lease) dropBatch(page);
        else if (batch && result.ack === batch.batchNo) page.batch = null;
        page.lease = result.lease;
        page.ack = result.ack;
        page.lastContact = Date.now();
        again = page.changed || page.pending.length > 0 || (batch && !page.panelReady);
      } else if ([400, 403, 409].includes(result.status)) {
        // An old lease never carries its accumulated DOM events into a successor's session.
        dropBatch(page);
        page.lease = null;
        page.ack = 0;
        again = result.status === 409;
      }
    } catch { /* The next heartbeat retries the exact unacknowledged batch. */ }
    finally { page.sending = false; }
    if (again) void send(page);
  }
  function read(page, row, emit) {
    if (row.closest(ignored)) return;
    const content = row.querySelector('.danmaku-content, .danmaku-item-content');
    const text = row.dataset.danmaku?.trim() ||
      (content && !content.querySelector('img, svg, canvas') ? content.textContent.trim() : '');
    if (!text) { if (!emit) page.nodes.set(row, 'initial'); return; }
    const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9][\w.:-]{0,127}$/.test(id) &&
      !/^(?:[0-]+|undefined|null|none|nan|false)$/i.test(id);
    const platformMessageId = validId(row.dataset.msgId) ? row.dataset.msgId : undefined;
    // Only data-msg-id denotes a cross-source message ID. Other renderer keys stay browser-scoped.
    const localId = [row.dataset.dmId, row.dataset.dmid, row.dataset.danmakuId].find(validId);
    const id = platformMessageId ? 'msg:' + platformMessageId : localId ? 'dom:' + localId : null;
    const previous = page.nodes.get(row);
    // A renderer can attach IDs after showing the text, or temporarily remove
    // them on redraw. Compare IDs in the same namespace to detect recycled rows.
    const changedId = platformMessageId && previous?.platformMessageId
      ? platformMessageId !== previous.platformMessageId
      : localId && previous?.localId && localId !== previous.localId;
    const uid = validId(row.dataset.uid) ? row.dataset.uid : undefined;
    const changedSender = uid && previous?.uid && uid !== previous.uid;
    const sameRow = previous?.text === text && !changedId && !changedSender;
    page.nodes.set(row, {
      text,
      uid: uid ?? (sameRow ? previous.uid : undefined),
      platformMessageId: platformMessageId ?? (sameRow ? previous.platformMessageId : undefined),
      localId: localId ?? (sameRow ? previous.localId : undefined),
    });
    if (id) {
      if (page.ids.has(id)) return;
      page.ids.add(id);
      if (page.ids.size > 4096) page.ids.delete(page.ids.values().next().value);
    }
    if (!emit || sameRow || previous === 'initial' || !page.lease || Date.now() - page.lastContact > 75000) return;
    const order = /^点歌\s*(.+)$/u.exec(text);
    if (!order || text.length > 512 || order[1].trim().replace(/^(?:qq|wy|网易云|qq音乐|本地)\s+/iu, '').length > 180) return;
    const username = row.dataset.uname || row.querySelector('.user-name')?.textContent || '';
    if (page.pending.length < 200) page.pending.push({
      id: id || page.sessionId + ':' + ++page.sequence, platformMessageId, text, username: username.trim().slice(0, 60),
      userId: (row.dataset.uid || '').slice(0, 128),
    });
  }
  function collect(root, set) {
    if (root.nodeType !== Node.ELEMENT_NODE) return;
    if (root.matches(rowSelector)) set.add(root);
    for (const row of root.querySelectorAll(rowSelector)) set.add(row);
  }
  function preserveRedrawnRows(page, record) {
    // A framework can replace a row in place with an exact DOM clone, including whole list wrappers.
    // Only the same position in one replacement inherits its marker. Two separate appends remain two orders.
    const pairs = Math.min(record.removedNodes.length, record.addedNodes.length);
    for (let i = 0; i < pairs; i++) {
      const before = record.removedNodes[i], after = record.addedNodes[i];
      if (before.nodeType !== Node.ELEMENT_NODE || !before.isEqualNode(after)) continue;
      if (page.nodes.has(before)) page.nodes.set(after, page.nodes.get(before));
      const previous = before.querySelectorAll(rowSelector), replacements = after.querySelectorAll(rowSelector);
      previous.forEach((row, index) => {
        if (page.nodes.has(row)) page.nodes.set(replacements[index], page.nodes.get(row));
      });
    }
  }
  function bind(page, panel) {
    page.observer?.disconnect();
    clearTimeout(page.warmup);
    page.panel = panel;
    page.panelReady = false;
    if (!panel) { void send(page); return; }
    for (const row of panel.querySelectorAll(rowSelector)) read(page, row, false);
    page.observer = new MutationObserver((records) => {
      if (page !== current || page.panel !== panel) return;
      if (page.roomId !== currentRoom() || !panel.isConnected || !panel.matches(panelSelector) ||
          (panel.ownerDocument !== document && playerFrame()?.doc !== panel.ownerDocument)) {
        inspect();
        return;
      }
      const touched = new Set();
      for (const record of records) {
        preserveRedrawnRows(page, record);
        const target = record.target.nodeType === Node.ELEMENT_NODE ? record.target : record.target.parentElement;
        const row = target?.closest(rowSelector);
        if (row) touched.add(row);
        for (const added of record.addedNodes) collect(added, touched);
      }
      const visible = [...touched].filter((row) => panel.contains(row));
      if (!visible.length) return;
      visible.sort((a, b) => a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
      for (const row of visible) read(page, row, page.panelReady);
      if (page.pending.length) void send(page);
    });
    page.observer.observe(panel, { childList: true, subtree: true, characterData: true, attributes: true,
      attributeFilter: ['data-danmaku', 'data-uid', 'data-msg-id', 'data-dm-id', 'data-dmid', 'data-danmaku-id'] });
    // Establish a baseline after the room's initial mount; asynchronous history is never walked as live input.
    page.warmup = setTimeout(() => {
      if (current !== page || page.panel !== panel || !panel.isConnected) return;
      for (const row of panel.querySelectorAll(rowSelector)) read(page, row, false);
      page.panelReady = true;
      void send(page);
    }, 650);
    void send(page);
  }
  function leave(page) {
    page.observer?.disconnect();
    page.frameObserver?.disconnect();
    clearTimeout(page.warmup);
    if (page.lease) message(page, { release: true }).catch(() => {});
  }
  function playerFrame() {
    if (location.pathname.startsWith('/blanc/')) return null;
    // Activity rooms embed their canonical chat inside the main player. Sidebar and statistics frames are unrelated.
    const matches = [];
    for (const frame of document.querySelectorAll('#player-ctnr iframe[allowfullscreen][src]')) {
      const url = new URL(frame.src, location.href);
      const room = /^\/blanc\/([1-9]\d{0,18})\/?$/.exec(url.pathname);
      if (url.origin === location.origin && room) matches.push({ frame, url, roomId: room[1] });
    }
    if (matches.length !== 1) return null;
    const { frame, url, roomId } = matches[0];
    const doc = frame.contentDocument;
    if (!doc?.documentElement) return null;
    const actual = new URL(doc.URL);
    return actual.origin === url.origin && actual.pathname === url.pathname ? { frame, doc, roomId } : null;
  }
  function inspect() {
    const roomId = currentRoom();
    if (current && current.roomId === roomId && current.panel?.ownerDocument === document &&
        current.panel.isConnected && current.panel.matches(panelSelector)) return;
    // Report the room at document_start, even if a parser-blocking script
    // stalls. Never treat messages in the initial HTML as new orders.
    const parsed = document.readyState !== 'loading';
    const directPanel = parsed && roomId && document.querySelector(panelSelector);
    const embedded = parsed && roomId && !directPanel ? playerFrame() : null;
    const canonicalRoomId = embedded?.roomId || null;
    if (current?.roomId !== roomId || (current && current.canonicalRoomId !== canonicalRoomId)) {
      if (current) leave(current);
      current = roomId ? { roomId, canonicalRoomId, sessionId: crypto.randomUUID(), sequence: 0, lease: null, ack: 0,
        panel: null, panelReady: false, nodes: new WeakMap(), ids: new Set(), pending: [], batch: null } : null;
      if (current) void send(current);
    }
    if (!current) return;
    if (current.frameDocument !== embedded?.doc) {
      current.frameObserver?.disconnect();
      current.frameDocument = embedded?.doc;
      if (embedded) {
        current.frameObserver = new MutationObserver(() => {
          if (!current?.panel?.isConnected) inspect();
        });
        current.frameObserver.observe(embedded.doc.documentElement, { childList: true, subtree: true });
      }
    }
    const panel = directPanel || embedded?.doc.querySelector(panelSelector) || null;
    if (panel !== current.panel) bind(current, panel);
  }
  function watchRoom() {
    new MutationObserver(inspect).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
    inspect();
  }
  if (document.readyState === 'loading') {
    inspect();
    document.addEventListener('DOMContentLoaded', watchRoom, {once:true});
  } else watchRoom();
  document.addEventListener('load', (event) => { if (event.target instanceof HTMLIFrameElement) inspect(); }, true);
  window.addEventListener('pagehide', () => { if (current) leave(current); current = null; });
  window.addEventListener('pageshow', inspect);
  setInterval(() => { inspect(); if (current) void send(current); }, 3000);
})();
