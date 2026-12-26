(() => {
  const endpoint = 'https://bitcoinminer-tau.vercel.app/api/cloud-save?bundle=1';
  const supportedOrigins = ['https://bitcoinminer-tau.vercel.app', 'https://gaming8728.github.io'];
  const keyName = 'bitcoinminer.cloudKey';
  const ownerName = 'bitcoinminer.bundleOwner';
  const legacyAccountSlots = 'bitcoinminer.accountCloudSlots';
  const element = name => document.getElementById('cloud-' + name);
  const panel = element('panel');
  const status = element('status');
  const google = element('google');
  const googleStatus = element('google-status');
  const external = element('external');
  let candidate, loginResult = '', attempt = 0;
  const guest = { id: '', token: '', loaded: false, backup: null };
  let account, game, target, pending, job, queuedLogin, exitUpload, googleTimer;
  let started = false, capturingExit = false, googleLoaded = false;

  function load(name) {
    try { return JSON.parse(localStorage.getItem(name)); } catch { return null; }
  }

  function store(name, value) {
    try { localStorage.setItem(name, JSON.stringify(value)); } catch {}
  }

  async function guestIdentity() {
    if (guest.token) return guest;
    function readOrCreate() {
      let token = localStorage.getItem(keyName);
      if (!/^[a-f0-9]{64}$/.test(token || '')) {
        token = Array.from(crypto.getRandomValues(new Uint8Array(32)),
          byte => byte.toString(16).padStart(2, '0')).join('');
        localStorage.setItem(keyName, token);
      }
      return token;
    }
    guest.token = navigator.locks
      ? await navigator.locks.request(keyName, readOrCreate) : readOrCreate();
    guest.id = 'guest:' + guest.token;
    return guest;
  }

  function namespace(identity) {
    // A guest key can change if the player clears site storage. Its previous receipts clear with it.
    return 'bitcoinminer.bundle.' + (identity === guest ? 'guest' : identity.id);
  }

  function mayUpload(identity) {
    const owner = load(ownerName);
    return owner ? owner === identity.id : identity !== guest || !load(legacyAccountSlots)?.length;
  }

  function syncBackupTime() {
    const identity = account || guest;
    const time = identity.backup
      ? new Intl.DateTimeFormat('zh-TW', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
        .format(new Date(identity.backup.updated_at))
      : '';
    if (game && target) game.SendMessage(target, 'CloudSetBackupTime', time);
  }

  function update() {
    queueMicrotask(syncBackupTime);
  }

  function perform(action, background = false) {
    if (job) return job;
    job = Promise.resolve().then(async () => {
      if (!background) status.textContent = '處理中…';
      try { await action(); }
      catch (error) {
        if (!background) status.textContent = error.message || '操作失敗，請稍後再試。';
      }
    }).finally(() => {
      job = undefined;
      update();
      if (queuedLogin) {
        const token = queuedLogin;
        queuedLogin = undefined;
        void perform(() => signIn(token));
      }
    });
    update();
    return job;
  }

  async function request(token, { snapshot, revision, download = false, closing = false } = {}) {
    const url = new URL(endpoint);
    if (download) url.searchParams.set('snapshot', '1');
    const headers = { Authorization: 'Bearer ' + token };
    if (snapshot !== undefined) headers['Content-Type'] = 'application/json';
    let response;
    try {
      response = await fetch(url, {
        method: snapshot === undefined ? 'GET' : 'PUT',
        headers,
        body: snapshot === undefined ? undefined : JSON.stringify({ snapshot, revision }),
        keepalive: closing,
        signal: closing ? undefined : AbortSignal.timeout(15000),
      });
    } catch {
      throw new Error('無法連線到雲端存檔，請稍後再試。');
    }
    if (response.status === 401) {
      if (token === account?.token) account.loaded = false;
      throw new Error('Google 登入已失效或驗證失敗，請登出後重新登入。');
    }
    if (response.status === 409) throw new Error('雲端備份已更新。請重開存檔頁面再確認。');
    if (response.status === 413) throw new Error('全部存檔超過雲端備份的 1 MB 上限。');
    if (!response.ok) throw new Error('目前無法讀寫雲端備份，請稍後再試。');
    return response.json();
  }

  async function refresh(identity) {
    const data = await request(identity.token);
    identity.backup = data.backup;
    identity.loaded = true;
    return data;
  }

  async function signIn(token) {
    if (!panel.open) return;
    const current = attempt;
    googleStatus.textContent = '';
    const result = await request(token);
    if (!result.email || !result.profile) throw new Error('無法確認 Google 帳號。');
    if (!panel.open || attempt !== current) return;
    candidate = { id: result.profile, token, email: result.email, backup: result.backup, loaded: true };
    loginResult = JSON.stringify({ id: candidate.id, email: candidate.email, hasBackup: !!candidate.backup });
    panel.close();
  }

  function callGame(method, argument) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending = undefined;
        reject(new Error('遊戲沒有回應，請稍後再試。'));
      }, 8000);
      pending = value => {
        clearTimeout(timer);
        pending = undefined;
        resolve(value);
      };
      try {
        if (argument === undefined) game.SendMessage(target, method);
        else game.SendMessage(target, method, argument);
      } catch (error) {
        clearTimeout(timer);
        pending = undefined;
        reject(error);
      }
    });
  }

  function comparable(snapshot) {
    // The snapshots are JSON strings inside the outer bundle.
    return snapshot.replace(/\\"savedUtc\\"\s*:\s*\d+/g, '\\"savedUtc\\":0');
  }

  function record(identity, receipt, snapshot) {
    identity.backup = receipt;
    identity.last = comparable(snapshot);
    store(namespace(identity) + '.revision', receipt.revision);
    store(namespace(identity) + '.pending', null);
    if (identity === account) store(ownerName, identity.id);
  }

  async function backupInBackground() {
    if (document.hidden || panel.open || !game || !target) return;
    return perform(async () => {
      const identity = account || await guestIdentity();
      if (!mayUpload(identity)) return;
      const snapshot = await callGame('CloudBackup');
      if (!snapshot || identity.last === comparable(snapshot)) return;
      await refresh(identity);
      const name = namespace(identity);
      const remote = identity.backup;
      const revision = remote?.revision || 0;
      if (remote && load(name + '.revision') !== revision) {
        const sent = load(name + '.pending');
        if (!sent || revision !== sent.revision + 1) return;
        const committed = await request(identity.token, { download: true });
        if (committed.revision !== revision || committed.snapshot !== sent.snapshot) return;
        record(identity, committed, sent.snapshot);
        if (identity.last === comparable(snapshot)) return;
      }
      const receipt = await request(identity.token, { snapshot, revision });
      record(identity, receipt, snapshot);
    }, true);
  }

  function start() {
    if (!game || !target || started || !supportedOrigins.includes(location.origin)) return;
    started = true;
    guestIdentity().then(refresh).then(syncBackupTime).catch(() => {});
    setInterval(backupInBackground, 60000);
    setTimeout(backupInBackground, 15000);
  }

  async function uploadOnExit(snapshot) {
    const identity = account || guest;
    if (!snapshot || !identity.loaded || exitUpload || !mayUpload(identity) ||
        identity.last === comparable(snapshot)) return;
    const namespaceName = namespace(identity);
    const revision = identity.backup?.revision || 0;
    if (identity.backup && load(namespaceName + '.revision') !== revision) return;
    const body = { snapshot, revision };
    if (new TextEncoder().encode(JSON.stringify(body)).length > 60 * 1024) return;
    const previouslySent = load(namespaceName + '.pending');
    if (previouslySent?.revision === revision) return;
    store(namespaceName + '.pending', body);
    exitUpload = request(identity.token, { ...body, closing: true });
    try { record(identity, await exitUpload, snapshot); }
    catch { /* Keep the local save and reconcile the upload on the next visit. */ }
    finally { exitUpload = undefined; }
  }

  function flushBeforeExit() {
    if (!started || exitUpload) return;
    capturingExit = true;
    try { game.SendMessage(target, 'CloudBackup'); }
    finally { capturingExit = false; }
  }

  window.addEventListener('pagehide', flushBeforeExit);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) flushBeforeExit();
  });

  function loadGoogleButton() {
    if (googleLoaded) return;
    googleLoaded = true;
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client?hl=zh-TW';
    script.onerror = () => {
      googleLoaded = false;
      googleStatus.textContent = 'Google 登入載入失敗。可在 Chrome 或 Edge 開啟遊戲後重試。';
    };
    script.onload = () => {
      const id = window.google.accounts.id;
      id.initialize({
        client_id: '558316321348-k5icb6gqa3b999v9n3gptko2dun0nhft.apps.googleusercontent.com',
        ux_mode: 'popup',
        use_fedcm_for_button: true,
        callback: ({ credential }) => {
          clearTimeout(googleTimer);
          if (!credential || !panel.open) return;
          if (job) queuedLogin = credential;
          else void perform(() => signIn(credential));
        },
      });
      google.replaceChildren();
      id.renderButton(google, {
        theme: 'outline', size: 'large', shape: 'pill', locale: 'zh_TW',
        click_listener: () => {
          clearTimeout(googleTimer);
          googleStatus.textContent = '正在等待 Google 帳號選擇…';
          googleTimer = setTimeout(() => {
            googleStatus.textContent = '若未看到登入視窗，請用 Chrome 或 Edge 開啟遊戲，再從設定 → 帳號登入。';
          }, 10000);
        },
      });
    };
    document.head.append(script);
  }

  window.minerCloud = {
    bind(instance) { game = instance; update(); start(); },
    ready(gameObject, separateGuest) {
      if (separateGuest) store(ownerName, null);
      target = gameObject;
      queueMicrotask(syncBackupTime);
      if (panel.open && game) queueMicrotask(() => game.SendMessage(target, 'CloudCaptureInput', '0'));
      start();
    },
    snapshot(available, snapshot) {
      if (capturingExit) void uploadOnExit(available ? snapshot : null);
      else pending?.(available ? snapshot : null);
    },
    restored(count) { pending?.(count); },
    openAccount() {
      if (!game || !target || panel.open) return;
      candidate = undefined;
      attempt++;
      loginResult = '';
      googleStatus.textContent = '';
      panel.showModal();
      queueMicrotask(() => {
        if (panel.open) game.SendMessage(target, 'CloudCaptureInput', '0');
      });
      external.href = location.href;
      status.textContent = '';
      loadGoogleButton();
    },
    selectAccount(key) {
      if (key && candidate?.id !== key) throw new Error('Google 驗證已失效');
      account = key ? candidate : undefined;
      candidate = undefined;
      store(ownerName, account?.id || null);
      if (!account) {
        window.google?.accounts?.id?.disableAutoSelect();
        guestIdentity().then(refresh).then(syncBackupTime).catch(() => {});
      }
      update();
    },
    manageBackup(action) {
      queueMicrotask(() => void manageBackup(action));
    },
  };

  panel.addEventListener('close', () => {
    game.SendMessage(target, 'CloudCaptureInput', '1');
    clearTimeout(googleTimer);
    queuedLogin = undefined;
    document.getElementById('unity-canvas').focus();
    game.SendMessage(target, 'CloudLoginResult', loginResult);
    loginResult = '';
  });
  async function manageBackup(action) {
    while (job) await job;
    const sceneTarget = target;
    await perform(async () => {
      let message = '', restored = false;
      try {
        const identity = account || await guestIdentity();
        if (action === 'refresh') {
          await refresh(identity);
        } else if (!mayUpload(identity)) {
          message = '請登入這份本機進度原本使用的帳號。';
        } else if (action === 'upload') {
          const snapshot = await callGame('CloudBackup');
          if (!snapshot) throw new Error('無法讀取所有本機存檔。');
          const saved = await request(identity.token, { snapshot, revision: identity.backup?.revision || 0 });
          record(identity, saved, snapshot);
          message = '已備份全部存檔到雲端。';
        } else if (action === 'restore') {
          store(namespace(identity) + '.revision', null);
          store(namespace(identity) + '.pending', null);
          const saved = await request(identity.token, { download: true });
          const count = await callGame('CloudRestore', saved.snapshot);
          if (count === -1) throw new Error('雲端存檔格式無效，請確認遊戲版本。');
          if (count === -2) throw new Error('還原失敗，請檢查瀏覽器儲存空間及權限。');
          if (!count) throw new Error('遊戲忙碌中，請稍後再試。');
          restored = true;
          record(identity, saved, saved.snapshot);
        }
      } catch (error) {
        message = error.message || '無法讀寫雲端備份。';
      } finally {
        if (!restored) game.SendMessage(sceneTarget, 'CloudSaveFinished', message);
      }
    }, true);
  }
  update();
})();
