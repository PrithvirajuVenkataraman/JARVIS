// Verifier-decider loop (GAN-style, inference-time): a small verifier
// discriminates supported vs unsupported claims against source passages,
// a repair step rewrites/drops or re-searches, and the deterministic
// decider only ships claims that pass. Blanket unverified disclaimers
// are replaced by repair, then by dropping the specific unsupported
// claim with a narrow note.
export async function runVerifierDeciderLoop({
    text = '', message = '', sources = [],
    decide, verifyAndRepair = null, research = null, maxRounds = 2
} = {}) {
    let currentText = String(text || '');
    let currentSources = Array.isArray(sources) ? [...sources] : [];
    let decision = decide(currentText, { message, sources: currentSources });
    if (decision.ok) return { ...decision, text: decision.text ?? currentText, sources: currentSources, rounds: 0, repaired: false, researched: false, claims: [] };
    let claims = [];
    let researched = false;
    for (let round = 1; round <= Math.max(1, Math.min(2, maxRounds)); round += 1) {
        if (verifyAndRepair) {
            try {
                const verdict = await verifyAndRepair({
                    text: currentText, message, sources: currentSources,
                    reasons: decision.reasons || [], round
                });
                if (Array.isArray(verdict?.claims)) claims = verdict.claims.slice(0, 24);
                const corrected = String(verdict?.correctedResponse || '').trim();
                if (corrected && corrected !== currentText) {
                    const repairedDecision = decide(corrected, { message, sources: currentSources });
                    if (repairedDecision.ok) {
                        return { ...repairedDecision, text: repairedDecision.text ?? corrected, sources: currentSources, rounds: round, repaired: true, researched, claims };
                    }
                    currentText = corrected;
                    decision = repairedDecision;
                }
            } catch { /* verifier failure falls through to decider */ }
        }
        if (research && round < Math.max(1, Math.min(2, maxRounds))) {
            try {
                const extra = await research({ message, reasons: decision.reasons || [], sources: currentSources });
                const extraSources = (Array.isArray(extra) ? extra : extra?.sources || []).filter(Boolean);
                if (extraSources.length) {
                    const offset = currentSources.reduce((max, s) => Math.max(max, Number(s.id ?? s.sourceId) || 0), 0);
                    currentSources = [...currentSources, ...extraSources.map((s, i) => ({ ...s, id: offset + i + 1 }))];
                    researched = true;
                    decision = decide(currentText, { message, sources: currentSources });
                    if (decision.ok) return { ...decision, text: decision.text ?? currentText, sources: currentSources, rounds: round, repaired: false, researched, claims };
                }
            } catch { /* re-search failure falls through to decider */ }
        }
    }
    const finalDecision = decide(currentText, { message, sources: currentSources });
    return { ...finalDecision, sources: currentSources, rounds: Math.max(1, Math.min(2, maxRounds)), repaired: false, researched, claims };
}
