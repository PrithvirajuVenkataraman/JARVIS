import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { MODEL_FILES, MODEL_ID, MODEL_REVISION } from '../app/recall-model.js';

const directory = 'scratch/recall-test-model';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

for (const [name, expected] of Object.entries(MODEL_FILES)) {
    const file = join(directory, name);
    const cached = await readFile(file).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
    });
    if (cached && digest(cached) === expected) continue;

    const url = `https://huggingface.co/${MODEL_ID}/resolve/${MODEL_REVISION}/${name}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(90000) });
    if (!response.ok) throw new Error(`Recall fixture ${name} download returned HTTP ${response.status}.`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (digest(bytes) !== expected) throw new Error(`Recall fixture ${name} failed SHA-256 verification.`);

    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
    console.log(`Verified recall fixture ${name} (${bytes.length} bytes).`);
}
