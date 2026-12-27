// Link keyboard and pointer navigation without making assumptions about the host drawer.
export function bindTabs(tablist, activate) {
    const tabs = Array.from(tablist.querySelectorAll('button'));
    const select = tab => {
        for (const item of tabs) {
            const active = item === tab;
            item.tabIndex = active ? 0 : -1;
            item.setAttribute('aria-selected', String(active));
            const panel = document.getElementById(item.getAttribute('aria-controls'));
            panel.hidden = !active;
        }
        activate?.(tab);
    };
    for (const [index, tab] of tabs.entries()) {
        tab.addEventListener('click', () => select(tab));
        tab.addEventListener('keydown', event => {
            const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 }[event.key];
            if (next === undefined) return;
            event.preventDefault();
            const item = tabs[(next + tabs.length) % tabs.length];
            select(item);
            item.focus();
        });
    }
    select(tabs[0]);
}

export function bindModal(modal, close, opener = document.activeElement) {
    const closeButton = modal.querySelector('[data-vecthare-close]');
    modal.onkeydown = event => {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            close();
            return;
        }
        if (event.key !== 'Tab') return;
        const focusable = Array.from(modal.querySelectorAll('button, input, select, textarea, a[href], summary, [tabindex]'))
            .filter(el => el.tabIndex >= 0 && !el.disabled && el.getClientRects().length);
        const from = event.shiftKey ? focusable[0] : focusable.at(-1);
        if (from && document.activeElement === from) {
            event.preventDefault();
            (event.shiftKey ? focusable.at(-1) : focusable[0]).focus();
        }
    };
    closeButton?.focus({ preventScroll: true });
    return () => {
        modal.onkeydown = null;
        if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
}
