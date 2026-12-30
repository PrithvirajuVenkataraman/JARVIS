import {TINYASR_REVISION, modelForLanguage, tinyASRLanguageOptions} from './tinyasr-models.js';

const KEY='jarvis_stt_prefs_v1';
const MODES=['auto','local','whisper','browser'];
const LANGS=tinyASRLanguageOptions();
function storageOrNull() {try{return globalThis.localStorage||null;}catch{return null;}}
function read(storage=storageOrNull()) {try{return JSON.parse(storage?.getItem(KEY)||'{}')||{};}catch{return {};}}
export function getSpeechRecognitionPreferences(storage=storageOrNull()) {
    const p=read(storage);
    const mode=MODES.includes(p.mode)?p.mode:'auto';
    const language=LANGS.includes(p.language)?p.language:'auto';
    const prepared=p.preparedRevision===TINYASR_REVISION?LANGS.filter(l=>p.prepared?.[l]===true):[];
    return {mode,language,configured:MODES.includes(p.mode)||LANGS.includes(p.language),prepared:prepared.includes(language),preparedLanguages:prepared};
}
export function setSpeechRecognitionPreference(name,value,storage=storageOrNull()) {
    const p=read(storage);
    if(name==='mode'&&MODES.includes(value))p.mode=value;
    else if(name==='language'&&LANGS.includes(value))p.language=value;
    else return getSpeechRecognitionPreferences(storage);
    try{storage?.setItem(KEY,JSON.stringify(p));}catch{}
    return getSpeechRecognitionPreferences(storage);
}
function rememberPrepared(language,cached,storage=storageOrNull()) {
    const p=read(storage);
    const prepared=Object.fromEntries((p.preparedRevision===TINYASR_REVISION?LANGS.filter(l=>p.prepared?.[l]===true):[]).map(l=>[l,true]));
    prepared[language]=cached===true;
    try{storage?.setItem(KEY,JSON.stringify({...p,prepared,preparedRevision:TINYASR_REVISION}));}catch{}
}
export function getSpeechRecognitionLanguages() {
    let display;
    try{display=new Intl.DisplayNames(['en'],{type:'language'});}catch{}
    return LANGS.map(code=>({code,label:code==='auto'?'Auto-detect':display?.of(code)||code}));
}
export function cloudSpeechLanguage(prefs, fallback='en-US') {
    if (!prefs?.configured) return fallback;
    // Empty language lets Groq detect the spoken language itself.
    return prefs.language==='auto'?'':(modelForLanguage(prefs.language)?prefs.language:fallback);
}
export function shouldUseRecorderForDictation(prefs=getSpeechRecognitionPreferences()) {
    return prefs.mode==='local'||prefs.mode==='whisper'||(prefs.mode==='auto'&&prefs.prepared);
}
export function supportsTinyASR() {
    return typeof Worker==='function'&&typeof WebAssembly==='object'&&typeof DecompressionStream==='function'&&typeof globalThis.crypto?.subtle==='object';
}
function abortError(){return new DOMException('Local transcription cancelled','AbortError');}
function checkAbort(signal){if(signal?.aborted)throw abortError();}
function raceAbort(promise,signal){
    if(!signal)return promise;
    if(signal.aborted)return Promise.reject(abortError());
    return new Promise((resolve,reject)=>{
        const abort=()=>reject(abortError());
        signal.addEventListener('abort',abort,{once:true});
        Promise.resolve(promise).then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));
    });
}
let worker=null, nextId=0, tail=Promise.resolve();
function destroyWorker(){worker?.terminate();worker=null;}
function workerRequest(message,{signal,timeoutMs=15000,onProgress}={}){
    const run=()=>new Promise((resolve,reject)=>{
        if(signal?.aborted){reject(abortError());return;}
        let done=false, active;
        try{active=worker||=new Worker(new URL('./tinyasr-worker.js',import.meta.url),{type:'module'});}catch(err){reject(err);return;}
        const id=++nextId;
        const finish=(error,value,reset=false)=>{
            if(done)return;done=true;
            clearTimeout(timer);signal?.removeEventListener('abort',abort);
            active.removeEventListener('message',receive);active.removeEventListener('error',onError);active.removeEventListener('messageerror',onError);
            if(reset&&worker===active)destroyWorker();
            if(error)reject(error);else resolve(value);
        };
        const abort=()=>finish(abortError(),undefined,true);
        const onError=()=>finish(new Error('TinyASR worker unavailable'),undefined,true);
        const receive=event=>{
            const data=event.data;if(data?.id!==id)return;
            if(data.type==='progress'){try{onProgress?.(data.asset);}catch{}return;}
            if(data.type==='result')finish(null,data);
            else if(data.type==='error')finish(new Error(data.message),undefined,true);
        };
        const timer=setTimeout(()=>finish(new Error('TinyASR timed out. Prepare the language pack in Settings.'),undefined,true),timeoutMs);
        active.addEventListener('message',receive);active.addEventListener('error',onError);active.addEventListener('messageerror',onError);
        signal?.addEventListener('abort',abort,{once:true});
        try{active.postMessage({...message,id},message.pcm?[message.pcm.buffer]:[]);}catch(err){finish(err,undefined,true);}
    });
    const task=tail.then(run,run);
    tail=task.catch(()=>{});
    return raceAbort(task,signal);
}
export async function prepareTinyASR(language=getSpeechRecognitionPreferences().language,{onProgress,signal}={}) {
    if(!LANGS.includes(language)||!supportsTinyASR())throw new Error('TinyASR is not supported on this browser.');
    const result=await workerRequest({type:'prepare',language,allowDownload:true},{signal,timeoutMs:180000,onProgress});
    rememberPrepared(language,result.cached);
    return result;
}
// Converse sends 16 kHz mono PCM16 WAV. Parse that direct format without
// starting an AudioContext or re-encoding the bytes.
export function decodeLocalWav(buffer) {
    const v=new DataView(buffer);
    const str=(pos,n)=>String.fromCharCode(...new Uint8Array(buffer,pos,n));
    if(v.byteLength<44||str(0,4)!=='RIFF'||str(8,4)!=='WAVE')return null;
    let format, data;
    for(let pos=12;pos+8<=v.byteLength;) {
        const name=str(pos,4),size=v.getUint32(pos+4,true),start=pos+8;
        if(start+size>v.byteLength)return null;
        if(name==='fmt '&&size>=16)format={type:v.getUint16(start,true),channels:v.getUint16(start+2,true),rate:v.getUint32(start+4,true),bits:v.getUint16(start+14,true)};
        if(name==='data')data={start,size};
        pos=start+size+(size%2);
    }
    if(!format||!data||format.type!==1||format.channels!==1||format.rate!==16000||format.bits!==16||!data.size||data.size%2)return null;
    if(data.size/2>16000*120)throw new Error('Local recording is too long');
    const pcm=new Float32Array(data.size/2);
    for(let i=0;i<pcm.length;i++)pcm[i]=v.getInt16(data.start+i*2,true)/32768;
    return pcm;
}
export async function decodeLocalAudio(blob,signal) {
    if(!blob||blob.size>8*1024*1024)throw new Error('Local recording is too large');
    checkAbort(signal);
    const buffer=await blob.arrayBuffer();checkAbort(signal);
    const wav=decodeLocalWav(buffer);if(wav)return wav;
    const Audio=globalThis.AudioContext||globalThis.webkitAudioContext;
    const Offline=globalThis.OfflineAudioContext||globalThis.webkitOfflineAudioContext;
    if(!Audio||!Offline)throw new Error('Local audio decoding is unavailable');
    const ctx=new Audio();
    try{
        const decoded=await ctx.decodeAudioData(buffer);checkAbort(signal);
        if(!decoded.duration||decoded.duration>120)throw new Error('Local recording is too long');
        const offline=new Offline(1,Math.ceil(decoded.duration*16000),16000);
        const source=offline.createBufferSource();source.buffer=decoded;source.connect(offline.destination);source.start();
        const audio=await offline.startRendering();checkAbort(signal);
        return audio.getChannelData(0).slice();
    }finally{try{await ctx.close();}catch{}}
}
export async function transcribeWithTinyASR(blob,{language,signal,timeoutMs=12000,allowDownload=false}={}) {
    if(!supportsTinyASR())throw new Error('TinyASR is not supported on this browser.');
    const pcm=await decodeLocalAudio(blob,signal);
    return workerRequest({type:'transcribe',language:language||'auto',pcm,allowDownload},{signal,timeoutMs});
}
// Null means the existing cloud path may continue. A selected local mode
// is fail-closed: no automatic upload of any captured audio.
export async function tryLocalSpeech(blob,{prefs=getSpeechRecognitionPreferences(),signal,timeoutMs=12000,transcribe=transcribeWithTinyASR}={}){
    const strict=prefs.mode==='local';
    const preferred= strict||(prefs.mode==='auto'&&prefs.prepared);
    if(!preferred)return null;
    if(signal?.aborted)return {ok:false,code:'cancelled',aborted:true};
    const start=performance.now(),controller=new AbortController();
    const abort=()=>controller.abort();
    signal?.addEventListener('abort',abort,{once:true});
    const timer=setTimeout(abort,timeoutMs);
    try{
        const result=await raceAbort(transcribe(blob,{language:prefs.language,signal:controller.signal,timeoutMs,allowDownload:strict}),controller.signal);
        if(signal?.aborted)return {ok:false,code:'cancelled',aborted:true};
        const text=String(result?.text||'').trim();
        if(!text) {
            if(!strict)return null;
            return {ok:true,text:'',engine:'tinyasr',latencyMs:Math.round(performance.now()-start)};
        }
        return {ok:true,text,engine:'tinyasr',latencyMs:Math.round(performance.now()-start),language:result.language};
    }catch(err){
        if(signal?.aborted)return {ok:false,code:'cancelled',aborted:true};
        if(!strict)return null;
        return {ok:false,code:'local_stt_unavailable',message:'TinyASR could not transcribe locally. Prepare the selected language pack in Settings, or choose Automatic or Groq Whisper to allow cloud transcription.'};
    }finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);}
}
