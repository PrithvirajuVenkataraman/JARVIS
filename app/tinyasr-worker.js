import wasmUrl from './vendor/tinyasr/tinyasr.wasm?url';
import {ASSET_META, TINYASR_CACHE, assetUrl, modelForLanguage} from './tinyasr-models.js';
import {readDownloadBytes, createPackProgress} from './tinyasr-download.js';
import {TinyASRRuntime} from './tinyasr-runtime.js';

let runtime;
const cacheOpen=async()=>{try{return await caches.open(TINYASR_CACHE);}catch{return null;}};
async function gzip(bytes) {
    if (bytes[0]!==31 || bytes[1]!==139) throw new Error('Invalid TinyASR gzip asset');
    return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
}
async function verifyGitBlob(bytes, file) {
    const [size,hash]=ASSET_META[file];
    if(bytes.byteLength!==size)throw new Error('Incomplete TinyASR model download');
    const prefix=new TextEncoder().encode('blob '+size+'\0');
    const all=new Uint8Array(prefix.length+size);
    all.set(prefix);all.set(bytes,prefix.length);
    const digest=new Uint8Array(await crypto.subtle.digest('SHA-1',all));
    const actual=Array.from(digest,b=>b.toString(16).padStart(2,'0')).join('');
    if(actual!==hash)throw new Error('TinyASR asset integrity check failed');
}
async function cachedBytes(url, {file, allowDownload, progress}) {
    const cache=await cacheOpen();
    const hit=await cache?.match(url);
    if(hit) {
        const bytes=new Uint8Array(await hit.arrayBuffer());
        if(!file || (bytes.length===ASSET_META[file][0] && bytes[0]===31 && bytes[1]===139)) {
            progress?.(file || 'runtime','cached',bytes.length); return bytes;
        }
        await cache.delete(url);
    }
    if(!allowDownload)throw new Error('Prepare the selected TinyASR language pack in Settings first.');
    progress?.(file || 'runtime','downloading',0);
    const response=await fetch(url,{credentials:'omit',referrerPolicy:'no-referrer'});
    if(!response.ok)throw new Error('TinyASR download failed ('+response.status+')');
    const bytes=await readDownloadBytes(response,file ? ASSET_META[file][0] : 0,loaded=>progress?.(file || 'runtime','downloading',loaded));
    progress?.(file || 'runtime','verifying',bytes.length);
    if(file)await verifyGitBlob(bytes,file);
    else if(!WebAssembly.validate(bytes))throw new Error('Invalid TinyASR runtime');
    try {await cache?.put(url,new Response(bytes));}catch{/* storage quota/private mode; inference still works online */}
    return bytes;
}
const modelBytes=async(file,options)=>gzip(await cachedBytes(assetUrl(file),{...options,file}));
async function init(options) {
    const url=new URL(wasmUrl,self.location.origin).href;
    if(!runtime)runtime=await TinyASRRuntime.create(await cachedBytes(url, options));
    else if(options.prepare)await cachedBytes(url, options);
}
async function loadForLanguage(language,options) {
    const pack=modelForLanguage(language);
    if(!pack)throw new Error('This language is not available in TinyASR.');
    if(runtime.modelFile!==pack.file) {
        const model=await modelBytes(pack.file,options);
        const vad=await modelBytes('silero_vad.onnx.gz',options);
        options.progress?.(null,'initializing');
        runtime.loadModel(pack.file,model,vad);
    } else if(options.prepare) {
        await cachedBytes(assetUrl(pack.file),{...options,file:pack.file});
        await cachedBytes(assetUrl('silero_vad.onnx.gz'),{...options,file:'silero_vad.onnx.gz'});
    }
    return pack;
}
async function ensureLid(options) {
    if(!runtime.lid)runtime.loadLid(await modelBytes('tinylid.bin.gz',options));
    else if(options.prepare)await cachedBytes(assetUrl('tinylid.bin.gz'),{...options,file:'tinylid.bin.gz'});
}
// Serial messages guaranteed by client; one loaded ASR model bounds memory.
self.onmessage=async({data:m})=>{
    const {id,type,language='auto',allowDownload=false}=m;
    try {
        const packForPreparation=type==='prepare' && modelForLanguage(language==='auto'?'en':language);
        if(type==='prepare'&&!packForPreparation)throw new Error('This language is not available in TinyASR.');
        const files=packForPreparation?[packForPreparation.file,'silero_vad.onnx.gz',...(language==='auto'?['tinylid.bin.gz']:[])]:[];
        const options={allowDownload,prepare:type==='prepare',progress:packForPreparation?createPackProgress(files,ASSET_META,event=>self.postMessage({id,type:'progress',...event})):undefined};
        options.progress?.('runtime','initializing');
        await init(options);
        if(type==='prepare') {
            if(language==='auto')await ensureLid(options);
            const pack=await loadForLanguage(language==='auto'?'en':language,options);
            options.progress?.(null,'initializing');
            const cache=await cacheOpen();
            const urls=[new URL(wasmUrl,self.location.origin).href,assetUrl(pack.file),assetUrl('silero_vad.onnx.gz')];
            if(language==='auto') urls.push(assetUrl('tinylid.bin.gz'));
            const cached=!!cache && (await Promise.all(urls.map(url=>cache.match(url)))).every(Boolean);
            self.postMessage({id,type:'result',language,cached});
        } else if(type==='transcribe') {
            const pcm=m.pcm;
            if(!(pcm instanceof Float32Array) || !pcm.length || pcm.length>16000*120)throw new Error('Invalid or oversized local audio');
            let lang=language;
            if(lang==='auto') {
                await ensureLid(options);
                const detected=runtime.detect(pcm);
                if(detected.confidence<0.55 || !modelForLanguage(detected.language))throw new Error('Language not clear. Select the spoken language in Settings.');
                lang=detected.language;
            }
            const pack=await loadForLanguage(lang,options);
            const text=runtime.transcribe(pcm,pack.lang);
            self.postMessage({id,type:'result',text,language:pack.lang});
        } else throw new Error('Unknown TinyASR request');
    }catch(err){self.postMessage({id,type:'error',message:String(err?.message||'Local transcription failed').slice(0,240)});}
};
