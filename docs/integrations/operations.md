# JARVIS free integration operations

## Current inventory (31 December 2026)

151 enabled external providers (142 public APIs and 9 remote MCP servers, including two legacy servers). The registry also contains one enabled local utility and 11 disabled candidates. There are 11 server tools. See the [MCP catalog](../../MCP.md) and [runtime provider inventory](provider-inventory.md) for use cases, data scope and current status. No paid services or credentials are required for the enabled registry operations. Production reachability and uptime are distinct from development validation.

## Historical initial release snapshot

The following release counts and coverage table record the original expansion, before the regional and consolidated rollouts. They are preserved as historical evidence, not the current inventory.

The release enables 55 external providers through the existing MCP executor and live research engine. Seven use remote MCP and 48 use public APIs. The music utility works locally in the browser and through the existing server tool. All enabled operations are anonymous reads. The release provisions no credentials, subscriptions, model services, storage, or additional hosting.

| Scope | Coverage |
| --- | --- |
| Global | 42 global providers across academic research, health metadata, software documentation, economics, astronomy, media, education and public information |
| India | Three country-specific providers cover MoSPI statistics, Indian postal lookup and IFSC branch metadata |
| Tamil Nadu | Six providers have Tamil Nadu or Tamil-language coverage, including the three India-wide sources and Tamil Wikimedia projects. MoSPI supplies state-specific data. |
| Other countries | Ten regional providers cover areas including Canada, France, Germany, the United Kingdom, the United States, Singapore and European statistics |
| Local music | Chords, intervals, scales, modes, progressions, key estimates, pitch, metronome timing, swaras, tala and numbered Melakarta scales |
| Media | Music catalog links, open audio metadata, licensed Commons video discovery, PeerTube search and click-to-load YouTube and Vimeo players |

At the initial release there were nine enabled remote MCP servers including the two legacy servers, eleven advertised server tools and eight browser tools. Fourteen tool names are unique across the server and browser. The baseline 13 live source profiles and seven latest feeds are counted separately. Ownership and documented rate limits remain with each provider.

The [provider inventory](provider-inventory.md) lists every reviewed runtime candidate. The [architecture audit](architecture-audit.md) covers existing search, model routing, quota coordination, storage, location, voice, files and deployment. The [candidate inventory](candidate-inventory.json) records proposed labels, aliases, reasons, and validation evidence. The [discovery index](research-discovery-index.json) records leads for later review. Discovery alone cannot activate a provider.

## Routing and privacy

The tool planner ranks candidates with its BM25 index, lexical matching, and a bounded shortlist. It uses places named in the query first, then relevant conversation references, the preferred region entered in Settings, and the country and state detected after Location permission for regional lookups. The automatic setting sends country and state names for tool selection. Nearby lookups can use device coordinates when allowed. Tamil and Tanglish are language signals. Country-specific providers must cover the requested geography. MoSPI, IMF and World Bank results retain geographic identity, units and observation dates. A national IIP figure cannot stand in for a Tamil Nadu figure. Compare countries with a shared period when one is specified.

Live research runs a selected adapter alongside ordinary search within its existing budget. It checks normalized sources for relevance and passage support. MCP sessions initialize lazily. The public request helper enforces DNS and HTTPS checks, response limits, timeouts and cancellation. Untrusted tool results stay outside routing permissions. Provider pacing and circuit breaking use existing infrastructure. If Redis is unavailable, coordination is scoped to the instance and upstream quotas continue to apply. Diagnostics display provider health and counts without prompts or secrets.

New public queries contain only the current sanitized query or fixed dataset filters. Location-dependent services use only the location inputs allowed for their operation. Web Search Off skips external adapters on ordinary turns. A direct request to search the web activates retrieval for that turn and preserves the saved mode. Local music calculations remain available. Retrieved records retain their source attribution and applicable license metadata.

## Regional and media use

MoSPI supports combined general CPI and inflation in the 2012 and 2024 base series, All India general monthly IIP in the 2022-23 base series, and Tamil Nadu annual GSDP in the 2011-12 base series. Request an explicit month and year for CPI or IIP. Use a fiscal year such as 2023-24 for GSDP. The adapter validates geography and reports current and constant prices as separate figures. Other periods, indicators and official Tamil Nadu state publications remain available through the existing live search.

The music workbench can play original equal-tempered tones, count a bounded beat cycle, or inspect files selected locally. It accepts format 0 and 1 Standard MIDI, uncompressed score-partwise MusicXML without DTDs, and mono or stereo 16-bit PCM WAV, each up to 5 MB. It shows pitch previews, tempo and meter when supplied by the score or MIDI, or a waveform and approximate initial pitch for WAV. Playback requires a click, stops on tab hide and yields to active voice capture. The source file stays on the device. This is a pitch preview and basic file inspection workflow. Full engraving, compressed audio, polyphonic transcription and recording-based raga recognition remain outside the supported scope.

iTunes results contain metadata and Apple Music links. Promotional audio is omitted. Licensed Commons video references cite the file page, creator and declared license. PeerTube results retain the reported license when available. For valid YouTube and Vimeo links, a trusted click opens a fixed player origin. The original link remains available if embedding is restricted. Local Melakarta calculations explain scale structure and do not identify ragas from a scale.

## Validation and deployment

Run `npm run test:integrations`, `npm run check`, `npm run build` and `npm run test:browser`. The [expansion report](expansion-validation.json) records application calls with public sample queries, output counts, citation hosts and observed network latency. The [selection benchmark](selection-benchmark.json) records warm local selection timings. [Initial MCP discovery](mcp-discovery-validation.json), [initial provider operations](adapter-validation.json) and [regional validation](regional-api-validation.json) describe the earlier rollout. These development measurements exclude production network and cold-start variability.

The existing Vercel production integration deploys `main`. Smoke checks cover the home page, `/api/diagnostics`, `tools/list`, offline `music_theory`, Tamil Nadu CPI and a World Bank comparison. Use `JARVIS_INTEGRATIONS_ENABLED=false` to suspend new external providers on redeploy. The existing tools, research engine and local music remain available. Revert the release commits for a complete rollback.

## Initial release exclusions (historical)

These reasons describe the initial validation pass. Later validation re-enabled Europe PMC, UK flood monitoring and MET Norway; consult the current inventory for all activation decisions.

- **Access and licensing.** openFDA documents API key access. Twelveswaras and some WHO data have noncommercial terms. AniList terms are revenue-dependent. TheMealDB's key 1 is for development and educational use. JPL requires deployment conditions that have not been established. Dunya recording access and rights vary by item. MusicBrainz separates noncommercial free API access from commercial access.
- **Operation or citation failures.** Europe PMC, UK flood monitoring and SEC filing search did not yield usable results within validation conditions. deps.dev exceeded the response limit for the tested package. The Svelte MCP sample lacked an attributable section URL. MET Norway did not pass the supported geographic lookup. Federal Register already exists in live search.
- **Further coverage.** Additional official Tamil Nadu department feeds, regional transportation, provider-specific accounts, full audio analysis, full score engraving and other catalogue candidates remain in the inventory. They require reviewed terms and representative execution before activation. The request's long-term target is tracked as an inventory, with enabled integrations counted from working operations.
