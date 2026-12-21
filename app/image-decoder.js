import { imageFormatForName, RAW_IMAGE_EXTENSIONS } from './image-decoder-core.js';
import { detectImageMime } from './file-format.js';

const MIME_TO_MAGICK_FORMAT = {
    'image/jpeg': 'JPEG',
    'image/png': 'PNG',
    'image/gif': 'GIF',
    'image/webp': 'WEBP',
    'image/bmp': 'BMP',
    'image/tiff': 'TIFF',
    'image/heic': 'HEIC',
    'image/avif': 'AVIF'
};

const active = new Set();
let queue = Promise.resolve();
let epoch = 0;
const canceled = () => new DOMException('Image preparation canceled.', 'AbortError');

const BROWSER_DECODABLE_FORMATS = new Set(['JPEG', 'PNG', 'WEBP', 'GIF', 'BMP', 'AVIF', 'HEIC']);

function isMobileOrLowMemoryDevice() {
    try {
        const mem = Number(globalThis.navigator?.deviceMemory);
        const ua = String(globalThis.navigator?.userAgent || '');
        return (Number.isFinite(mem) && mem > 0 && mem <= 4) || /iPhone|iPad|iPod|Android/i.test(ua);
    } catch {
        return false;
    }
}

async function decodeViaBrowserCanvas(file, maxDimension = 1600) {
    if (typeof document === 'undefined' || typeof URL?.createObjectURL !== 'function') {
        throw new Error('The image decoder could not run on this device.');
    }
    const objectUrl = URL.createObjectURL(file);
    try {
        const img = await new Promise((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error('This image format is not supported natively on this device.'));
            el.src = objectUrl;
        });
        const srcW = img.naturalWidth || img.width;
        const srcH = img.naturalHeight || img.height;
        if (!srcW || !srcH) throw new Error('This image could not be decoded.');
        const scale = Math.min(1, maxDimension / Math.max(srcW, srcH));
        const width = Math.max(1, Math.round(srcW * scale));
        const height = Math.max(1, Math.round(srcH * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Canvas unavailable for image decoding.');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);
        const blob = await new Promise((resolve, reject) => {
            canvas.toBlob(b => (b ? resolve(b) : reject(new Error('Canvas encoding failed.'))), 'image/jpeg', 0.88);
        });
        return blob;
    } finally {
        try { URL.revokeObjectURL(objectUrl); } catch { /* ignore */ }
    }
}

// One decoder at a time bounds peak memory on phones. Each worker is released after conversion.
export function decodeImageFile(file, { maxDimension = 1600, signal } = {}) {
    const generation = epoch;
    const operation = queue.then(async () => {
        if (signal?.aborted || generation !== epoch) throw canceled();
        if (!file || file.size === 0 || file.size > 50 * 1024 * 1024) throw new Error('This image format or size is not supported.');
        const bytes = await file.arrayBuffer();
        if (signal?.aborted || generation !== epoch) throw canceled();
        const detectedMime = detectImageMime(new Uint8Array(bytes.slice(0, 32)));
        const isRawByName = RAW_IMAGE_EXTENSIONS.test(file.name || '');
        const detectedFormat = (detectedMime && !(isRawByName && detectedMime === 'image/tiff'))
            ? MIME_TO_MAGICK_FORMAT[detectedMime] || ''
            : '';
        const format = detectedFormat || imageFormatForName(file.name);
        if (!format) throw new Error('This image format or size is not supported.');
        const mobile = isMobileOrLowMemoryDevice();
        const tryCanvasFallback = () => BROWSER_DECODABLE_FORMATS.has(format)
            ? decodeViaBrowserCanvas(file, maxDimension)
            : Promise.reject(new Error('The image decoder could not run on this device.'));

        if (typeof Worker === 'undefined') {
            return await tryCanvasFallback();
        }
        try {
            return await new Promise((resolve, reject) => {
                let worker;
                try {
                    worker = new Worker(new URL('./image-decoder-worker.js', import.meta.url), { type: 'module' });
                } catch {
                    reject(new Error('WORKER_UNAVAILABLE'));
                    return;
                }
                const finish = (error, value) => {
                    clearTimeout(timer); worker.terminate(); active.delete(abort);
                    signal?.removeEventListener('abort', abort);
                    if (error) reject(error); else resolve(value);
                };
                const abort = () => finish(canceled());
                const timer = setTimeout(() => finish(new Error('Image preparation timed out. Try a smaller image.')), 45000);
                active.add(abort); signal?.addEventListener('abort', abort, { once: true });
                worker.onmessage = ({ data }) => data.error ? finish(new Error(data.error)) : finish(null, new Blob([data.bytes], { type: 'image/jpeg' }));
                worker.onerror = () => finish(new Error('WORKER_UNAVAILABLE'));
                worker.postMessage({ bytes, format, maxDimension, mobile }, [bytes]);
            });
        } catch (err) {
            if (err?.message === 'WORKER_UNAVAILABLE' && !signal?.aborted && generation === epoch) {
                return await tryCanvasFallback();
            }
            throw err;
        }
    });
    queue = operation.catch(() => {});
    return operation;
}

export function cancelImageDecoding() { epoch++; for (const abort of [...active]) abort(); }
