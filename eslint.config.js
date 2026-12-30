import js from '@eslint/js';
import globals from 'globals';
export default [
    { ignores: ['dist/**', 'scratch/**', 'node_modules/**', 'app/legacy-runtime.js', 'app/features/**', 'katex.min.js'] },
    {
        files: ['api/**/*.js', 'app/**/*.js', 'app/**/*.mjs', 'vite.config.js'],
        languageOptions: { globals: { ...globals.browser, ...globals.worker, ...globals.node }, ecmaVersion: 'latest', sourceType: 'module' },
        rules: {
            'no-const-assign': 'error',
            'no-dupe-args': 'error',
            'no-dupe-keys': 'error',
            'no-func-assign': 'error',
            'no-import-assign': 'error',
            'no-redeclare': 'error',
            'no-undef': 'error',
            'no-unreachable': 'error',
            'no-unused-vars': ['error', { argsIgnorePattern: '^_|^event$', caughtErrors: 'none', ignoreRestSiblings: true }]
        }
    },
    {
        files: ['app/integrations/*.js', 'api/_lib/integration-*.js', 'app/{response-stream,response-quality,reply-style,quality-policy,quality-runtime,math-renderer,markdown-renderer,mermaid-diagrams,share-links,model-capabilities,trusted-ui,security-policy,static-ui-actions,code-sandbox,main,person-photos,person-photo-query,image-decoder,image-decoder-core,image-decoder-worker,code-runner,markup-security,capabilities,stream-renderer,persistence-controller,performance-metrics,dialog-controller,composer-controller,composer-tools-controller,slash-command-controller,file-format,lazy-features,permission-controller,location-controller,paste-controller,settings-controller,request-preferences,request-payload,context-retrieval,context-source-cache,context-document-worker,local-vision-engine,vision-worker,text-chunks,text-safety,arithmetic,python-wasm-runner,document-cache,document-rag,interaction-state,converse-vad-worklet,converse-audio-pipeline,converse-audio-session,converse-controller}.js', 'api/_lib/{quality-evaluation,quota-store,token-budget,provider-transport,provider-failure,public-web-url,person-photos,person-profile,security,request-lifecycle,arithmetic,answer-preferences,answer-visibility,model-failure,factual-answer,llama-parse}.js', 'vite.config.js'],
        languageOptions: { globals: { ...globals.browser, ...globals.worker, ...globals.node }, ecmaVersion: 'latest', sourceType: 'module' },
        rules: { ...js.configs.recommended.rules, 'no-unused-vars': ['error', { argsIgnorePattern: '^_|^event$', caughtErrors: 'none', ignoreRestSiblings: true }] }
    }
];
