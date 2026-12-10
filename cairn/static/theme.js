// Applied before first paint so a saved light/dark choice never flashes.
(function () {
  var saved = null;
  try { saved = localStorage.getItem('cairn-theme'); } catch (e) {}
  if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved;
})();
