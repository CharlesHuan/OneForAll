'use strict';
// Dark or light: like the system, unless the button in the title bar says otherwise.
// Loaded before the style sheet, so that no page starts in the wrong colours.
const hubTheme = (() => {
  const KEY = 'eva-hub-theme';
  const NAMES = { auto: '跟随系统', light: '浅色', dark: '深色' };
  const ICONS = { auto: 'monitor', light: 'sun', dark: 'moon' };
  const system = matchMedia('(prefers-color-scheme: dark)');
  let choice = null;
  try { choice = localStorage.getItem(KEY); } catch { /* storage is blocked */ }
  if (!Object.hasOwn(NAMES, choice)) choice = 'auto';

  function show() {
    document.documentElement.dataset.theme = choice !== 'auto' ? choice : system.matches ? 'dark' : 'light';
    const button = document.getElementById('btn-theme');
    if (!button) return;
    button.firstElementChild.className = 'ico ico-' + ICONS[choice];
    button.title = '外观：' + NAMES[choice];
    button.setAttribute('aria-label', button.title);
  }
  /** Leaving "like the system" starts with the other colours, so that every click shows. */
  function next() {
    const order = system.matches ? ['auto', 'light', 'dark'] : ['auto', 'dark', 'light'];
    choice = order[(order.indexOf(choice) + 1) % order.length];
    try { localStorage.setItem(KEY, choice); } catch { /* lasts until the page is closed */ }
    show();
    return '外观：' + NAMES[choice];
  }
  show();
  system.addEventListener('change', show);
  document.addEventListener('DOMContentLoaded', show);
  return { next };
})();
