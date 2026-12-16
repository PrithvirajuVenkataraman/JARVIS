// Integration fixtures stay in ignored scratch/ and are never part of a release.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

await mkdir('scratch/image-fixtures', { recursive: true });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
for (const [name, url, expected] of [
    ['nikon-d1.nef', 'https://www.rawsamples.ch/raws/nikon/d1/RAW_NIKON_D1.NEF', '7886d8b0e1257897faa7404b98fe1086ee2d95606531b6285aed83a0939b768f'],
    ['example.heic', 'https://raw.githubusercontent.com/strukturag/libheif/master/examples/example.heic', '7f8b363e4936c0666a25f64f3a92fda10bd8e5453be4592530b65a55dd98f3f2']
]) {
    const file = `scratch/image-fixtures/${name}`;
    const cached = await readFile(file).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
    });
    if (cached && digest(cached) === expected) continue;
    const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`Sample download failed: HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (digest(bytes) !== expected) throw new Error(`Image fixture ${name} failed SHA-256 verification.`);
    await writeFile(file, bytes);
    console.log(`Verified image fixture ${name} (${bytes.length} bytes).`);
}
