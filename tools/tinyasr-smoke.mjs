// CI-only real-model integration. No external ASR service or user audio.
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { ASSET_META, assetUrl, modelForLanguage } from '../app/tinyasr-models.js';
import { TinyASRRuntime } from '../app/tinyasr-runtime.js';

async function fetchModel(file) {
    let error;
    for(let i=0;i<3;i++) {
        try {
            const response=await fetch(assetUrl(file),{signal:AbortSignal.timeout(90000)});
            assert.ok(response.ok,`Download ${file}: ${response.status}`);
            const bytes=Buffer.from(await response.arrayBuffer());
            const [size,sha]=ASSET_META[file];
            assert.equal(bytes.length,size);
            assert.equal(createHash('sha1').update('blob '+size+'\0').update(bytes).digest('hex'),sha);
            return gunzipSync(bytes);
        }catch(err){error=err;if(i<2)await new Promise(r=>setTimeout(r,1000*(i+1)));}
    }
    throw error;
}
// Use synthetic speech (eSpeak NG), not an uploaded microphone recording.
function fixture() {
    const wav=execFileSync('espeak-ng',['--stdout','-v','en-us','-s','135','Please tell me the time today.']);
    let rate,data;
    for(let pos=12;pos+8<=wav.length;){
        const id=wav.toString('ascii',pos,pos+4),size=wav.readUInt32LE(pos+4),start=pos+8;
        if(id==='fmt ')rate=wav.readUInt32LE(start+4);
        if(id==='data'){data=wav.subarray(start,Math.min(start+size,wav.length));break;}
        pos=start+size+(size%2);
    }
    assert.ok(rate&&data?.length);
    const count=Math.floor(data.length/2),out=new Float32Array(Math.ceil(count*16000/rate)+8000);
    for(let i=0;i<out.length-8000;i++){
        const idx=Math.min(count-1,Math.floor(i*rate/16000));
        out[i]=data.readInt16LE(idx*2)/32768;
    }
    return out;
}
const runtime=await TinyASRRuntime.create(await readFile(new URL('../app/vendor/tinyasr/tinyasr.wasm',import.meta.url)));
try {
    const pack=modelForLanguage('en');
    runtime.loadModel(pack.file,await fetchModel(pack.file),await fetchModel('silero_vad.onnx.gz'));
    const pcm=fixture();
    const transcript=runtime.transcribe(pcm,pack.lang);
    console.log('TinyASR synthetic English transcript:',transcript);
    assert.ok(transcript.trim().length>0,'Real audio must yield a transcript');
    runtime.loadLid(await fetchModel('tinylid.bin.gz'));
    const detected=runtime.detect(pcm);
    console.log('TinyLID:',detected);
    assert.ok(detected.language&&Number.isFinite(detected.confidence)&&detected.confidence>=0&&detected.confidence<=1);
}finally{runtime.dispose();}
