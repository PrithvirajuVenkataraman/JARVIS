import { bindUiEvent } from '../trusted-ui.js';

export function getYouTubeVideoId(value) {
    try {
        const url = new URL(String(value).replace(/&amp;/g, '&'));
        if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
        let id;
        if (url.hostname === 'youtu.be') id = url.pathname.slice(1);
        if (['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(url.hostname)) {
            if (url.pathname === '/watch') id = url.searchParams.get('v');
            else id = url.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)$/)?.[1];
        }
        return /^[A-Za-z0-9_-]{11}$/.test(id || '') ? id : null;
    } catch { return null; }
}

export function getVimeoVideoId(value) {
    try {
        const url = new URL(String(value).replace(/&amp;/g, '&'));
        if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
        if (!['vimeo.com', 'www.vimeo.com', 'player.vimeo.com'].includes(url.hostname)) return null;
        const match = url.pathname.match(/^\/(?:video\/|channels\/[^/]+\/)?(\d{4,14})$/);
        return match?.[1] || null;
    } catch { return null; }
}

export function getPlayableVideoEmbed(value) {
    const yt = getYouTubeVideoId(value);
    if (yt) return { provider: 'YouTube', id: yt, embedUrl: `https://www.youtube-nocookie.com/embed/${yt}` };
    const vimeo = getVimeoVideoId(value);
    if (vimeo) return { provider: 'Vimeo', id: vimeo, embedUrl: `https://player.vimeo.com/video/${vimeo}?dnt=1` };
    return null;
}

// The assistant cannot supply iframe markup. A trusted click creates a single
// player from a validated ID and a fixed allowlisted host, without autoplay.
export function renderVideoPreviewButton(url) {
    const embed = getPlayableVideoEmbed(url);
    if (!embed || typeof document === 'undefined') return '';
    const binding = bindUiEvent('click', function () {
        const container = this.nextElementSibling;
        if (!container?.classList.contains('assistant-video-preview')) return;
        if (container.firstElementChild) {
            container.replaceChildren();
            container.hidden = true;
            this.setAttribute('aria-expanded', 'false');
            this.textContent = 'Open video player';
            return;
        }
        const frame = document.createElement('iframe');
        frame.title = `${embed.provider} video player`;
        frame.src = embed.embedUrl;
        frame.referrerPolicy = 'strict-origin-when-cross-origin';
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation');
        frame.setAttribute('allow', 'encrypted-media; fullscreen; picture-in-picture');
        frame.allowFullscreen = true;
        container.hidden = false;
        container.replaceChildren(frame);
        this.setAttribute('aria-expanded', 'true');
        this.textContent = 'Close video player';
    });
    return ` <button type="button" class="assistant-video-toggle" aria-expanded="false" ${binding}>Open video player</button><span class="assistant-video-preview" hidden></span>`;
}

export const renderYouTubePreviewButton = renderVideoPreviewButton;
