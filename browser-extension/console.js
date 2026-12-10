(() => {
  if (window !== window.top || location.pathname !== '/console') return;
  document.documentElement.dataset.songboxReceiver = '1';
  window.addEventListener('message', async (event) => {
    if (event.source !== window || event.origin !== location.origin || event.data?.type !== 'songbox:pair') return;
    const { token, roomId, nonce } = event.data;
    if (typeof nonce !== 'string' || !nonce || nonce.length > 128) return;
    let ok = false;
    try {
      const result = await chrome.runtime.sendMessage({ type: 'pair', token, roomId });
      ok = result?.ok === true;
    } catch { /* The extension may have been reloaded while this tab was open. */ }
    window.postMessage({ type: 'songbox:paired', nonce, ok }, location.origin);
  });
})();
