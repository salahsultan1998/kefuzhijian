(() => {
  const key = 'quality-workbench.appearance';
  const root = document.documentElement;

  function apply(value) {
    const mode = value === 'light' || value === 'dark' ? value : 'system';
    root.dataset.theme = mode;
    for (const button of document.querySelectorAll('.appearance [data-mode]')) {
      button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
    }
  }

  function restore() {
    try {
      apply(localStorage.getItem(key));
    } catch {
      apply(root.dataset.theme);
    }
  }

  restore();
  document.addEventListener('DOMContentLoaded', () => {
    apply(root.dataset.theme);
    for (const button of document.querySelectorAll('.appearance [data-mode]')) {
      button.addEventListener('click', () => {
        apply(button.dataset.mode);
        try {
          localStorage.setItem(key, button.dataset.mode);
        } catch {
          // The selection still applies to the current page.
        }
      });
    }
  });
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) restore();
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) restore();
  });
})();
