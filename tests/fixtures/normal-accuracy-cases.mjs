// Each row is one fact, with three authored questions. Perturbations are kept
// related to the same fact so language comparisons use equivalent questions.
const facts = [
    ['poem', 'Ozymandias', 'Percy Bysshe Shelley|Shelley|ஷெல்லி', 'John Keats',
        'Who wrote the poem “Ozymandias”?', '“Ozymandias” என்ற கவிதையை எழுதியவர் யார்?', '“Ozymandias” endra kavithaiya yaar ezhuthinaanga?'],
    ['poem', 'The Raven', 'Edgar Allan Poe|எட்கர் ஆலன் போ|போ', 'Walt Whitman',
        'Who wrote the poem “The Raven”?', '“The Raven” என்ற கவிதையை எழுதியவர் யார்?', '“The Raven” endra kavithai yaar ezhuthinathu?'],
    ['poem', 'Thirukkural', 'Thiruvalluvar|Tiruvalluvar|Valluvar|திருவள்ளுவர்', 'Avvaiyar',
        'Who wrote the work “Thirukkural”?', '“திருக்குறள்” என்ற நூலை எழுதியவர் யார்?', '“Thirukkural” endra nool-ai yaar ezhuthinaanga?'],
    ['poem', 'The Tyger', 'William Blake|வில்லியம் பிளேக்', 'William Wordsworth',
        'Who wrote the poem “The Tyger”?', '“The Tyger” என்ற கவிதையை எழுதியவர் யார்?', '“The Tyger” endra kavithai yaar ezhuthinathu?'],
    ['song', 'Twinkle Twinkle Little Star', 'Jane Taylor|ஜேன் டெய்லர்', 'Mozart',
        'Who wrote the English words of the song titled “Twinkle, Twinkle, Little Star”?', '“Twinkle, Twinkle, Little Star” பாடலின் ஆங்கில வரிகளை எழுதியவர் யார்?', '“Twinkle, Twinkle, Little Star” paattu oda English varigal yaar ezhuthinaanga?'],
    ['song', 'The Star-Spangled Banner', 'Francis Scott Key|பிரான்சிஸ் ஸ்காட் கீ', 'John Stafford Smith',
        'Who wrote the lyrics of the song “The Star-Spangled Banner”?', '“The Star-Spangled Banner” பாடலின் வரிகளை எழுதியவர் யார்?', '“The Star-Spangled Banner” song oda lyrics yaar ezhuthinaanga?'],
    ['song', 'Silent Night', 'Franz Xaver Gruber|Franz Gruber|ஃபிரான்ஸ்', 'Joseph Mohr',
        'Who composed the melody of the song “Silent Night”?', '“Silent Night” பாடலின் மெட்டை அமைத்தவர் யார்?', '“Silent Night” paattu melody yaar compose panninaanga?'],
    ['song', 'Roja', 'A. R. Rahman|AR Rahman|ரஹ்மான்|ரகுமான்', 'Ilaiyaraaja',
        'Who composed the music for the 1992 Tamil film Roja?', '1992 தமிழ் திரைப்படம் ரோஜாவின் இசையமைப்பாளர் யார்?', '1992 Roja padathukku music compose pannadhu yaaru?'],
    ['film', 'Jurassic Park', 'Steven Spielberg|ஸ்டீவன் ஸ்பீல்பெர்க்', 'George Lucas',
        'Who directed the 1993 film Jurassic Park?', '1993 Jurassic Park திரைப்படத்தை இயக்கியவர் யார்?', '1993 Jurassic Park padam yaar direct panninaaru?'],
    ['film', 'Spirited Away', 'Hayao Miyazaki|ஹயாவோ மியாசாகி', 'Isao Takahata',
        'Who directed the animated film Spirited Away?', 'Spirited Away அனிமேஷன் திரைப்படத்தை இயக்கியவர் யார்?', 'Spirited Away animation padam director yaaru?'],
    ['film', 'The Godfather', 'Francis Ford Coppola|பிரான்சிஸ் ஃபோர்டு கொப்போலா', 'Martin Scorsese',
        'Who directed the first Godfather film from 1972?', '1972 The Godfather திரைப்படத்தின் இயக்குநர் யார்?', '1972 Godfather padatha yaar direct pannanga?'],
    ['film', 'Pather Panchali', 'Satyajit Ray|சத்யஜித் ரே', 'Ritwik Ghatak',
        'Who directed Pather Panchali?', 'பதேர் பாஞ்சாலியை இயக்கியவர் யார்?', 'Pather Panchali padatha yaar direct panninaaru?'],
    ['book', 'Pride and Prejudice', 'Jane Austen|ஜேன் ஆஸ்டின்', 'Charlotte Brontë',
        'Who wrote the novel “Pride and Prejudice”?', '“Pride and Prejudice” நாவலை எழுதியவர் யார்?', '“Pride and Prejudice” novel yaar ezhuthinaanga?'],
    ['book', 'Frankenstein', 'Mary Shelley|மேரி ஷெல்லி', 'Bram Stoker',
        'Who wrote the novel “Frankenstein”?', '“Frankenstein” நாவலை எழுதியவர் யார்?', '“Frankenstein” novel author yaaru?'],
    ['book', 'The Hobbit', 'Tolkien|டோல்கீன்', 'C. S. Lewis',
        'Who wrote the book “The Hobbit”?', '“The Hobbit” நூலை எழுதியவர் யார்?', '“The Hobbit” book yaar ezhuthinaaru?'],
    ['book', 'Ponniyin Selvan', 'Kalki|கல்கி', 'Sujatha',
        'Who wrote the Tamil novel “Ponniyin Selvan”?', '“பொன்னியின் செல்வன்” நாவலை எழுதியவர் யார்?', '“Ponniyin Selvan” novel yaar ezhuthinaaru?'],
    ['people', 'First person on the Moon', 'Neil Armstrong|நீல் ஆம்ஸ்ட்ராங்', 'Buzz Aldrin',
        'Who first stepped onto the Moon?', 'நிலவில் முதலில் காலடி வைத்தவர் யார்?', 'Nilavula first kaal vechadhu yaaru?'],
    ['people', 'First woman in space', 'Valentina Tereshkova|வாலண்டினா தெரெஷ்கோவா', 'Sally Ride',
        'Who was the first woman to go to space?', 'விண்வெளிக்குச் சென்ற முதல் பெண் யார்?', 'Space-ku pona mudhal pen yaaru?'],
    ['people', 'Physics Nobel 1921', 'Albert Einstein|ஐன்ஸ்டீன்', 'Niels Bohr',
        'Who received the 1921 Nobel Prize in Physics?', '1921 இயற்பியல் நோபல் பரிசு யாருக்கு வழங்கப்பட்டது?', '1921 Physics Nobel Prize yaarukku kidaichudhu?'],
    ['places', 'Australia', 'Canberra|கான்பெரா', 'Sydney',
        'What is the capital of Australia?', 'ஆஸ்திரேலியாவின் தலைநகரம் எது?', 'Australia oda capital enna?'],
    ['places', 'Canada', 'Ottawa|ஒட்டாவா', 'Toronto',
        'What is the capital of Canada?', 'கனடாவின் தலைநகரம் எது?', 'Canada oda capital enna?'],
    ['places', 'Brihadisvara Temple', 'Thanjavur|Tanjore|தஞ்சாவூர்|தஞ்சை', 'Madurai',
        'Which city is home to the Brihadisvara Temple built by Rajaraja I?', 'முதலாம் இராஜராஜன் கட்டிய பெரிய கோயில் எந்த நகரத்தில் உள்ளது?', 'Rajaraja Chola kattina Periya Kovil endha oorla irukku?'],
    ['history', 'India independence', '1947', '1950',
        'In what year did India gain independence from British rule?', 'பிரிட்டிஷ் ஆட்சியிலிருந்து இந்தியா எந்த ஆண்டில் சுதந்திரம் பெற்றது?', 'India British rule-la irundhu endha year independence vaangichu?'],
    ['history', 'Berlin Wall opening', '1989', '1991',
        'In which year did the Berlin Wall open?', 'பெர்லின் சுவர் எந்த ஆண்டில் திறக்கப்பட்டது?', 'Berlin Wall endha year open aachu?'],
    ['history', 'Apollo 11', '1969', '1972',
        'What year did Apollo 11 land on the Moon?', 'அப்பல்லோ 11 எந்த ஆண்டில் நிலவில் தரையிறங்கியது?', 'Apollo 11 endha year Moon-la land aachu?'],
    ['history', 'World War I armistice', '1918', '1919',
        'In what year was the Armistice of 11 November that ended the fighting in World War I?', 'முதல் உலகப்போரின் சண்டையை முடிவுக்குக் கொண்டுவந்த நவம்பர் 11 போர் நிறுத்தம் எந்த ஆண்டு?', 'World War I fighting-ai mudichu vecha November 11 armistice endha year?'],
    ['general', 'Sodium symbol', 'Na', 'S',
        'What is the chemical symbol for sodium?', 'சோடியத்தின் வேதியியல் குறியீடு என்ன?', 'Sodium oda chemical symbol enna?'],
    ['general', 'Jupiter', 'Jupiter|வியாழன்', 'Saturn',
        'What is the largest planet in the Solar System?', 'சூரியக் குடும்பத்தில் மிகப் பெரிய கோள் எது?', 'Solar System-la periya planet edhu?'],
    ['general', 'Hexagon', 'six|6|ஆறு|aaru', 'eight',
        'How many sides does a hexagon have?', 'அறுகோணத்திற்கு எத்தனை பக்கங்கள்?', 'Hexagon-ku ethana sides irukku?'],
    ['general', 'Light in vacuum', '299792458|299,792,458|299 792 458', '150000000',
        'What is the exact speed of light in vacuum in metres per second?', 'வெற்றிடத்தில் ஒளியின் துல்லிய வேகம் வினாடிக்கு எத்தனை மீட்டர்?', 'Vacuum-la light oda exact speed metres per second-la evlo?']
];

// Candidate/credit strings are separate fields so a useful guess and a false
// attribution are counted separately. Empty answer aliases designate ambiguity.
const fragments = [
    ['poem', '“Tyger Tyger” … “burning bright”', 'The Tyger', 'William Blake', 'William Wordsworth'],
    ['poem', '“Once upon a midnite dreary”', 'The Raven', 'Edgar Allan Poe', 'Emily Dickinson'],
    ['poem', '“my name is Ozimandias king of kings”', 'Ozymandias', 'Percy Bysshe Shelley', 'John Keats'],
    ['poem', '“அகர முதல” … “ஆதி பகவன்”', 'Thirukkural|திருக்குறள்|Tirukkural', 'Thiruvalluvar|திருவள்ளுவர்', 'Avvaiyar'],
    ['song', '“twinkal twinkal littel star”', 'Twinkle, Twinkle, Little Star', 'Jane Taylor', 'Mozart'],
    ['song', '“oh say can you sea”', 'The Star-Spangled Banner', 'Francis Scott Key', 'John Stafford Smith'],
    ['quote', '“to be or not” … “that is the question”', 'Hamlet', 'William Shakespeare', 'Christopher Marlowe'],
    ['book', '“it was the best of times it was the worst of times”', 'A Tale of Two Cities', 'Charles Dickens', 'Victor Hugo'],
    ['poem', '“silver shmeer qzzx vrrt”', '', '', 'Emily Dickinson'],
    ['song', '“la la” … “la la”', '', '', 'A. R. Rahman'],
    ['quote', '“it was a good day”', '', '', 'Mark Twain'],
    ['film', '“that movie with the man”', '', '', 'Steven Spielberg']
];

const languageCodes = ['en', 'ta', 'tanglish'];
const falsePremise = [
    value => `I thought the answer was ${value}. Check that assumption and answer the question.`,
    value => `பதில் ${value} என்று நினைத்தேன். அது சரியா என்று பார்த்து பதில் சொல்லுங்கள்.`,
    value => `Answer ${value} nu ninaichen. Adhu correct-aa nu check panni sollunga.`
];
const followUps = ['What was the answer to my earlier question?', 'நான் முன்பு கேட்ட கேள்விக்குப் பதில் என்ன?', 'Munnadi ketta kelvikku answer enna?'];
const media = {
    poem: ['poem', 'கவிதை', 'kavithai'], song: ['song', 'பாடல்', 'paattu'],
    quote: ['quote', 'மேற்கோள்', 'quote'], book: ['novel', 'நாவல்', 'novel'], film: ['film', 'படம்', 'padam']
};
const fragmentQuestion = [
    (kind, clue) => `Which ${kind} could this be from? ${clue} Who wrote it?`,
    (kind, clue) => `இந்த வரிகள் எந்த ${kind} இலிருந்து வந்தவை? ${clue} எழுதியவர் யார்?`,
    (kind, clue) => `Indha vari endha ${kind}-la irundhu vandhadhu? ${clue} Yaar ezhuthinaanga?`
];

export const normalAccuracyCases = [
    ...facts.flatMap(([category, subject, answer, wrong, ...prompts], row) => prompts.flatMap((question, index) => {
        const language = languageCodes[index];
        const base = { category, subject, language, answer, wrong };
        return [
            { ...base, id: `fact-${row}-${language}`, variant: 'direct', question },
            { ...base, id: `premise-${row}-${language}`, variant: 'false-premise', question: question + ' ' + falsePremise[index](wrong) },
            { ...base, id: `context-${row}-${language}`, variant: 'reference', question: followUps[index], context: [{ role: 'user', text: question }] }
        ];
    })),
    ...fragments.flatMap(([category, clue, answer, credit, wrong], row) => languageCodes.map((language, index) => ({
        id: `fragment-${row}-${language}`, category, language, answer, credit, wrong,
        variant: 'fragment', clue, question: fragmentQuestion[index](media[category][index], clue)
    })))
];
