// Set the palette before the stylesheet paints, even when the service is offline.
(() => {
  const key = 'BiliSongBox.theme';
  const root = document.documentElement;
  try {
    if (localStorage.getItem(key) === 'night') root.dataset.theme = 'night';
  } catch { /* Storage may be disabled. Switching still works for this page. */ }

  document.addEventListener('DOMContentLoaded', () => {
    const button = document.getElementById('theme-toggle');
    function update(night) {
      root.dataset.theme = night ? 'night' : 'day';
      button.setAttribute('aria-pressed', String(night));
      button.title = night ? '切换到日间模式' : '切换到夜间模式';
    }
    update(root.dataset.theme === 'night');
    button.addEventListener('click', () => {
      update(root.dataset.theme !== 'night');
      try { localStorage.setItem(key, root.dataset.theme); } catch { /* Session only. */ }
    });
  });
})();
