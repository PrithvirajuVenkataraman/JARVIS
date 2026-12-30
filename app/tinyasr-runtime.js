// Adapted to the published TinyASR C/WASM API (Apache-2.0).
// No network or microphone access in this adapter.
export function joinTinyWords(words) {
    let text = '';
    for (const word of words || []) {
        if (typeof word?.text !== 'string' || !word.text) continue;
        text += (text && !word.join && !/^\n/.test(word.text) && !/\s$/.test(text) ? ' ' : '') + word.text;
    }
    return text.trim();
}
export class TinyASRRuntime {
    constructor(exports) { this.x = exports; this.model = 0; this.modelFile = ''; this.lid = 0; }
    static async create(bytes) {
        const result = await WebAssembly.instantiate(bytes, {env:{now:()=>performance.now()/1000}});
        return new TinyASRRuntime(result.instance.exports);
    }
    bytes() { return new Uint8Array(this.x.memory.buffer); }
    string(ptr) {
        if (!ptr) return '';
        const mem = this.bytes();
        let end = ptr;
        while (end < mem.length && mem[end]) end++;
        return new TextDecoder().decode(mem.subarray(ptr,end));
    }
    put(bytes) {
        const ptr = this.x.tinyasr_alloc(bytes.byteLength);
        if (!ptr) throw new Error('TinyASR memory allocation failed');
        this.bytes().set(new Uint8Array(bytes.buffer ?? bytes, bytes.byteOffset ?? 0, bytes.byteLength),ptr);
        return [ptr,bytes.byteLength];
    }
    free(part) { if (part) this.x.tinyasr_dealloc(part[0],part[1]); }
    withError(fn) {
        const err = this.x.tinyasr_alloc(512);
        if (!err) throw new Error('TinyASR memory allocation failed');
        try {
            this.bytes()[err] = 0;
            const result = fn(err);
            if (!result) throw new Error(this.string(err) || 'TinyASR could not initialize');
            return result;
        } finally { this.x.tinyasr_dealloc(err,512); }
    }
    loadModel(file, model, vad) {
        if (this.model && this.modelFile === file) return;
        if (this.model) { this.x.tinyasr_free(this.model); this.model=0; this.modelFile=''; }
        let a,v;
        try {
            a=this.put(model); v=this.put(vad);
            this.model=this.withError(err=>this.x.tinyasr_load(a[0],a[1],v[0],v[1],err,512));
            this.modelFile=file;
        } finally { this.free(a); this.free(v); }
    }
    loadLid(model) {
        if (this.lid) return;
        const data=this.put(model);
        try {
            this.lid=this.x.tinylid_load(data[0],data[1]);
            if (!this.lid) throw new Error('TinyLID could not load');
        } finally { this.free(data); }
    }
    detect(pcm) {
        if(!this.lid) throw new Error('TinyLID is not ready');
        const n=this.x.tinylid_num_languages(this.lid);
        if(n<1 || n>256) throw new Error('Invalid TinyLID language count');
        let p,o;
        try {
            const input=pcm.subarray(0,30*16000);
            p=this.put(input); o=this.x.tinyasr_alloc(n*4);
            if (!o) throw new Error('TinyLID allocation failed');
            if(this.x.tinylid_predict(this.lid,p[0],input.length,16000,0,o)!==0) throw new Error('Language detection failed');
            const probs=new Float32Array(this.x.memory.buffer,o,n).slice();
            let best=0;
            for(let i=1;i<n;i++) if(probs[i]>probs[best])best=i;
            return {language:this.string(this.x.tinylid_language(this.lid,best)),confidence:probs[best]};
        } finally {this.free(p);if(o)this.x.tinyasr_dealloc(o,n*4);}
    }
    transcribe(pcm, language) {
        if(!this.model) throw new Error('TinyASR model is not ready');
        const lang=this.put(new TextEncoder().encode(language+'\0'));
        let file=0;
        const words=[];
        try {
            file=this.withError(err=>this.x.tinyasr_file_new(this.model,lang[0],1,err,512));
            const drain=()=>{for(let p;(p=this.x.tinyasr_file_next(file));){const part=JSON.parse(this.string(p));if(Array.isArray(part))words.push(...part);}};
            for(let i=0;i<pcm.length;i+=80000) {
                const audio=this.put(pcm.subarray(i,i+80000));
                try {this.x.tinyasr_file_push(file,audio[0],audio[1]/4);} finally {this.free(audio);}
                drain();
            }
            this.x.tinyasr_file_finish(file);drain();
            return joinTinyWords(words);
        } finally {if(file)this.x.tinyasr_file_free(file);this.free(lang);}
    }
    dispose() {
        if(this.model)this.x.tinyasr_free(this.model);
        if(this.lid)this.x.tinylid_free(this.lid);
        this.model=0;this.lid=0;this.modelFile='';
    }
}
