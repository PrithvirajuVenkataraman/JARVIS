import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { TINYASR_REVISION, ASSET_META, modelForLanguage, assetUrl } from '../app/tinyasr-models.js';
import { TinyASRRuntime, joinTinyWords } from '../app/tinyasr-runtime.js';
import { getSpeechRecognitionPreferences, setSpeechRecognitionPreference, shouldUseRecorderForDictation, cloudSpeechLanguage, decodeLocalWav, tryLocalSpeech } from '../app/tinyasr-client.js';

const storage = (initial={}) => {let value=JSON.stringify(initial);return {getItem:()=>value,setItem:(_key,v)=>{value=v;}};};
const prefs = (mode,prepared=false,language='en')=>({mode,prepared,language,configured:true});
test('speech defaults preserve existing native/Whisper workflow and preferences persist',()=>{
    const s=storage();
    assert.deepEqual(getSpeechRecognitionPreferences(s),{mode:'auto',language:'auto',configured:false,prepared:false,preparedLanguages:[]});
    assert.equal(shouldUseRecorderForDictation(getSpeechRecognitionPreferences(s)),false);
    assert.equal(setSpeechRecognitionPreference('mode','local',s).mode,'local');
    assert.equal(setSpeechRecognitionPreference('language','ta',s).language,'ta');
    assert.equal(setSpeechRecognitionPreference('mode','invalid',s).mode,'local');
    assert.equal(shouldUseRecorderForDictation(getSpeechRecognitionPreferences(s)),true);
    assert.equal(shouldUseRecorderForDictation(prefs('whisper')),true);
    assert.equal(shouldUseRecorderForDictation(prefs('browser')),false);
    assert.equal(shouldUseRecorderForDictation(prefs('auto',true)),true);
    assert.equal(getSpeechRecognitionPreferences(storage({mode:'auto',language:'en',prepared:{en:true},preparedRevision:'old'})).prepared,false);
    assert.equal(getSpeechRecognitionPreferences(storage({mode:'auto',language:'en',prepared:{en:true},preparedRevision:TINYASR_REVISION})).prepared,true);
});
test('pinned model mapping covers English, Tamil, Hindi, Telugu and script variants',()=>{
    for(const [lang,file] of [['en-US','en-ru-uk'],['ta','ta-te-kn-ml'],['te','ta-te-kn-ml'],['hi','hi-mr-ur'],['zh-TW','zh']]){
        const pack=modelForLanguage(lang);
        assert.equal(pack.file,file+'.tzf.gz');
        assert.ok(ASSET_META[pack.file][0]>1e6);
        assert.ok(assetUrl(pack.file).includes(TINYASR_REVISION));
    }
    assert.equal(modelForLanguage('zh-TW').lang,'zh-Hant');
    assert.equal(modelForLanguage('xxx'),null);
    assert.throws(()=>assetUrl('unknown'));
    assert.equal(cloudSpeechLanguage(prefs('whisper',false,'ta')),'ta');
    assert.equal(cloudSpeechLanguage(prefs('whisper',false,'auto')),'');
    assert.equal(cloudSpeechLanguage({configured:false}),'en-US');
});
test('strict local mode cannot fall through on success, empty speech, timeout or failure',async()=>{
    let invoked=0;
    const transcribe=async(_blob,options)=>{invoked++;assert.equal(options.allowDownload,true);return {text:' local result ',language:'en'};};
    const result=await tryLocalSpeech({}, {prefs:prefs('local'),transcribe});
    assert.equal(result.engine,'tinyasr');assert.equal(result.text,'local result');
    assert.equal(invoked,1);
    assert.equal((await tryLocalSpeech({}, {prefs:prefs('local'),transcribe:async()=>({text:''})})).ok,true);
    assert.equal((await tryLocalSpeech({}, {prefs:prefs('local'),transcribe:async()=>{throw Error('unavailable');}})).code,'local_stt_unavailable');
    const expired=await tryLocalSpeech({}, {prefs:prefs('local'),transcribe:()=>new Promise(()=>{}),timeoutMs:15});
    assert.equal(expired.code,'local_stt_unavailable');
});
test('auto prefers a prepared local pack, permits fallback, never downloads models during speech',async()=>{
    let calls=0;
    const transcribe=async(_blob,o)=>{calls++;assert.equal(o.allowDownload,false);return {text:'hi'};};
    for(const p of [prefs('browser'),prefs('whisper'),prefs('auto')])assert.equal(await tryLocalSpeech({}, {prefs:p,transcribe}),null);
    assert.equal(calls,0);
    assert.equal((await tryLocalSpeech({}, {prefs:prefs('auto',true),transcribe})).text,'hi');
    assert.equal(calls,1);
    assert.equal(await tryLocalSpeech({}, {prefs:prefs('auto',true),transcribe:async()=>{throw Error('unavailable');}}),null);
    assert.equal(await tryLocalSpeech({}, {prefs:prefs('auto',true),transcribe:async()=>({text:''})}),null);
});
test('cancellation cannot resume a cloud fallback',async()=>{
    for(const mode of ['local','auto']){
        const c=new AbortController();
        const result=tryLocalSpeech({}, {prefs:prefs(mode,true),signal:c.signal,transcribe:()=>new Promise(()=>{})});
        c.abort();
        assert.equal((await result).aborted,true);
    }
});
test('Converse PCM WAV can be decoded without AudioContext',()=>{
    const b=Buffer.alloc(50);
    b.write('RIFF');b.writeUInt32LE(42,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(16000,24);b.writeUInt32LE(32000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(6,40);b.writeInt16LE(-32768,44);b.writeInt16LE(0,46);b.writeInt16LE(16384,48);
    assert.deepEqual([...decodeLocalWav(b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength))],[-1,0,0.5]);
    assert.equal(decodeLocalWav(new ArrayBuffer(8)),null);
});
test('real pinned WASM binary instantiates with the expected ABI',async()=>{
    const wasm=await readFile(new URL('../app/vendor/tinyasr/tinyasr.wasm',import.meta.url));
    const hash=createHash('sha1').update('blob '+wasm.length+'\0').update(wasm).digest('hex');
    assert.equal(hash,'6c9551ff018670cd817e98622a7c37583d1b3834');
    const runtime=await TinyASRRuntime.create(wasm);
    for(const name of ['tinyasr_load','tinyasr_file_new','tinyasr_file_push','tinyasr_file_finish','tinyasr_file_next','tinyasr_file_free','tinylid_load','tinylid_predict','tinylid_num_languages','tinylid_language'])assert.equal(typeof runtime.x[name],'function');
    const p=runtime.put(new Uint8Array([1,2,3]));assert.deepEqual([...runtime.bytes().subarray(p[0],p[0]+3)],[1,2,3]);runtime.free(p);runtime.dispose();
    assert.equal(joinTinyWords([{text:'Hello'},{text:',' ,join:true},{text:'world'}]),'Hello, world');
});

test('speech pack progress counts actual streamed bytes and cached assets; rejects incomplete downloads', async () => {
    const { readDownloadBytes, createPackProgress } = await import('../app/tinyasr-download.js');
    const events = [];
    const progress = createPackProgress(['model','vad'], { model: [4], vad: [2] }, event => events.push(event));
    progress('vad', 'cached', 2);
    const response = new Response(new ReadableStream({ start(controller) {
        controller.enqueue(Uint8Array.of(1,2)); controller.enqueue(Uint8Array.of(3,4)); controller.close();
    } }));
    const bytes = await readDownloadBytes(response, 4, n => progress('model', 'downloading', n));
    assert.deepEqual([...bytes], [1,2,3,4]);
    assert.deepEqual(events.map(event => [event.loadedBytes,event.totalBytes]), [[2,6],[4,6],[6,6]]);
    await assert.rejects(readDownloadBytes(new Response(Uint8Array.of(1)), 2), /Incomplete/);
    await assert.rejects(readDownloadBytes(new Response(Uint8Array.of(1,2,3)), 2), /Unexpected/);
});
