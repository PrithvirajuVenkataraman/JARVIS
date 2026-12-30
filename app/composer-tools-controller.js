let installed = false;

export function positionPopover(menu) {
    const anchor = document.getElementById('input-bar-inner');
    if (!menu || !anchor) return;
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft || 0, top = viewport?.offsetTop || 0;
    const width = viewport?.width || innerWidth, height = viewport?.height || innerHeight;
    const rect = anchor.getBoundingClientRect(), margin = 10;
    const spaceAbove = Math.max(44, rect.top - top - margin - 8);
    const maxH = Math.max(44, Math.min(280, height - margin * 2, spaceAbove));
    menu.style.width = `${Math.min(440, width - margin * 2)}px`;
    menu.style.maxHeight = `${maxH}px`;
    menu.style.left = `${Math.max(left + margin, Math.min(rect.left, left + width - menu.getBoundingClientRect().width - margin))}px`;
    menu.style.bottom = 'auto';
    const menuH = Math.min(maxH, menu.offsetHeight || menu.getBoundingClientRect().height || maxH);
    const clampedTop = Math.max(top + margin, Math.min(rect.top - menuH - 8, top + height - margin - menuH));
    menu.style.top = `${clampedTop}px`;
}

export function syncSearchState() {
    const shell = document.getElementById('input-bar-inner');
    const active = window.getWebSearchMode?.() === 'force';
    shell?.classList.toggle('has-web-search', active);
    const button = document.getElementById('composer-web-search-active');
    if (button) {
        button.hidden = true;
        button.setAttribute('aria-pressed', String(active));
    }
    const toggleBtn = document.getElementById('web-search-toggle-btn');
    if (toggleBtn) {
        const showGoogle = active && !window.__jarvisGoogleGroundingUnavailable;
        toggleBtn.setAttribute('aria-pressed', String(active));
        toggleBtn.dataset.webMode = window.getWebSearchMode?.() || (active ? 'force' : 'auto');
        toggleBtn.classList.toggle('is-web-forced', active);
        toggleBtn.classList.toggle('is-google-active', showGoogle);
    }
}

export function menuChanged(open) {
    const menu = document.getElementById('composer-actions-menu');
    if (open) { window.JarvisSlashCommands?.close(); positionPopover(menu); }
}

export function install() {
    if (installed) return; installed = true;
    const shell = document.getElementById('input-bar-inner');
    const outline = document.createElement('div'); outline.className = 'composer-web-outline'; outline.setAttribute('aria-hidden', 'true'); shell.append(outline);
    // Click handling for #web-search-toggle-btn is bound via data-ui-static="shell-34"
    // (app/static-ui-actions.js); do not attach a second listener here or clicks double-toggle.
    const menu = document.getElementById('composer-actions-menu'), plus = document.getElementById('composer-plus-btn');
    document.body.append(menu); // Fixed popovers must escape the composer's backdrop-filter containing block.
    const items = () => [...menu.querySelectorAll('[role^="menuitem"]')].filter(row => !row.hidden && row.getClientRects().length && !row.disabled);
    plus.addEventListener('keydown', event => {
        if (['ArrowDown', 'ArrowUp'].includes(event.key)) { event.preventDefault(); window.toggleComposerActionsMenu(true); const rows = items(); (event.key === 'ArrowUp' ? rows.at(-1) : rows[0])?.focus(); }
    });
    plus.addEventListener('click', event => { if (event.detail === 0 && !menu.classList.contains('hidden')) items()[0]?.focus(); });
    menu.addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); window.closeComposerActionsMenu(); plus.focus(); return; }
        if (event.key === 'Tab') { window.closeComposerActionsMenu(); return; }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault(); const rows = items(), index = rows.indexOf(document.activeElement);
        if (rows.length) rows[event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length].focus();
    });
    menu.addEventListener('click', event => {
        if (event.target.closest('[role^="menuitem"]')) { window.closeComposerActionsMenu(); if (menu.contains(document.activeElement)) document.getElementById('text-input').focus(); }
    });
    const position = () => { if (!menu.classList.contains('hidden')) positionPopover(menu); };
    window.addEventListener('resize', position); window.visualViewport?.addEventListener('resize', position); window.visualViewport?.addEventListener('scroll', position);
    const visibility = () => shell.classList.toggle('web-animation-paused', document.hidden);
    document.addEventListener('visibilitychange', visibility); visibility(); syncSearchState();
}
