// Resolve the color theme before first paint to avoid a flash of the wrong
// colors. Mode is 'light' | 'dark' | 'system' (default system); it is stored by
// src/hooks/useTheme.ts under the same key.
(function () {
  var dark = false;
  try {
    var mode = localStorage.getItem('yals-theme') || 'system';
    dark = mode === 'dark' || (mode === 'system' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches);
  } catch (e) {
    dark = false;
  }
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
})();
