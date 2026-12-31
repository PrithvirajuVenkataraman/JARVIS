# JARVIS: Global MCP and Free API Integration Framework

This is the original requirements document, not an implementation status report. Refer to the [MCP catalog](../../MCP.md) and [regional rollout](regional-rollout.md) for current enabled providers, supported operations, data coverage and remaining gaps.

## 1. Objective

Research, design, implement, test and integrate a comprehensive MCP and public API ecosystem into the existing JARVIS application.

**Website:** https://jarvisjr.vercel.app/

**GitHub repository:** https://github.com/PrithvirajuVenkataraman/JARVIS

The objective is to transform JARVIS into a globally accessible, context-aware AI assistant that can automatically discover, select and execute relevant external tools based on user intent, geographic context, conversation history and information requirements.

Target approximately 300+ verified external integrations over time, with additional native utilities where applicable. Do not add redundant or unreliable integrations solely to achieve this target.

## 2. Mandatory zero-cost requirements

All newly integrated components must operate without additional recurring costs.

- No paid APIs.
- No mandatory paid subscriptions.
- No mandatory billing account or credit card.
- No temporary trial credits.
- No paid MCP hosting.
- No paid embedding APIs.
- No paid vector databases.
- No paid semantic routing services.
- No additional paid inference providers.
- No paid orchestration platforms.
- No mandatory user registration.
- Prefer public, keyless and open-source services.
- Permit permanent free API tiers only when they do not require billing activation or automatically incur charges.
- Comply with provider rate limits, licensing and acceptable-use requirements.
- Do not bypass authentication, access restrictions or provider quotas.

The additional recurring infrastructure and integration cost must remain ₹0.

## 3. Existing architecture assessment

Before implementation, perform a complete audit of the existing repository.

Identify and document:

- Existing remote MCP connections.
- Existing native MCP tools.
- Existing public API integrations.
- Live web search architecture.
- Semantic query classification.
- LLM routing and fallback mechanisms.
- Groq and Gemini integrations.
- API credential rotation and round-robin mechanisms.
- Redis and caching architecture.
- Tool execution and dispatch mechanisms.
- Evidence validation and citation generation.
- Interactive visualization capabilities.
- Voice and Converse Mode.
- Vercel deployment constraints.

Retain all working functionality.

Extend the existing architecture instead of creating duplicate routing systems, tool registries or execution engines.

Do not implement the proposed device-level daily token quota system as part of this upgrade.

## 4. Centralized integration registry

Create or extend a centralized integration registry that supports:

1. Remote MCP servers.
2. Native MCP tools.
3. Public REST APIs.
4. Public structured datasets.
5. Open-source JavaScript utilities.
6. Local computational tools.

Each integration must contain metadata for:

- Unique identifier.
- Provider name.
- Description.
- Integration type.
- Endpoint.
- Available tools.
- Input and output schemas.
- Functional categories.
- Geographic coverage.
- Supported countries and regions.
- Supported languages.
- Authentication requirements.
- Cost classification.
- Rate limits.
- Licensing and attribution requirements.
- Data freshness.
- Cache duration.
- Source reliability.
- Timeout configuration.
- Fallback providers.
- Verification status.
- Operational health.
- Enabled or disabled status.
- Last successful validation date.

Do not enable an integration until its access requirements, licensing, endpoint functionality and compatibility are verified.

## 5. International academic and scientific research

Research and integrate eligible tools from:

- arXiv
- Crossref
- PubMed
- Europe PMC
- Semantic Scholar
- OpenAlex
- Paper Finder MCP
- DataCite
- DOAJ
- Zenodo
- Figshare
- HAL
- OpenAIRE
- DBLP
- bioRxiv
- medRxiv
- CORE
- Unpaywall
- Open Research Knowledge Graph
- Open Science Framework
- OpenCitations

Support academic paper discovery, DOI resolution, publication metadata, abstracts, author information, citations, research comparisons and legally accessible full-text publications.

Clearly distinguish peer-reviewed publications, preprints and unverified research.

## 6. Medical and biological research

Research and integrate eligible tools from:

- ClinicalTrials.gov MCP
- Europe PMC
- PubMed
- OpenFDA
- RxNorm
- DailyMed
- PubChem
- UniProt
- RCSB Protein Data Bank
- Ensembl
- MedlinePlus
- WHO Global Health Observatory
- CDC Open Data
- Human Protein Atlas
- EMBL-EBI Ontology Lookup Service MCP
- Expasy MCP
- Ask Helena MCP
- Folklore MCP
- NCBI Gene
- NCBI Bookshelf
- ChEMBL

Support medical literature, clinical studies, drug information, biological research, genetics and public health statistics.

Prioritize authoritative medical sources. Distinguish research findings from established clinical guidance.

Do not present research results as a medical diagnosis.

## 7. Technology, programming and AI

Retain existing Context7 and DeepWiki MCP integrations.

Research additional eligible integrations from:

- Microsoft Learn MCP
- AWS Knowledge MCP
- Cloudflare Documentation MCP
- OpenAI Developer Documentation MCP
- Hugging Face MCP
- GitMCP
- GitHub public APIs
- GitLab public APIs
- Hacker News
- Stack Exchange
- npm
- PyPI
- Crates.io
- Docker Hub
- RubyGems
- Packagist
- NuGet
- Go Package Registry
- Open VSX
- deps.dev
- OSV.dev
- NIST National Vulnerability Database
- Bun Documentation MCP
- Astro Documentation MCP
- Svelte MCP
- Twilio Developer Documentation MCP

Support technical documentation, package information, software versions, vulnerability research, AI models, datasets and developer news.

Do not duplicate capabilities already provided by existing integrations.

## 8. News and public information

Retain the existing live web search engine.

Research and integrate eligible structured information sources from:

- Hacker News
- GDELT
- BBC RSS
- Reuters publicly available feeds, where permitted
- Associated Press publicly available feeds, where permitted
- United Nations News
- ReliefWeb
- Federal Register
- Wikimedia Current Events
- Public government news feeds
- Press Information Bureau of India
- Official regional government announcements
- Public RSS and Atom feeds

Support publication dates, source attribution, regional news, international news and cross-source verification.

Do not bypass paywalls or reproduce restricted articles.

## 9. Space, astronomy and scientific exploration

Research and integrate eligible tools from:

- NASA APOD
- NASA Image and Video Library
- NASA Exoplanet Archive
- NASA EONET
- NASA DONKI
- NASA FIRMS
- JPL Horizons
- JPL Small-Body Database
- CelesTrak
- Where the ISS At
- Launch Library 2
- Spaceflight News API
- European Space Agency public datasets
- ISRO public datasets
- Open astronomical catalogues

Support astronomical events, planetary information, satellite tracking, space missions, scientific imagery and educational visualizations.

## 10. Weather, climate and environmental intelligence

Research and integrate eligible tools from:

- Open-Meteo
- Open-Meteo Marine
- Open-Meteo Historical
- Open-Meteo Air Quality
- Weather MCP
- MET Norway
- NOAA
- US National Weather Service
- USGS Earthquake API
- USGS Water Services
- GDACS
- NASA FIRMS
- GBIF
- iNaturalist
- OpenAQ
- Sunrise-Sunset API
- RainViewer
- NOAA Tides and Currents
- India Meteorological Department
- Public regional weather and disaster datasets

Support forecasts, historical weather, air quality, earthquakes, cyclones, marine conditions, natural disasters, biodiversity and environmental statistics.

For emergency information, prioritize current official warnings.

## 11. Economics, finance and public statistics

Research and integrate eligible tools from:

- World Bank
- International Monetary Fund
- FRED
- SEC EDGAR
- Eurostat
- OECD
- Bank for International Settlements
- US Treasury
- Bank of Canada
- European Central Bank
- Frankfurter
- CoinGecko
- National statistical agencies
- MoSPI e-Sankhyiki MCP
- RBI Database on Indian Economy
- AMFI
- MFAPI India
- Indian Markets MCP
- Public NSE and BSE data sources, where permitted

Support economic indicators, inflation, GDP, exchange rates, financial statistics, mutual fund NAVs and publicly available market information.

Clearly indicate timestamps, delayed market data and source limitations.

## 12. Maps, geography and transportation

Research and integrate eligible tools from:

- OpenStreetMap
- Nominatim
- Overpass API
- OSRM
- OpenRouteService
- OpenFreeMap
- GeoNames
- REST Countries
- OpenTopoData
- Zippopotam.us
- USGS Elevation
- OpenSky Network
- Open Charge Map
- Transport for London
- Public GTFS transportation datasets
- TerraLab MCP
- MyStreetData MCP
- Callejear MCP
- Wikivoyage
- TableJourney MCP
- ISRO Bhuvan
- Public Indian transportation datasets

Support geographic information, elevation, routes, public transportation, travel research and infrastructure information.

Comply with public endpoint usage policies. Do not assume that open-source geographic data permits unlimited use of public servers.

## 13. India-specific MCP ecosystem

Create a dedicated India integration category.

Research and verify:

- Official MoSPI e-Sankhyiki MCP
- MonstarX India MCP
- SriGenMedia India Public APIs MCP
- India Essentials MCP
- Indian Markets MCP
- MFAPI India MCP
- India API MCP
- IRCTC and Indian Railway MCP implementations
- India Weather MCP
- Data.gov.in integrations

Research official and publicly accessible data sources from:

- MoSPI
- Reserve Bank of India
- AMFI
- NSE and BSE
- India Post
- Razorpay IFSC
- India Meteorological Department
- ISRO
- AGMARKNET
- Central Water Commission
- Central Pollution Control Board
- Census India
- India Code
- Press Information Bureau
- Election Commission of India
- Indian Railways
- National Health Mission
- National Highways Authority of India
- National Career Service
- UDISE+
- AISHE
- Indian Bureau of Mines
- National Disaster Management Authority
- Indian government open data portals

Support Indian economic statistics, government information, legislation, agriculture, banking, education, transportation, postal information, public health and regional data.

Prioritize official sources over third-party aggregators.

Do not access private Aadhaar information, banking records, personal government records or restricted citizen information.

## 14. Tamil Nadu-specific ecosystem

Create a dedicated Tamil Nadu integration category.

Research available MCP servers, public APIs and authorized public datasets for:

### Government and administration

- Tamil Nadu Open Government Data.
- Tamil Nadu government departments.
- District-level statistics.
- Government orders.
- Government schemes.
- Municipal information.
- Public infrastructure.
- Tamil Nadu budget and economic statistics.

### Transportation

- Chennai Metro Rail.
- Metropolitan Transport Corporation.
- TNSTC.
- SETC.
- Southern Railway.
- Tamil Nadu airports.
- State highways and road infrastructure.

### Weather and disaster management

- District-level rainfall.
- Cyclone warnings.
- Coastal weather.
- Fishermen advisories.
- Flood information.
- Reservoir levels.
- Cauvery water statistics.
- Tamil Nadu disaster management information.

### Education and employment

- TNPSC.
- TNEA.
- Anna University.
- Teachers Recruitment Board.
- Tamil Nadu government recruitment.
- Examination schedules.
- School and higher education statistics.

### Agriculture

- Agricultural market prices.
- Crop information.
- Agricultural advisories.
- Tamil Nadu Agricultural University resources.
- Irrigation and water resources.

### Tamil language, culture and history

- Tamil dictionaries.
- Tamil Virtual Academy.
- Project Madurai.
- Thirukkural datasets.
- Tamil Wikisource.
- Tamil Wiktionary.
- Tamil Wikipedia.
- Classical Tamil literature.
- Tamil transliteration.
- Tanglish interpretation.
- Tamil archaeology.
- Historical monuments.
- Tamil Nadu tourism.
- Temples and cultural heritage.
- Regional festivals.

Where official MCP servers do not exist, implement native read-only adapters for verified public APIs and legally accessible datasets.

Do not scrape restricted websites or invent API endpoints.

## 15. Other country-specific integrations

Expand geographic coverage beyond India.

Research free official and public MCPs and APIs for:

- United States.
- United Kingdom.
- Canada.
- European Union.
- Germany.
- France.
- Japan.
- South Korea.
- Singapore.
- Australia.
- New Zealand.
- United Arab Emirates.
- Other countries and regions with accessible public data.

Include national statistics, weather, transportation, public research, government information, geographic data and regional services.

Use international providers when dedicated country-specific providers are unavailable.

Do not restrict users to integrations associated with their current country.

## 16. Music and song discovery

Create a dedicated music integration category.

Research and integrate eligible tools from:

- MusicBrainz MCP
- ListenBrainz
- Cover Art Archive
- iTunes Search API
- AcousticBrainz historical datasets
- Free Music Library MCP
- Openverse
- Wikimedia Commons
- Internet Archive
- IMSLP
- Freesound, if its free access and licensing requirements are satisfied
- Openly licensed music repositories

Support:

- Song discovery.
- Artist information.
- Album information.
- Composer and lyricist credits.
- Release dates.
- Music genres.
- Recording metadata.
- Album artwork.
- Authorized song previews.
- Official music video discovery.
- Music recommendations.
- Publicly accessible classical recordings.
- Freely licensed background music.

Support international, Indian, Tamil, Hindi, Telugu, Malayalam, Kannada and other regional music.

Do not download, redistribute or reproduce copyrighted recordings or lyrics without authorization.

## 17. Music theory and audio analysis

Research and integrate:

- Music21 MCP
- Notation MCP
- Tonal.js
- Essentia.js
- Web Audio API
- Tone.js
- VexFlow
- OpenSheetMusicDisplay
- ABC notation libraries
- MIDI parsing libraries
- MusicXML parsing libraries

Prefer native JavaScript implementations when they provide equivalent functionality without additional hosting.

Support:

- Musical notes and intervals.
- Major and minor scales.
- Musical modes.
- Chord identification.
- Chord construction.
- Chord progressions.
- Harmonic analysis.
- Roman numeral analysis.
- Circle of fifths.
- Transposition.
- Melody harmonization.
- Rhythm and time signatures.
- Tempo and BPM.
- Pitch and frequency analysis.
- Musical key detection.
- MIDI analysis.
- MusicXML analysis.
- Sheet music rendering.
- Audio waveform visualization.
- Interactive piano keyboards.
- Guitar fretboard diagrams.
- Metronomes.
- Original musical demonstrations.

Use local browser computation where practical.

Do not require paid audio analysis or music generation APIs.

## 18. Indian classical and Tamil music

Research and integrate:

- Twelveswaras MCP.
- CompMusic Dunya research resources.
- Public Carnatic music datasets.
- Public Hindustani music datasets.
- Openly licensed Indian classical music archives.
- MusicBrainz regional music metadata.
- Wikidata music information.

Support:

- Carnatic ragas.
- Hindustani ragas.
- Melakarta system.
- Janya ragas.
- Arohanam and avarohanam.
- Swaras.
- Shruti.
- Gamakas.
- Tala systems.
- Raga comparisons.
- Raga identification, where technically supported.
- Tonic detection.
- Classical composition information.
- Composer information.
- Tamil film music metadata.
- Indian musical instruments.
- Interactive swara and tala demonstrations.

Do not identify a raga solely from its scale when characteristic phrases, ornamentation or other musical properties are necessary.

## 19. Video and multimedia integrations

Research and integrate eligible tools from:

- YouTube official embedded player.
- YouTube Data API, only if its permanent free quota satisfies the zero-cost requirements.
- PeerTube.
- Wikimedia Commons.
- Internet Archive.
- NASA Image and Video Library.
- TVmaze.
- AniList.
- Jikan.
- Vimeo oEmbed.
- Dailymotion public APIs, where permitted.
- Openly licensed educational video repositories.

Use the existing live web search engine to discover relevant YouTube URLs when a dedicated free video search API is unavailable.

Validate video identifiers and use official embedding mechanisms.

Support:

- Educational videos.
- Official music videos.
- Technical tutorials.
- Documentaries.
- Scientific demonstrations.
- Historical footage.
- Movie and television information.
- Regional-language videos.
- Authorized video previews.

Display playable embedded content when the provider permits embedding.

Do not implement unauthorized video downloading, audio extraction or playback restriction bypasses.

## 20. Entertainment, books and education

Research and integrate eligible tools from:

- Open Library
- Gutendex
- Project Gutenberg
- Internet Archive
- OpenStax
- TVmaze
- AniList
- Jikan
- Wikimedia APIs
- Wikidata
- Open Trivia DB
- Tatoeba
- MyMemory
- UNESCO Statistics
- Public educational datasets
- Public library catalogues

Support books, authors, movies, television, anime, educational resources, language learning and general knowledge.

## 21. Social platforms and public communities

Research eligible read-only integrations for:

- Bluesky.
- Mastodon.
- Lemmy.
- Hacker News.
- Stack Exchange.
- Public community RSS feeds.
- Public discussion platforms with authorized free access.

Do not integrate Gmail, personal calendars, private messages or personal social media accounts.

Do not integrate Twitter/X, Instagram, Reddit or other restricted platforms unless a compliant, permanent and genuinely free access mechanism is verified.

## 22. Food, nutrition and public product information

Research and integrate eligible tools from:

- Open Food Facts.
- USDA FoodData Central.
- TheMealDB.
- Open Beauty Facts.
- Open Products Facts.
- Open Prices.
- Public Indian nutrition datasets.
- Public agricultural and food composition datasets.

Support nutrition information, food ingredients, recipes, dietary information and public product metadata.

## 23. Free semantic MCP selection engine

Implement a completely free semantic tool selection system.

Do not use paid embedding APIs, paid vector databases or paid semantic search services.

Use a hybrid selection architecture that combines:

### Stage 1: Query normalization

- Detect the user's language.
- Normalize spelling variations.
- Support multilingual queries.
- Support Tamil and Tanglish.
- Extract meaningful entities.
- Resolve references from conversation history.
- Preserve explicit geographic references.

### Stage 2: Intent classification

Identify whether the query requires:

- Normal LLM response.
- Current information.
- Academic research.
- Medical research.
- Geographic information.
- Weather.
- Finance.
- Government information.
- Music.
- Video.
- Programming.
- Local computation.
- Multiple information sources.

Use deterministic rules and lightweight local classification wherever possible.

### Stage 3: Geographic filtering

Identify relevant countries, states, cities and regions.

Apply the following priority:

1. Explicit location in the user's query.
2. Relevant conversation context.
3. User-selected geographic preferences.
4. Device location, only when authorized and relevant.
5. International sources.

The user's physical location must never override an explicit geographic reference in the query.

Support multiple geographic regions for comparison queries.

### Stage 4: Candidate retrieval

Use free local retrieval techniques such as:

- Keyword matching.
- BM25.
- TF-IDF.
- Fuzzy matching.
- Synonym dictionaries.
- Entity matching.
- Category matching.
- Geographic metadata filtering.
- Language metadata filtering.

Evaluate lightweight open-source multilingual embedding models through Transformers.js or ONNX Runtime when deployment constraints permit.

Precompute tool description embeddings where practical.

Store the tool index locally or within existing free infrastructure.

Do not download large models during each Vercel request.

### Stage 5: Semantic ranking

Rank candidate tools using:

- Semantic relevance.
- Intent relevance.
- Geographic relevance.
- Language compatibility.
- Source authority.
- Data freshness.
- Endpoint health.
- Rate-limit availability.
- Expected latency.
- Execution requirements.
- Previous tool reliability.

Use configurable ranking weights.

If local semantic classification is insufficient, use the existing free Groq or Gemini inference allocation for limited candidate reranking.

Do not introduce a separate paid inference dependency.

### Stage 6: Dynamic tool selection

Select only the minimum number of relevant tools.

Normally expose approximately one to five shortlisted tools to the LLM.

Permit additional tools when a complex research or comparison query requires them.

Do not expose hundreds of tool schemas in every LLM request.

Do not initialize every remote MCP connection on application startup.

### Stage 7: Execution and verification

Execute independent requests in parallel where appropriate.

Apply:

- Request timeouts.
- Rate-limit controls.
- Bounded retries.
- Circuit breakers.
- Response schema validation.
- Duplicate removal.
- Evidence verification.
- Source attribution.
- Geographic consistency checks.

Use fallback providers when the selected integration is unavailable.

## 24. Geographic and multilingual intelligence

The integration registry must support:

- Global tools.
- Country-specific tools.
- State-specific tools.
- Regional tools.
- City-specific tools.
- Language-specific tools.

Examples:

- A user in India who asks about German GDP must receive German or international economic data.
- A user in Germany who asks about Tamil Nadu rainfall must receive relevant Tamil Nadu weather data.
- A user who asks about local weather must receive information for the relevant authorized location.
- A user who compares India and Japan must receive data from both countries.
- A Tamil query about Carnatic music must select relevant Indian classical music tools.
- A Tamil query about American history must select relevant American or international sources.

Do not assume geographic intent from language alone.

Support multilingual queries without requiring a paid translation API.

## 25. Preserve existing live web search

The existing live web search must remain fully operational.

Implement the following retrieval modes:

### Mode 1: LLM only

Use for writing, reasoning, coding and general questions that do not require external information.

### Mode 2: Live web search

Use for current events, unstructured information and queries that lack suitable structured providers.

### Mode 3: MCP retrieval

Use verified remote or native MCP tools for relevant structured information.

### Mode 4: Public API retrieval

Use direct public API adapters when they provide a simpler or more reliable solution.

### Mode 5: Local computation

Use native JavaScript utilities for calculations, music theory, data processing and other supported computational tasks.

### Mode 6: Hybrid retrieval

Combine live web search, MCPs, public APIs and local computation when multiple sources improve the answer.

Preserve existing manual web search controls.

MCP integrations must complement live web search, not replace it.

## 26. MCP execution architecture

Extend the existing MCP execution engine to support:

- Streamable HTTP.
- MCP initialization.
- Tool discovery.
- Tool execution.
- Protocol version negotiation.
- Session management.
- Structured tool results.
- Native API adapters.
- Local JavaScript tools.
- Lazy initialization.
- Connection reuse where supported.
- Parallel execution.
- Health monitoring.
- Graceful failure handling.

Avoid maintaining hundreds of independently hosted MCP servers.

Adapt suitable open-source MCP implementations to the existing backend where licensing and technical requirements permit.

Keep the application compatible with Vercel's free deployment constraints.

## 27. Performance optimization

Ensure that the integration expansion does not degrade existing JARVIS performance.

Implement:

- Lazy tool loading.
- Precomputed tool metadata indexes.
- Lightweight semantic retrieval.
- Bounded concurrency.
- Request-wide execution deadlines.
- Source-specific caching.
- Tool schema caching.
- Connection timeouts.
- Circuit breakers.
- Duplicate request prevention.
- Response size limits.
- Context compression.
- Token-efficient tool descriptions.
- Existing provider quota coordination.
- Graceful fallback.

Do not introduce unnecessary LLM calls for straightforward tool selection.

Maintain responsive behavior on mobile devices and desktop browsers.

## 28. Security and privacy

Treat all external MCP responses, API responses and retrieved documents as untrusted data.

Implement protections against:

- Prompt injection.
- Malicious MCP tool descriptions.
- Server-side request forgery.
- Unauthorized network access.
- Private network endpoint access.
- Credential exposure.
- Cross-user data leakage.
- Excessive resource consumption.
- Malformed tool responses.
- Unsafe redirects.
- Unauthorized external actions.

Use an approved endpoint allowlist.

Validate tool arguments before execution.

Do not allow an external tool to modify system instructions, access application secrets or invoke unrelated tools.

Keep credentials server-side.

Use read-only integrations by default.

Do not transmit precise device location, private conversation history or personal information to external providers unless necessary and explicitly authorized.

## 29. Citation and evidence requirements

All externally retrieved factual information must include appropriate source attribution.

Where available, retain:

- Source name.
- Original URL.
- Publication date.
- Last updated date.
- Data retrieval timestamp.
- DOI or other publication identifier.
- Geographic coverage.
- Relevant licensing information.

Distinguish official sources, third-party aggregators, research publications and user-generated content.

Do not fabricate citations, tool results or source URLs.

Clearly indicate when information is unavailable, outdated or unverified.

## 30. Integration validation

Before enabling any integration:

1. Verify that the provider exists.
2. Verify the official endpoint.
3. Verify free-access requirements.
4. Verify authentication requirements.
5. Verify licensing and usage restrictions.
6. Verify MCP initialization, where applicable.
7. Verify tool discovery.
8. Execute representative test queries.
9. Validate response schemas.
10. Measure response latency.
11. Verify geographic coverage.
12. Verify rate limits.
13. Test timeout and failure behavior.
14. Test fallback mechanisms.
15. Verify citation generation.
16. Verify Vercel compatibility.
17. Check for duplicate capabilities.
18. Perform security validation.

Classify every candidate as:

- Verified and enabled.
- Verified but disabled.
- Requires a free API key.
- Restricted access.
- Incompatible.
- Unavailable.
- Duplicate.
- Paid and excluded.

Never mark an integration as operational without successful validation.

## 31. End-to-end testing

Test representative queries across all integration categories.

Include:

- Global academic research.
- Medical literature.
- Clinical trials.
- Indian economic statistics.
- Tamil Nadu government information.
- International geographic comparisons.
- Regional weather.
- Current news.
- Programming documentation.
- Tamil film music.
- Carnatic ragas.
- Western music theory.
- Video discovery and embedding.
- Astronomy.
- Financial statistics.
- Multilingual queries.
- Tanglish queries.
- Conversation follow-up questions.
- Ambiguous geographic references.
- Multiple simultaneous tool requests.
- Unavailable MCP endpoints.
- Rate-limited providers.
- Malicious tool responses.
- Unauthorized location access.

Perform regression testing for:

- Existing live web search.
- Normal chat.
- Groq and Gemini routing.
- Existing API credential rotation.
- Voice input.
- Text-to-speech.
- Converse Mode.
- Interactive visualizations.
- File and image analysis.
- Existing caching.
- Mobile responsiveness.
- Safari, Chrome, Firefox and Edge compatibility.

Do not modify unrelated functionality.

## 32. Implementation sequence

Implement in controlled phases.

### Phase 1

Audit the existing repository, consolidate integration metadata and establish the free semantic and geographic selection architecture.

### Phase 2

Integrate verified academic, medical, programming and scientific research providers.

### Phase 3

Integrate India-specific and Tamil Nadu-specific providers.

### Phase 4

Expand international country-specific providers, economic data, government information, weather and transportation.

### Phase 5

Integrate music, Indian classical music, music theory, audio analysis, video and multimedia capabilities.

### Phase 6

Expand remaining education, entertainment, public data and local utilities.

### Phase 7

Perform comprehensive integration, security, performance and regression testing.

### Phase 8

Prepare deployment documentation, validate the production build and deploy the verified implementation.

## 33. Final deliverables

Provide:

- Complete repository implementation.
- Centralized integration registry.
- Verified MCP inventory.
- Verified public API inventory.
- Local utility inventory.
- Geographic and multilingual routing architecture.
- Free semantic tool selection engine.
- Integration health monitoring.
- Automated test suite.
- Security validation results.
- Performance benchmarks.
- Documentation.
- Deployment validation report.
- List of excluded integrations and reasons.
- Verified additional recurring cost assessment.

Report actual counts separately for:

- Remote MCP servers.
- Native MCP tools.
- Public API providers.
- Local computational utilities.
- Total callable tools.
- Global providers.
- India-specific providers.
- Tamil Nadu-specific providers.
- Other country-specific providers.

Do not count multiple tools from one MCP server as multiple independent MCP servers.

## 34. Final acceptance criteria

The implementation is complete only when:

- All enabled integrations satisfy the zero-additional-cost requirement.
- Semantic MCP selection operates without paid services.
- Geographic selection follows the user's query rather than restricting access by physical location.
- International, Indian and Tamil Nadu coverage is supported.
- Music, music theory, Indian classical music and video discovery are supported.
- Existing live web search remains operational.
- Existing LLM routing and credential rotation remain operational.
- Tool selection is dynamic and token-efficient.
- Failed integrations have appropriate fallback behavior.
- Security and privacy controls are operational.
- Existing JARVIS functionality passes regression testing.
- The production build succeeds.
- No unauthorized recurring charges are introduced.

Research all candidates before implementation. Replace unavailable or incompatible candidates with verified free alternatives.

Prioritize reliability, accuracy, security and performance over integration count.

Implement the changes in the existing JARVIS repository rather than creating a separate application. Maintain rollback capability and commit changes in logical, tested phases. Merge into the main branch only after the applicable validation and regression tests pass.