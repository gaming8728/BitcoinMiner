(() => {
  const endpoint = 'https://bitcoinminer-tau.vercel.app/api/cloud-save';
  const storageName = 'bitcoinminer.cloudKey';
  const keyPattern = /^[a-f0-9]{64}$/;
  const element = name => document.getElementById('cloud-' + name);
  const open = element('open');
  const panel = element('panel');
  const input = element('key');
  const generate = element('generate');
  const copy = element('copy');
  const connect = element('connect');
  const select = element('slots');
  const upload = element('upload');
  const restore = element('restore');
  const status = element('status');
  let instance, target, pending, key = '', slots = [], busy = false;

  try { input.value = localStorage.getItem(storageName) || ''; } catch {}

  function update() {
    open.hidden = !instance || !target;
    input.disabled = generate.disabled = connect.disabled = busy;
    const connected = Boolean(key && key === input.value.trim());
    copy.disabled = upload.disabled = busy || !connected;
    select.disabled = restore.disabled = busy || !connected || !slots.length;
  }

  async function perform(action) {
    if (busy) return;
    busy = true;
    status.textContent = '處理中…';
    update();
    try {
      await action();
    } catch (error) {
      status.textContent = error.cloudMessage || '操作失敗，請稍後再試。';
    } finally {
      busy = false;
      update();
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
    if (response.status === 409) fail('雲端存檔已被更新。請重新按「使用金鑰」讀取最新版本。');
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

  async function useKey() {
    const candidate = input.value.trim();
    if (!keyPattern.test(candidate)) fail('請輸入完整的 64 字元同步金鑰。');
    const result = await request(candidate);
    key = candidate;
    slots = result.slots;
    showSlots();
    try { localStorage.setItem(storageName, key); } catch {}
    status.textContent = slots.length ? '已載入雲端存檔。' : '目前沒有雲端備份。';
  }

  function callGame(method, argument) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending = undefined;
        reject(new Error('Unity did not answer'));
      }, 8000);
      pending = (value) => {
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

  window.minerCloud = {
    bind(game) { instance = game; update(); },
    ready(gameObject) {
      target = gameObject;
      if (panel.open && instance) instance.SendMessage(target, 'CloudCaptureInput', '0');
      update();
    },
    snapshot(slot, snapshot) { pending?.({ slot, snapshot }); },
    restored(slot) { pending?.(slot); },
  };

  open.addEventListener('click', () => {
    panel.showModal();
    instance.SendMessage(target, 'CloudCaptureInput', '0');
    if (input.value && !busy) perform(useKey);
    else if (!busy) status.textContent = '建立金鑰，或輸入你已有的金鑰。';
  });
  panel.addEventListener('close', () => {
    input.type = 'password';
    instance.SendMessage(target, 'CloudCaptureInput', '1');
    document.getElementById('unity-canvas').focus();
  });
  input.addEventListener('input', update);
  connect.addEventListener('click', () => perform(useKey));
  generate.addEventListener('click', () => perform(async () => {
    if (input.value && !window.confirm('要產生新金鑰嗎？請先保留舊金鑰，以便讀取先前的備份。')) {
      status.textContent = '已取消。';
      return;
    }
    input.value = Array.from(crypto.getRandomValues(new Uint8Array(32)),
      byte => byte.toString(16).padStart(2, '0')).join('');
    await useKey();
    status.textContent = '金鑰已建立。請複製保存，再備份目前存檔。';
  }));
  copy.addEventListener('click', () => perform(async () => {
    try {
      await navigator.clipboard.writeText(key);
      status.textContent = '已複製金鑰。請妥善保存，持有金鑰即可讀寫備份。';
    } catch {
      input.disabled = false;
      input.type = 'text';
      input.select();
      status.textContent = '請手動複製金鑰。持有金鑰即可讀寫備份。';
    }
  }));
  upload.addEventListener('click', () => perform(async () => {
    const { slot, snapshot } = await callGame('CloudBackup');
    if (!slot) fail('目前的本機存檔無法讀取。');
    const existing = slots.find(row => row.slot === slot);
    if (existing && !window.confirm('要更新雲端存檔 ' + slot + ' 嗎？')) {
      status.textContent = '已取消備份。';
      return;
    }
    const saved = await request(key, slot, { snapshot, revision: existing?.revision || 0 });
    slots = slots.filter(row => row.slot !== slot).concat(saved).sort((a, b) => a.slot - b.slot);
    showSlots();
    select.value = String(slot);
    status.textContent = '已備份存檔 ' + slot + '。';
  }));
  restore.addEventListener('click', () => perform(async () => {
    const saved = await request(key, Number(select.value));
    const slot = await callGame('CloudRestore', saved.snapshot);
    if (!slot) fail('還原失敗，請確認目前存檔可正常儲存。');
    status.textContent = '已還原至本機存檔 ' + slot + '，並切換至該存檔。';
  }));
  update();
})();
