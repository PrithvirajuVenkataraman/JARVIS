import { applyApiSecurity, getGateStatus, getSealedSecretsPublicKey, isPersistentByokConfigured } from './_lib/security.js';
import { getCostControls } from './_lib/cost-controls.js';
import { tokenBudgetManager } from './_lib/token-budget.js';
import { isTelemetryExporterConfigured } from './_lib/telemetry-exporter.js';
import handleFeedback from './_lib/feedback-handler.js';
import qualityEvaluation, { qualityEvaluatorConfigured } from './_lib/quality-evaluation.js';
import faviconHandler from './_lib/favicon.js';
import extractUrlHandler from './_lib/crawl4ai-client.js';
import currentFactsHandler from './_lib/current-facts.js';
import marketsHandler from './_lib/markets.js';
import rankTextsHandler from './_lib/rank-texts.js';
import verifyHandler from './_lib/verify.js';
import { resolveRequestPath } from './_lib/api-router.js';
import { getDistributedCacheStatus } from './_lib/distributed-cache.js';
import { getUnifiedIntegrationInventory } from './_lib/integration-inventory.js';

function hasEnv(name) {
    return String(process.env[name] || '').trim().length > 0;
}

// Retrieval toggles default to enabled when unset; only an explicit
// false/0/no/off disables them (matching api/search.js gating).
function isRetrievalEnabled(name) {
    return !['0', 'false', 'no', 'off'].includes(String(process.env[name] || '').trim().toLowerCase());
}

function isPublicFactSearchEnabled() {
    const flag = String(process.env.JARVIS_PUBLIC_FACT_SEARCH || '').trim().toLowerCase();
    if (['0', 'false', 'no', 'off'].includes(flag)) return false;
    return true;
}

export function buildDiagnosticsStatus(access = getGateStatus(null, 'admin')) {
  // Full diagnostics are an admin surface. The app itself is public and
  // needs no token; JARVIS_ACCESS_TOKEN is deprecated and ignored.
  const accessStatus = {
    public: true,
    adminConfigured: Boolean(access?.configured),
    adminAuthenticated: Boolean(access?.authenticated)
  };
  const inventory = getUnifiedIntegrationInventory();
  const costControls = getCostControls();
  const groqConfigured = ['GROQ_API_KEY', 'GROQ_KEY', 'GROQ_API_KEYS', 'GROQ_API_KEY_SECONDARY', 'GROQ_API_KEY_FALLBACK'].some(hasEnv);
  const geminiConfigured = ['GEMINI_API_KEY', 'GOOGLE_API_KEY'].some(hasEnv);
  const chat = groqConfigured || geminiConfigured;
  const byok = isPersistentByokConfigured();
  const liveSearch = isRetrievalEnabled('LIVE_RETRIEVAL_ENABLED') && isRetrievalEnabled('WEB_SEARCH_ENABLED');
  const publicFactSearchEnabled = isPublicFactSearchEnabled();
  const capability = (available, reasonCode) => ({ available, configured: available, state: available ? 'unverified' : 'disabled', reasonCode: available ? 'available' : reasonCode });
    return {
        access: accessStatus,
        tokenBudget: tokenBudgetManager.status(),
        qualityEvaluation: { available: qualityEvaluatorConfigured() },
        capabilities: {
            chat: capability(chat, 'provider_not_configured'),
            search: capability(liveSearch || publicFactSearchEnabled, 'retrieval_disabled'),
            vision: capability(chat, 'provider_not_configured'),
            byok: capability(byok, 'persistent_keypair_required')
        },
        model: {
            groqConfigured,
            geminiConfigured,
            byokSupported: byok,
            byokPublicKey: getSealedSecretsPublicKey()
        },
        streaming: {
            available: true
        },
        vision: {
            configured: hasEnv('GEMINI_API_KEY') || hasEnv('GOOGLE_API_KEY') || hasEnv('GROQ_API_KEY') || hasEnv('GROQ_KEY')
        },
        tts: {
            enabled: !['0', 'false', 'no', 'off'].includes(String(process.env.JARVIS_NEURAL_TTS || '').trim().toLowerCase()),
            configured: groqConfigured || geminiConfigured,
            groqConfigured,
            geminiConfigured
        },
        retrieval: {
            researchPipeline: 'evidence-driven-v2',
            answerPolicy: 'passage-supported-v3',
            maxAnswerProviderAttempts: 2,
            emptyEvidenceModelFallback: true,
            researchDeadlineMs: 45000,
            answerStatuses: ['complete', 'partial', 'unavailable', 'clarification'],
            freeSearchProvidersOnly: true,
            liveSearchEnabled: isRetrievalEnabled('LIVE_RETRIEVAL_ENABLED') && isRetrievalEnabled('WEB_SEARCH_ENABLED'),
            publicFactSearchEnabled: isPublicFactSearchEnabled(),
            exaConfigured: hasEnv('EXA_API_KEY') || hasEnv('EXA_KEY'),
            tavilyConfigured: hasEnv('TAVILY_API_KEY'),
            googleGroundingAvailable: process.env.SEARCH_GEMINI_GROUNDING_FREE_ALLOWANCE === 'true' && (hasEnv('GEMINI_API_KEY') || hasEnv('GOOGLE_API_KEY')),
            serperConfigured: hasEnv('SERPER_API_KEY') || hasEnv('SERPER_KEY'),
            jinaConfigured: hasEnv('JINA_API_KEY'),
            tinyfishConfigured: hasEnv('TINYFISH_API_KEY'),
            blueskyConfigured: hasEnv('BSKY_IDENTIFIER') && hasEnv('BSKY_APP_PASSWORD'),
            tmdbConfigured: hasEnv('TMDB_API_KEY'),
            nvidiaConfigured: hasEnv('NVIDIA_API_KEY') || hasEnv('NVIDIA_NIM_API_KEY'),
            crawl4aiConfigured: hasEnv('CRAWL4AI_URL') || hasEnv('CRAWL4AI_ENDPOINT')
            ,crawl4aiEgressVerified: process.env.CRAWL4AI_PUBLIC_EGRESS_VERIFIED === 'true'
        },
        compliance: {
            dlpEnabled: process.env.DLP_ENABLED !== 'false',
            policyMode: process.env.DLP_POLICY_MODE === 'enforced' ? 'enforced' : 'personal',
            telemetryExportEnabled: process.env.TELEMETRY_EXPORT_ENABLED !== 'false',
            exporterConfigured: isTelemetryExporterConfigured(),
            feedbackEnabled: process.env.FEEDBACK_ENABLED !== 'false'
        },
        cache: getDistributedCacheStatus(),
        integrations: {
            enabled: process.env.JARVIS_INTEGRATIONS_ENABLED !== 'false',
            counts: inventory.counts,
            countryCoverage: inventory.countryCoverage,
            providers: inventory.integrations.map(({ id, enabled, health }) => ({ id, enabled, health }))
        },
        costControls
    };
}

/**
 * Public-safe diagnostics subset the app needs without any token:
 * capability availability, BYOK public key (public by design) and
 * retrieval on/off flags. No provider inventory, cost, cache or budget
 * detail — that stays in the admin-only full payload.
 */
export function buildPublicDiagnosticsStatus() {
    const full = buildDiagnosticsStatus(getGateStatus(null, 'admin'));
    return {
        access: full.access,
        capabilities: full.capabilities,
        streaming: full.streaming,
        model: {
            byokSupported: full.model.byokSupported,
            byokPublicKey: full.model.byokPublicKey
        },
        retrieval: {
            liveSearchEnabled: full.retrieval.liveSearchEnabled,
            publicFactSearchEnabled: full.retrieval.publicFactSearchEnabled,
            googleGroundingAvailable: full.retrieval.googleGroundingAvailable
        },
        compliance: full.compliance
    };
}

export default async function handler(req, res) {
    const matchedPath = String(req?.headers?.['x-matched-path'] || req?.headers?.['x-original-uri'] || '').trim();
    const reqPath = resolveRequestPath(req);
    const routeParam = String(req?.query?.__route || '').trim().toLowerCase();
    if (routeParam === 'quality-evaluation' || new URL(req.url || '/', 'https://jarvis.local').searchParams.get('__route') === 'quality-evaluation') return qualityEvaluation(req, res);

    if (routeParam === 'favicon' || reqPath === '/api/favicon' || matchedPath === '/api/favicon' || reqPath === '/favicons' || reqPath === '/favicon' || req.url?.includes('favicon')) {
        return faviconHandler(req, res);
    }
    if (routeParam === 'extract-url' || reqPath === '/api/extract-url' || matchedPath === '/api/extract-url' || req.url?.includes('extract-url')) {
        return extractUrlHandler(req, res);
    }
    if (routeParam === 'current-facts' || reqPath === '/api/current-facts' || matchedPath === '/api/current-facts' || req.url?.includes('current-facts')) {
        return currentFactsHandler(req, res);
    }
    if (routeParam === 'markets' || reqPath === '/api/markets' || matchedPath === '/api/markets' || req.url?.includes('markets')) {
        return marketsHandler(req, res);
    }
    if (routeParam === 'rank-texts' || reqPath === '/api/rank-texts' || matchedPath === '/api/rank-texts' || req.url?.includes('rank-texts')) {
        return rankTextsHandler(req, res);
    }
    if (routeParam === 'verify' || reqPath === '/api/verify' || matchedPath === '/api/verify' || req.url?.includes('verify')) {
        return verifyHandler(req, res);
    }
    const isFeedback = (
        reqPath === '/api/feedback' ||
        matchedPath === '/api/feedback' ||
        routeParam === 'feedback' ||
        req.url?.includes('__route=feedback') ||
        req.url?.includes('feedback') ||
        req.body?.score !== undefined
    );
    if (isFeedback) {
        return handleFeedback(req, res);
    }

    const security = applyApiSecurity(req, res, {
        methods: ['GET', 'POST', 'OPTIONS'],
        // routeKey (not rateLimit.key) names the rate-limit bucket; the old
        // spelling silently shared the generic 'api' bucket.
        routeKey: 'diagnostics',
        rateLimit: { max: 40 },
        // Never blocks: full diagnostics only for an authenticated admin
        // (JARVIS_ADMIN_TOKEN); everyone else gets health + the public
        // capability subset the app needs. No token is needed to use JARVIS.
        gate: 'admin-report'
    });
    if (security.handled) return;

    const access = security.access || getGateStatus(req, 'admin');
    const publicAccess = {
        public: true,
        adminConfigured: Boolean(access.configured),
        adminAuthenticated: Boolean(access.authenticated)
    };
    try {
        return res.status(200).json({
            ok: true,
            health: 'ok',
            access: publicAccess,
            diagnostics: access.authenticated
                ? buildDiagnosticsStatus(access)
                : buildPublicDiagnosticsStatus()
        });
    } catch (err) {
        // Public surface: never echo raw internal error text (paths,
        // provider detail) to unauthenticated callers.
        console.error('[diagnostics]', err?.code || err?.name || 'diagnostics_error');
        return res.status(500).json({
            ok: false,
            error: { code: 'diagnostics_error', message: 'Failed to inspect diagnostics.' }
        });
    }
}
