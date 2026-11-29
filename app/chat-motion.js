const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)');

export function capturePrompt(input, text) {
    if (!input?.value.trim() || !text || !input.animate || reducedMotion().matches) return null;
    const rect = input.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return { rect, text, direction: getComputedStyle(input).direction };
}

export function animatePrompt(snapshot, bubble) {
    const row = bubble?.closest('.chat-row');
    if (!snapshot || !row) return;
    const motion = reducedMotion();
    let animation, overlay, observer;
    const events = new AbortController();
    row.dataset.promptTransition = 'pending';

    const finish = () => {
        if (events.signal.aborted) return;
        events.abort();
        observer?.disconnect();
        animation?.cancel();
        overlay?.remove();
        delete row.dataset.promptTransition;
    };

    requestAnimationFrame(() => {
        if (!row.isConnected || motion.matches) { finish(); return; }
        const end = bubble.getBoundingClientRect();
        if (!end.width || !end.height || end.bottom <= 0 || end.top >= innerHeight) { finish(); return; }
        const { rect: start, text, direction } = snapshot;
        const style = getComputedStyle(bubble);
        const paragraph = bubble.querySelector('p');
        const font = getComputedStyle(paragraph || bubble);
        overlay = document.createElement('div');
        overlay.className = 'prompt-flight';
        overlay.setAttribute('aria-hidden', 'true');
        overlay.dir = direction;
        overlay.textContent = text;
        Object.assign(overlay.style, {
            left: `${end.left}px`, top: `${end.top}px`, width: `${end.width}px`, height: `${end.height}px`,
            fontFamily: font.fontFamily, fontSize: font.fontSize, fontWeight: font.fontWeight, lineHeight: font.lineHeight,
            color: font.color, backgroundColor: style.backgroundColor, borderRadius: style.borderRadius, padding: style.padding
        });
        document.body.append(overlay);
        row.dataset.promptTransition = 'active';
        const x = start.left - end.left;
        const y = start.top - end.top;
        const width = Math.min(1.3, Math.max(0.76, start.width / end.width));
        const height = Math.min(1.16, Math.max(0.84, start.height / end.height));
        try {
            animation = overlay.animate([
                { transform: `translate(${x}px, ${y}px) scale(${width}, ${height})`, opacity: 0.85 },
                { transform: `translate(${x * 0.72}px, ${y * 0.72}px) scale(.97)`, opacity: 1, offset: 0.27 },
                { transform: 'translate(0, 0) scale(1)', opacity: 1 }
            ], { duration: 320, easing: 'cubic-bezier(.24,.65,.23,1)', fill: 'both' });
        } catch { finish(); return; }
        animation.finished.then(finish, finish);
        motion.addEventListener?.('change', finish, { signal: events.signal });
        window.addEventListener('pagehide', finish, { signal: events.signal });
        window.addEventListener('resize', finish, { signal: events.signal });
        const scroll = row.closest('#chat-main');
        if (scroll) {
            const scrollStart = scroll.scrollTop;
            scroll.addEventListener('scroll', () => {
                // Account for newly streamed content pushing the destination up.
                // Keep the destination aligned without measuring layout again.
                overlay.style.translate = `0 ${scrollStart - scroll.scrollTop}px`;
            }, { passive: true, signal: events.signal });
            for (const type of ['wheel', 'touchmove']) scroll.addEventListener(type, finish, { passive: true, signal: events.signal });
        }
        observer = new MutationObserver(() => { if (!row.isConnected) finish(); });
        if (row.parentElement) observer.observe(row.parentElement, { childList: true });
    });
}

const scheduledPaints = new WeakMap();
const composerResizes = new WeakMap();

export function cancelComposerResize(input) {
    composerResizes.get(input)?.cancel();
}

export function animateComposerResize(input, from) {
    if (!from || !input.animate || reducedMotion().matches) return;
    const to = input.offsetHeight;
    if (!to || Math.abs(to - from) < 4) return;
    const animation = input.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: 140, easing: 'ease-out' });
    composerResizes.set(input, animation);
    const clean = () => { if (composerResizes.get(input) === animation) composerResizes.delete(input); };
    animation.finished.then(clean, clean);
}

// Draw the latest snapshot once per frame. Skip a frame only when recent
// rendering work would leave too little time for the browser to paint.
export function queueResponsePaint(row, paint) {
    let state = scheduledPaints.get(row);
    if (!state) { state = { frame: 0, cost: 0, lastFrame: -Infinity, paint: null }; scheduledPaints.set(row, state); }
    state.paint = paint;
    if (state.frame) return;
    const draw = time => {
        if (!row.isConnected) { scheduledPaints.delete(row); return; }
        if (state.cost > 8 && time - state.lastFrame < Math.min(50, state.cost * 2.5)) {
            state.frame = requestAnimationFrame(draw);
            return;
        }
        state.frame = 0;
        state.lastFrame = time;
        const current = state.paint;
        state.paint = null;
        const started = performance.now();
        current();
        state.cost = state.cost * 0.55 + (performance.now() - started) * 0.45;
    };
    state.frame = requestAnimationFrame(draw);
}

export function cancelResponsePaint(row) {
    const state = scheduledPaints.get(row);
    if (!state) return;
    if (state.frame) cancelAnimationFrame(state.frame);
    scheduledPaints.delete(row);
}

const chatRestorations = new WeakMap();

export function animateChatRestore(container) {
    chatRestorations.get(container)?.cancel();
    if (!container.animate || reducedMotion().matches) return;
    const animation = container.animate([{ opacity: 0.8 }, { opacity: 1 }], { duration: 150, easing: 'ease-out' });
    chatRestorations.set(container, animation);
    const clean = () => { if (chatRestorations.get(container) === animation) chatRestorations.delete(container); };
    animation.finished.then(clean, clean);
}
