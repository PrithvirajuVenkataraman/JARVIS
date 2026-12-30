// Count actual received bytes, using the pinned compressed asset length.
export async function readDownloadBytes(response, expectedSize, onBytes) {
    const reader = response.body?.getReader?.();
    if (!reader || !expectedSize) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (expectedSize && bytes.length !== expectedSize) throw new Error('Incomplete TinyASR model download');
        onBytes?.(bytes.length);
        return bytes;
    }
    const bytes = new Uint8Array(expectedSize);
    let loaded = 0, lastPercent = -1;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (loaded + value.length > expectedSize) throw new Error('Unexpected TinyASR download size');
            bytes.set(value, loaded); loaded += value.length;
            const percent = Math.floor(100 * loaded / expectedSize);
            if (percent !== lastPercent) { lastPercent = percent; onBytes?.(loaded); }
        }
        if (loaded !== expectedSize) throw new Error('Incomplete TinyASR model download');
        return bytes;
    } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
    } finally { reader.releaseLock(); }
}
export function createPackProgress(files, assetMeta, emit) {
    const sizes = new Map(files.map(file => [file, assetMeta[file][0]]));
    const available = new Map();
    const totalBytes = [...sizes.values()].reduce((a, b) => a + b, 0);
    return (asset, phase, loaded = 0) => {
        if (sizes.has(asset)) available.set(asset, Math.min(sizes.get(asset), loaded));
        emit({ asset, phase, loadedBytes: [...available.values()].reduce((a,b) => a+b,0), totalBytes });
    };
}
