(() => {
  const endpoint = 'https://bitcoinminer-tau.vercel.app/api/cloud-save?bundle=1';
  const element = name => document.getElementById('cloud-' + name);
  const panel = element('panel');
  const status = element('status');
  const google = element('google');
  const googleStatus = element('google-status');
  const external = element('external');
  let game, target, googleTimer, googleLoaded = false, result = '';
  function send(method, value) {
    if (game && target) game.SendMessage(target, method, value);
  }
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
          result = credential;
          panel.close();
        },
      });
      google.replaceChildren();
      id.renderButton(google, {
        theme: 'outline', size: 'large', shape: 'pill', locale: 'zh_TW',
        click_listener: () => {
          clearTimeout(googleTimer);
          googleStatus.textContent = '正在等待 Google 帳號選擇…';
          googleTimer = setTimeout(() => {
            googleStatus.textContent = '若未看到登入視窗，請用 Chrome 或 Edge 開啟遊戲，再重新登入。';
          }, 10000);
        },
      });
    };
    document.head.append(script);
  }

  window.minerCloud = {
    bind(instance) { game = instance; },
    ready(name) { target = name; },
    openAccount() {
      if (panel.open) return;
      result = '';
      googleStatus.textContent = '';
      panel.showModal();
      queueMicrotask(() => send('CloudCaptureInput', '0'));
      external.href = location.href;
      loadGoogleButton();
    },
    signedOut() { window.google?.accounts?.id?.disableAutoSelect?.(); },
    async upload(token, body) {
      let receipt = '';
      try {
        const response = await fetch(endpoint + (exiting ? '&final=1' : ''), {
          method: 'PUT', body, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          keepalive: new TextEncoder().encode(body).length <= 60 * 1024,
          signal: AbortSignal.timeout(10000),
        });
        if (response.status === 401) receipt = 'revoked';
        else if (response.ok) receipt = String((await response.json()).revision);
      } catch { /* Retry with the last acknowledged revision on the next game tick. */ }
      send('ExitReceipt', receipt);
    },
  };
  panel.addEventListener('close', () => {
    clearTimeout(googleTimer);
    send('CloudCaptureInput', '1');
    document.getElementById('unity-canvas').focus();
    send('CloudLoginResult', result);
    result = '';
  });
  let exiting = false;
  function flush(event) {
    exiting = event?.type === 'pagehide';
    try { if (game && target) game.SendMessage(target,'CloudBackup'); }
    finally { exiting = false; }
  }
  window.addEventListener('pagehide', flush);
  // A browser may suspend WebGL before the other device requests a final save.
  document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
})();