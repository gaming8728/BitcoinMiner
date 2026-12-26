(() => {
  const endpoint = 'https://bitcoinminer-tau.vercel.app/api/cloud-save';
  const storageName = 'bitcoinminer.cloudKey';
  const revisionStorage = 'bitcoinminer.guestCloudRevisions';
  const accountSlotsStorage = 'bitcoinminer.accountCloudSlots';
  const keyPattern = /^[a-f0-9]{64}$/;
  const element = name => document.getElementById('cloud-' + name);
  const open = element('open');
  const panel = element('panel');
  const select = element('slots');
  const upload = element('upload');
  const restore = element('restore');
  const status = element('status');
  const googleButton = element('google');
  const logout = element('logout');
  let instance, target, pending, key = '', credential = '', slots = [];
  let busy = false, connected = false, backgroundTimer;
  const lastBackup = new Map();
  const accountRevisions = new Map();

  function loadLocal(name, fallback) {
    try { return JSON.parse(localStorage.getItem(name)) ?? fallback; } catch { return fallback; }
  }

  function persistLocal(name, value) {
    try { localStorage.setItem(name, JSON.stringify(value)); } catch {}
  }

  function guestKey() {
    function readOrCreate() {
      const saved = localStorage.getItem(storageName);
      if (keyPattern.test(saved || '')) return saved;
      const created = Array.from(crypto.getRandomValues(new Uint8Array(32)),
        byte => byte.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(storageName, created);
      localStorage.removeItem(revisionStorage);
      return created;
    }

    if (navigator.locks) return navigator.locks.request(storageName, readOrCreate);
    return Promise.resolve().then(readOrCreate);
  }

  function update() {
    open.hidden = !instance || !target;
    googleButton.hidden = Boolean(credential);
    googleButton.inert = logout.disabled = busy;
    element('account').hidden = !credential;
    upload.disabled = busy || !connected;
    select.disabled = restore.disabled = busy || !connected || !slots.length;
  }

  async function perform(action, background = false) {
    if (busy) return;
    busy = true;
    if (!background) status.textContent = '處理中…';
    update();
    try {
      await action();
    } catch (error) {
      if (!background) status.textContent = error.cloudMessage || '操作失敗，請稍後再試。';
    } finally {
      busy = false;
      update();
      if (background && panel.open) void perform(loadSaves);
    }
  }

  function fail(message) {
    throw Object.assign(new Error(message), { cloudMessage: message });
  }

  async function request(token, slot, body) {
    const url = new URL(endpoint);
    if (slot) url.searchParams.set('slot', slot);
    const headers = { Authorization: 'Bearer ' + token };
    if (body) headers['Content-Type'] = 'application/json';
    const response = await fetch(url, {
      method: body ? 'PUT' : 'GET',
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    if (response.status === 401 && token === credential) {
      resetAccount();
      fail('Google 登入已失效，請重新登入。');
    }
    if (response.status === 409) fail('雲端存檔已更新，請關閉並重開雲端面板。');
    if (response.status === 413) fail('存檔超過雲端備份的 1 MB 上限。');
    if (!response.ok) fail('雲端存檔目前無法讀寫，請稍後再試。');
    return response.json();
  }

  function showSlots() {
    const previous = select.value;
    select.replaceChildren(...slots.map(row => {
      const time = new Date(row.updated_at).toLocaleString();
      return new Option('存檔 ' + row.slot + ' · ' + time, row.slot);
    }));
    if (slots.some(row => String(row.slot) === previous)) select.value = previous;
  }

  function resetAccount() {
    credential = '';
    connected = false;
    accountRevisions.clear();
    lastBackup.clear();
    slots = [];
    showSlots();
    element('email').textContent = '';
    window.google?.accounts?.id?.disableAutoSelect();
  }

  async function loadSaves() {
    connected = false;
    if (!credential) {
      try { key = await guestKey(); } catch { fail('瀏覽器無法保存訪客身分，請開啟瀏覽器儲存或使用 Google 登入。'); }
    }
    const result = await request(credential || key);
    slots = result.slots;
    connected = true;
    showSlots();
    status.textContent = slots.length ? '已載入雲端存檔。' : '目前沒有雲端備份。';
  }

  async function loadGoogle(token) {
    const result = await request(token);
    if (!result.email) fail('無法確認 Google 帳號。');
    if (credential !== token) {
      accountRevisions.clear();
      lastBackup.clear();
    }
    credential = token;
    connected = true;
    slots = result.slots;
    showSlots();
    element('email').textContent = result.email;
    status.textContent = '已登入。首次備份後，系統會自動更新該存檔。';
  }

  function callGame(method, argument) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending = undefined;
        reject(new Error('Unity did not answer'));
      }, 8000);
      pending = value => {
        clearTimeout(timer);
        pending = undefined;
        resolve(value);
      };
      try {
        if (argument === undefined) instance.SendMessage(target, method);
        else instance.SendMessage(target, method, argument);
      } catch (error) {
        clearTimeout(timer);
        pending = undefined;
        reject(error);
      }
    });
  }

  function comparable(snapshot) {
    return snapshot.replace(/"savedUtc"\s*:\s*\d+/, '"savedUtc":0');
  }

  function recordBackup(saved, snapshot, signedIn) {
    lastBackup.set(saved.slot, comparable(snapshot));
    if (signedIn) {
      accountRevisions.set(saved.slot, saved.revision);
    } else {
      const revisions = loadLocal(revisionStorage, {});
      revisions[saved.slot] = saved.revision;
      persistLocal(revisionStorage, revisions);
    }
  }

  async function backgroundBackup() {
    if (document.hidden || panel.open || !instance || !target) return;
    await perform(async () => {
      const signedIn = Boolean(credential);
      if (signedIn && !accountRevisions.size) return;
      if (!signedIn) {
        const current = await guestKey();
        if (key && key !== current) lastBackup.clear();
        key = current;
      }
      const { slot, snapshot } = await callGame('CloudBackup');
      if (!slot || lastBackup.get(slot) === comparable(snapshot)) return;
      if (!signedIn && loadLocal(accountSlotsStorage, []).includes(slot)) return;
      const revision = signedIn ? accountRevisions.get(slot) : loadLocal(revisionStorage, {})[slot];
      if (signedIn && !revision) return;
      const token = credential || key;
      const { slots: remote } = await request(token);
      const existing = remote.find(row => row.slot === slot);
      if (existing && existing.revision !== revision) return;
      if (signedIn && !existing) return;
      const saved = await request(token, slot, { snapshot, revision: existing?.revision || 0 });
      recordBackup(saved, snapshot, signedIn);
    }, true);
  }

  function startBackground() {
    if (!instance || !target || backgroundTimer) return;
    if (!['https://bitcoinminer-tau.vercel.app', 'https://gaming8728.github.io'].includes(location.origin)) return;
    backgroundTimer = setInterval(backgroundBackup, 60000);
    setTimeout(backgroundBackup, 15000);
  }

  window.minerCloud = {
    bind(game) { instance = game; update(); startBackground(); },
    ready(gameObject) {
      if (target) {
        // Unity also reloads the scene after creating or replacing a numbered slot.
        persistLocal(revisionStorage, {});
        accountRevisions.clear();
        lastBackup.clear();
      }
      target = gameObject;
      if (panel.open && instance) instance.SendMessage(target, 'CloudCaptureInput', '0');
      update();
      startBackground();
    },
    snapshot(slot, snapshot) { pending?.({ slot, snapshot }); },
    restored(slot) { pending?.(slot); },
  };

  logout.addEventListener('click', () => perform(async () => {
    resetAccount();
    await loadSaves();
  }));

  open.addEventListener('click', () => {
    panel.showModal();
    instance.SendMessage(target, 'CloudCaptureInput', '0');
    if (!busy) perform(loadSaves);
  });
  open.addEventListener('click', () => {
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.onerror = () => { googleButton.textContent = '暫時無法載入 Google 登入。'; };
    script.onload = () => {
      const id = window.google.accounts.id;
      id.initialize({
        client_id: '558316321348-k5icb6gqa3b999v9n3gptko2dun0nhft.apps.googleusercontent.com',
        auto_select: false,
        callback: result => {
          if (panel.open && !credential && result.credential)
            perform(() => loadGoogle(result.credential));
        },
      });
      googleButton.replaceChildren();
      id.renderButton(googleButton, { theme: 'outline', size: 'large', shape: 'pill', locale: 'zh_TW' });
    };
    document.head.append(script);
  }, { once: true });

  panel.addEventListener('close', () => {
    instance.SendMessage(target, 'CloudCaptureInput', '1');
    document.getElementById('unity-canvas').focus();
  });

  upload.addEventListener('click', () => perform(async () => {
    const { slot, snapshot } = await callGame('CloudBackup');
    if (!slot) fail('目前的本機存檔無法讀取。');
    const existing = slots.find(row => row.slot === slot);
    if (existing && !window.confirm('要更新雲端存檔 ' + slot + ' 嗎？')) {
      status.textContent = '已取消備份。';
      return;
    }
    const saved = await request(credential || key, slot, { snapshot, revision: existing?.revision || 0 });
    recordBackup(saved, snapshot, Boolean(credential));
    slots = slots.filter(row => row.slot !== slot).concat(saved).sort((a, b) => a.slot - b.slot);
    showSlots();
    select.value = String(slot);
    status.textContent = '已備份存檔 ' + slot + '。';
  }));

  restore.addEventListener('click', () => perform(async () => {
    const saved = await request(credential || key, Number(select.value));
    const slot = await callGame('CloudRestore', saved.snapshot);
    if (!slot) fail('還原失敗，請確認目前存檔可正常儲存。');
    if (credential) {
      const accountSlots = new Set(loadLocal(accountSlotsStorage, []));
      accountSlots.add(slot);
      persistLocal(accountSlotsStorage, [...accountSlots]);
    }
    status.textContent = '已還原至本機存檔 ' + slot + '，並切換至該存檔。';
  }));
  update();
})();
