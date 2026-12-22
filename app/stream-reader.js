// Finish reasons end generation. Allow a short window for a separate usage trailer,
// without waiting for a proxy to close the connection.
export async function readStreamChunk(reader, finishedAt = 0, graceMs = 50) {
    if (!finishedAt) return reader.read();
    let timer;
    try {
        return await Promise.race([
            reader.read(),
            new Promise(resolve => { timer = setTimeout(() => resolve(null), Math.max(1, graceMs - (Date.now() - finishedAt))); })
        ]);
    } finally { clearTimeout(timer); }
}

export function releaseStreamReader(reader, reason) {
    if (!reader) return;
    // Cancellation is best effort. Its underlying cleanup promise may never settle.
    try { void reader.cancel(reason).catch(() => {}); } catch { /* Already released. */ }
    try { reader.releaseLock(); } catch { /* Cancellation may still own the lock. */ }
}
