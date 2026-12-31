import crypto from 'crypto';

export const cleanEnv = (v?: string): string => (v || '').replace(/^['"\s]+|['"\s]+$/g, '').trim();

export const CORE_SUBJECTS = [
  'HISTORY', 'GEOGRAPHY', 'ECONOMY', 'ENVIRONMENT', 'POLITY', 'CURRENT AFFAIRS',
  'PHYSICS', 'CHEMISTRY', 'BIOLOGY', 'GS MATHEMATICS', 'MATH', 'ENGLISH', 'REASONING', 'HINDI'
] as const;

export const SCHEDULE_15H: string[] = [...CORE_SUBJECTS, 'MIXED FULL TEST'];

export const SUBJECT_ALIASES: Record<string, string> = {
  MATHEMATICS: 'MATH',
  MATHS: 'MATH',
  BIO: 'BIOLOGY',
  'INDIAN POLITY': 'POLITY',
  'भारतीय राजव्यवस्था': 'POLITY',
  'भारतीय राजव्यवस्था (INDIAN POLITY)': 'POLITY',
  'CURRENT AFFAIR': 'CURRENT AFFAIRS',
  'MIXED TEST 1': 'MIXED FULL TEST',
  'MIXED TEST 2': 'MIXED FULL TEST',
  MIXED: 'MIXED FULL TEST'
};

export const normalizeSubject = (raw: string): string => {
  const up = String(raw || '').trim().toUpperCase();
  if ((CORE_SUBJECTS as readonly string[]).includes(up) || up.startsWith('MIXED')) return up;
  return SUBJECT_ALIASES[up] || up;
};

export const EXAM_TARGET_MAP: Record<string, string> = {
  HISTORY: 'UPSC | State PSC | RO/ARO | SSC | Railway | TET',
  GEOGRAPHY: 'UPSC | UPPSC | SSC CGL | Railway | Police | TET',
  ECONOMY: 'UPSC | PSC | SSC | Banking | Railway | PET',
  ENVIRONMENT: 'UPSC | UPPSC | CTET/UPTET | SSC | Railway',
  POLITY: 'UPSC | State PSC | SI/Police | SSC | Railway',
  'CURRENT AFFAIRS': 'All Exams (UPSC, PSC, SSC, Railway, Banking, Police)',
  PHYSICS: 'SSC | Railway ALP/NTPC | NDA/CDS | State PSC',
  CHEMISTRY: 'SSC | Railway Group-D/NTPC | PSC | Teaching',
  BIOLOGY: 'UPSC | UPPSC | SSC | Railway | NEET Foundation | TET',
  'GS MATHEMATICS': 'SSC | Railway | CSAT | UPPSC | SuperTET',
  MATH: 'SSC CGL/CHSL/MTS | Railway | Banking | Police | TET',
  ENGLISH: 'SSC CGL/CHSL/CPO | Banking | CDS/NDA | Teaching',
  REASONING: 'SSC | Railway | Banking | Police | CSAT | B.Ed',
  HINDI: 'UPPSC RO/ARO | UP Police/SI | Lekhpal | CTET/UPTET',
  'MIXED FULL TEST': 'All Competitive Exams Full Mock'
};

export const SYLLABUS_MAP: Record<string, string[]> = {
  HISTORY: [
    'पाषाण काल एवं सिंधु सभ्यता', 'वैदिक संस्कृति एवं महाजनपद', 'बौद्ध एवं जैन धर्म',
    'मौर्य साम्राज्य एवं अशोक', 'मौर्योत्तर एवं गुप्त साम्राज्य', 'दक्षिण भारतीय राजवंश (चोल, चालुक्य, पल्लव)',
    'अरब व तुर्क आक्रमण एवं दिल्ली सल्तनत', 'विजयनगर, बहमनी एवं भक्ति-सूफी आंदोलन',
    'मुगल साम्राज्य एवं प्रशासनिक व्यवस्था', 'मराठा साम्राज्य एवं सिख गुरु',
    'यूरोपीय कंपनियों का आगमन एवं ब्रिटिश विस्तार', '1857 की क्रांति एवं प्रमुख जन-विद्रोह',
    'सामाजिक-धार्मिक सुधार एवं पुनर्जागरण', 'कांग्रेस की स्थापना एवं उदारवादी/उग्रवादी चरण',
    'गांधी युग, क्रांतिकारी आंदोलन एवं स्वतंत्रता (1915-1947)'
  ],
  GEOGRAPHY: [
    'भारत का भौतिक विभाजन एवं सीमाएं', 'हिमालय पर्वत तंत्र एवं प्रमुख दर्रे',
    'गंगा, सिंधु एवं ब्रह्मपुत्र नदी तंत्र', 'प्रायद्वीपीय नदियां, झीलें एवं जलप्रपात',
    'भारतीय मानसून, जलवायु एवं वर्षा वितरण', 'भारत की मिट्टियां एवं प्राकृतिक वनस्पति',
    'कृषि, फसलें, सिंचाई एवं बहुउद्देशीय परियोजनाएं', 'खनिज संसाधन, ऊर्जा एवं प्रमुख उद्योग',
    'भारत में परिवहन, बंदरगाह एवं जनगणना 2011', 'ब्रह्मांड, सौरमंडल एवं पृथ्वी की गतियां',
    'पृथ्वी की आंतरिक संरचना, भूकंप एवं ज्वालामुखी', 'चट्टानें, महाद्वीप एवं पर्वत/पठार',
    'वायुमंडल की परतें, पवनें एवं चक्रवात', 'महासागरीय जलधाराएं, ज्वार-भाटा एवं लवणता',
    'विश्व के मरुस्थल, घास के मैदान एवं जनजातियां'
  ],
  ECONOMY: [
    'अर्थव्यवस्था के क्षेत्र एवं राष्ट्रीय आय (GDP, GNP)', 'आर्थिक नियोजन, पंचवर्षीय योजनाएं एवं नीति आयोग',
    'मुद्रा एवं बैंकिंग (RBI, मौद्रिक नीति, रेपो रेट)', 'मुद्रास्फीति (Inflation) के प्रकार एवं नियंत्रण',
    'भारतीय कर प्रणाली (प्रत्यक्ष कर, अप्रत्यक्ष कर, GST)', 'केंद्रीय बजट, राजकोषीय घाटा एवं वित्त आयोग',
    'गरीबी, बेरोजगारी के प्रकार एवं सरकारी योजनाएं', 'भारतीय कृषि, हरित क्रांति, MSP एवं खाद्य सुरक्षा',
    'औद्योगिक नीति, MSME एवं महारत्न/नवरत्न कंपनियां', 'पूंजी बाजार, शेयर बाजार एवं SEBI',
    'विदेशी व्यापार, भुगतान संतुलन एवं FDI', 'अंतरराष्ट्रीय संगठन (IMF, World Bank, WTO, BRICS)'
  ],
  ENVIRONMENT: [
    'पारिस्थितिकी (Ecology) एवं इकोसिस्टम के घटक', 'खाद्य श्रृंखला, खाद्य जाल एवं ऊर्जा पिरामिड',
    'जैव-भू-रासायनिक चक्र (कार्बन, नाइट्रोजन, जल)', 'जैव विविधता (Biodiversity), हॉटस्पॉट एवं संरक्षण',
    'राष्ट्रीय उद्यान (National Parks) एवं वन्यजीव अभयारण्य', 'प्रोजेक्ट टाइगर, प्रोजेक्ट एलीफेंट एवं बायोस्फीयर रिजर्व',
    'रामसर आर्द्रभूमि (Wetlands), मैंग्रोव एवं प्रवाल भित्ति', 'वायु, जल, मृदा, ध्वनि एवं ई-कचरा प्रदूषण',
    'ग्रीनहाउस गैसें, ग्लोबल वार्मिंग एवं जलवायु परिवर्तन', 'ओजोन परत क्षरण एवं अम्लीय वर्षा',
    'पर्यावरण संरक्षण कानून, NGT एवं चिपको/एपिको आंदोलन', 'अंतरराष्ट्रीय सम्मेलन (स्टॉकहोम, रियो, क्योटो, पेरिस, COP)'
  ],
  POLITY: [
    'संवैधानिक विकास (1773 रेगुलेटिंग एक्ट से 1947 तक)', 'संविधान सभा, प्रमुख समितियां, स्रोत एवं प्रस्तावना',
    'संघ एवं उसका राज्य क्षेत्र तथा नागरिकता (भाग 1-2)', 'मूल अधिकार (अनुच्छेद 12-35) एवं संवैधानिक उपचार',
    'नीति निर्देशक तत्व (DPSP) एवं मूल कर्तव्य', 'राष्ट्रपति एवं उपराष्ट्रपति: निर्वाचन, शक्तियां व महाभियोग',
    'प्रधानमंत्री, केंद्रीय मंत्रिपरिषद एवं महान्यायवादी', 'संसद: राज्यसभा, लोकसभा, विधेयक एवं संसदीय समितियां',
    'सर्वोच्च न्यायालय (Supreme Court), न्यायाधीश एवं न्यायिक पुनरावलोकन', 'राज्यपाल, मुख्यमंत्री एवं राज्य विधानमंडल',
    'उच्च न्यायालय (High Court) एवं अधीनस्थ न्यायालय', 'केंद्र-राज्य संबंध, अंतरराज्यीय परिषद एवं आपातकाल',
    'पंचायती राज एवं नगरपालिकाएं (73वां व 74वां संशोधन)', 'निर्वाचन आयोग, UPSC, वित्त आयोग, CAG एवं SC/ST आयोग',
    'प्रमुख संविधान संशोधन, अनुसूचियां एवं महत्वपूर्ण अनुच्छेद'
  ],
  'CURRENT AFFAIRS': [
    'राष्ट्रीय समसामयिकी एवं केंद्र सरकार के प्रमुख निर्णय', 'अंतरराष्ट्रीय शिखर सम्मेलन (G20, BRICS, SCO) व विदेश नीति',
    'केंद्र एवं राज्य सरकारों की नवीनतम कल्याणकारी योजनाएं', 'राष्ट्रीय एवं अंतरराष्ट्रीय पुरस्कार (पद्म, नोबेल, खेल रत्न)',
    'खेलकूद: क्रिकेट, ओलंपिक, एशियाई खेल एवं ग्रैंड स्लैम', 'रक्षा प्रौद्योगिकी, सैन्य अभ्यास एवं मिसाइल परीक्षण',
    'ISRO के अंतरिक्ष मिशन, उपग्रह एवं विज्ञान-प्रौद्योगिकी', 'आर्थिक समीक्षा, केंद्रीय बजट एवं नवीनतम GDP अनुमान',
    'प्रमुख वैश्विक सूचकांक (Global Indexes) में भारत की रैंक', 'प्रमुख राष्ट्रीय-अंतरराष्ट्रीय नियुक्तियां एवं निधन',
    'चर्चित पुस्तकें, लेखक, ब्रांड एंबेसडर एवं महत्वपूर्ण दिवस', 'नवीनतम GI Tags, पर्यावरण रिपोर्ट एवं चर्चित स्थल'
  ],
  PHYSICS: [
    'भौतिक राशियां, SI मात्रक, विमाएं एवं मापक यंत्र', 'गति के नियम, वेग, त्वरण, वृत्तीय एवं प्रक्षेप्य गति',
    'कार्य, ऊर्जा, शक्ति, संघट्ट एवं घर्षण', 'गुरुत्वाकर्षण, केप्लर के नियम, उपग्रह एवं पलायन वेग',
    'द्रवों के गुण: दाब, पास्कल नियम, प्लवन, पृष्ठ तनाव व श्यानता', 'ऊष्मा, तापमिति, ऊष्मा संचरण एवं ऊष्मागतिकी के नियम',
    'सरल आवर्त गति, तरंगें एवं ध्वनि (डॉपलर प्रभाव, सोनार)', 'प्रकाश: परावर्तन, समतल व गोलीय दर्पण',
    'प्रकाश का अपवर्तन, पूर्ण आंतरिक परावर्तन, लेंस व प्रिज्म', 'मानव नेत्र, दृष्टि दोष एवं प्रकाशिक यंत्र (सूक्ष्मदर्शी, दूरदर्शी)',
    'स्थिर वैद्युतिकी, विद्युत धारा, ओम का नियम एवं प्रतिरोध', 'विद्युत शक्ति, चुंबकत्व एवं विद्युत-चुंबकीय प्रेरण',
    'आधुनिक भौतिकी, अर्धचालक, नाभिकीय ऊर्जा एवं प्रमुख आविष्कार'
  ],
  CHEMISTRY: [
    'पदार्थ की अवस्थाएं, तत्व, यौगिक, मिश्रण एवं पृथक्करण', 'परमाणु संरचना, मॉडल, क्वांटम संख्याएं एवं समस्थानिक',
    'रेडियोधर्मिता, अल्फा-बीटा-गामा किरणें, नाभिकीय विखंडन व संलयन', 'रासायनिक बंधन (आयनिक, सहसंयोजक) एवं ऑक्सीकरण-अपचयन',
    'तत्वों का आवर्ती वर्गीकरण (Periodic Table) एवं गुणधर्म', 'अम्ल, क्षार, लवण, संकेतक एवं pH मान',
    'रासायनिक अभिक्रियाएं, उत्प्रेरक एवं रासायनिक साम्य', 'धातुएं, खनिज, अयस्क, धातुकर्म एवं संक्षारण',
    'मिश्रधातुएं (Alloys), अमलगम एवं उनके उपयोग', 'अधातुएं (हाइड्रोजन, ऑक्सीजन, नाइट्रोजन, हैलोजन, अक्रिय गैसें)',
    'कार्बन एवं उसके अपररूप, हाइड्रोकार्बन, एल्कोहल एवं ईंधन', 'बहुलक (Polymers), प्लास्टिक, कृत्रिम रेशे, रबर एवं विस्फोटक',
    'दैनिक जीवन में रसायन: साबुन, अपमार्जक, उर्वरक, सीमेंट, कांच व औषधियां'
  ],
  BIOLOGY: [
    'जीव विज्ञान: कोशिका (Cell) संरचना, विभाजन एवं आनुवंशिकी', 'जंतु एवं पादप वर्गीकरण तथा जैव विकास',
    'मानव पाचन तंत्र, कार्बोहाइड्रेट, प्रोटीन, विटामिन एवं पोषण', 'रक्त परिसंचरण तंत्र, रक्त समूह (Blood Group) एवं मानव हृदय',
    'श्वसन तंत्र, उत्सर्जन तंत्र (वृक्क) एवं कंकाल व पेशीय तंत्र', 'तंत्रिका तंत्र, मानव मस्तिष्क, आंख-कान एवं अंतःस्रावी ग्रंथियां/हार्मोन',
    'मानव रोग: जीवाणु, विषाणु, प्रोटोजोआ, कवक एवं हीनताजन्य रोग', 'वनस्पति विज्ञान: प्रकाश संश्लेषण, पादप हार्मोन, ऊतक एवं पादप रोग'
  ],
  'GS MATHEMATICS': [
    'प्रारंभिक अंकगणित: संख्याओं की समझ, विभाज्यता एवं भिन्न', 'व्यावहारिक प्रतिशतता, अनुपात एवं औसत की त्वरित गणना',
    'समय, दूरी एवं कार्य पर आधारित सामान्य मानसिक योग्यता', 'सांख्यिकी के मूल तत्व (माध्य, माध्यिका, बहुलक) एवं डेटा विश्लेषण'
  ],
  MATH: [
    'संख्या पद्धति (Number System), इकाई अंक, शेषफल एवं विभाज्यता', 'लघुत्तम समापवर्त्य (LCM) एवं महत्तम समापवर्तक (HCF)',
    'सरलीकरण (Simplification), BODMAS, भिन्न, घातांक एवं करणी', 'औसत (Average) एवं आयु (Ages) पर आधारित प्रश्न',
    'अनुपात एवं समानुपात (Ratio & Proportion) तथा साझेदारी (Partnership)', 'प्रतिशतता (Percentage): चुनाव, जनसंख्या एवं आय-व्यय प्रश्न',
    'लाभ, हानि एवं बट्टा (Profit, Loss & Discount)', 'साधारण ब्याज (Simple Interest) एवं किस्तें',
    'चक्रवृद्धि ब्याज (Compound Interest) एवं SI-CI अंतर', 'समय और कार्य (Time & Work), क्षमता एवं पाइप-टंकी',
    'समय, चाल और दूरी, सापेक्ष चाल, रेलगाड़ी एवं नाव-धारा', 'मिश्रण और पृथ्थीकरण (Mixture & Alligation)',
    'क्षेत्रमिति 2D (त्रिभुज, चतुर्भुज, वृत्त का क्षेत्रफल व परिमाप)', 'क्षेत्रमिति 3D (घन, घनाभ, बेलन, शंकु, गोला का आयतन व पृष्ठ)',
    'बीजगणित (Algebra), त्रिकोणमिति, ज्यामिति एवं डेटा इंटरप्रिटेशन (DI)'
  ],
  ENGLISH: [
    'Parts of Speech & Subject-Verb Agreement Rules', 'Tenses, Sequence of Tenses & Conditional Sentences',
    'Modals, Auxiliaries, Infinitives, Gerund & Participles', 'Articles (A, An, The) & Determiners Usage',
    'Prepositions & Fixed Prepositional Phrases', 'Conjunctions, Question Tags & Inversion',
    'Active and Passive Voice Transformation', 'Direct and Indirect Speech (Narration)',
    'Spotting Grammatical Errors in Complex Sentences', 'Sentence Improvement & Phrase Replacement',
    'Fill in the Blanks (Grammar & Contextual Vocabulary)', 'High-Frequency Synonyms & Antonyms from PYQs',
    'One Word Substitutions for Competitive Exams', 'Idioms and Phrases with Origins & Usage',
    'Spelling Correction, Homonyms & Para Jumbles (PQRS)'
  ],
  REASONING: [
    'वर्णमाला परीक्षण (Alphabet Test) एवं शब्द निर्माण', 'कोडिंग-डिकोडिंग (Letter, Number & Mixed Coding)',
    'संख्या श्रृंखला (Number Series) एवं अक्षर श्रृंखला', 'सादृश्यता (Analogy) एवं वर्गीकरण/विषम की पहचान (Odd One Out)',
    'दिशा और दूरी परीक्षण (Direction & Distance)', 'रक्त संबंध (Blood Relations) एवं कोडेड रिलेशन',
    'क्रम व्यवस्था (Order & Ranking) एवं पंक्ति में स्थान', 'बैठक व्यवस्था (Circular & Linear Sitting Arrangement) व पहेली',
    'न्याय निगमन (Syllogism) एवं वेन आरेख (Venn Diagrams)', 'कथन एवं निष्कर्ष, पूर्वधारणाएं, तर्क एवं कार्यवाही (Logical Reasoning)',
    'लुप्त संख्या ज्ञात करना (Missing Number in Matrix) व गणितीय संक्रियाएं', 'कैलेंडर (Calendar) एवं घड़ी (Clock: कोण व समय)',
    'पासा (Open & Closed Dice), घन एवं घनाभ', 'दर्पण व जल प्रतिबिंब, कागज मोड़ना एवं आकृति गणना (Figure Counting)'
  ],
  HINDI: [
    'हिंदी भाषा का विकास, बोलियां एवं देवनागरी लिपि', 'वर्णमाला: स्वर, व्यंजन, उच्चारण स्थान, अल्पप्राण-महाप्राण, घोष-अघोष',
    'संधि एवं संधि-विच्छेद (स्वर, व्यंजन एवं विसर्ग संधि)', 'समास एवं समास-विग्रह (अव्ययीभाव से बहुव्रीहि तक)',
    'उपसर्ग एवं प्रत्यय तथा शब्द रचना', 'तत्सम, तद्भव, देशज, विदेशज एवं संकर शब्द',
    'संज्ञा, सर्वनाम, विशेषण, क्रिया, काल, वाच्य एवं अव्यय', 'लिंग, वचन एवं कारक चिन्ह (विभक्तियां)',
    'पर्यायवाची एवं समानार्थी शब्द भंडार', 'विलोम (विपरीतार्थक) शब्द एवं अनेकार्थी/समश्रुत भिन्नार्थक शब्द',
    'वाक्यांश के लिए एक शब्द (अनेक शब्दों के एक शब्द)', 'मुहावरे एवं लोकोक्तियां तथा उनका वाक्य प्रयोग',
    'वर्तनी शुद्धि एवं वाक्यगत अशुद्धि संशोधन', 'रस, छंद (चौपाई, दोहा, सोरठा, कुंडलिया) एवं अलंकार',
    'हिंदी साहित्य का इतिहास, प्रमुख रचनाएं, कवि, लेखक एवं पुरस्कार'
  ]
};

export const APTITUDE_SUBS = new Set(['MATH', 'ENGLISH', 'REASONING', 'GS MATHEMATICS']);
export const DIFF_TIERS = ['Easy', 'Medium', 'Hard', 'Ultra Hard', 'Max Hard'] as const;
export const EXAMS = ['UPSC / UPPSC', 'SSC / Railway', 'Teaching / TET', 'All Competitive Exams'] as const;
export const REFERRAL_MIN_ANSWERS = 10;
export const REFERRAL_REWARD_INR = 5;
export const MIN_WITHDRAW_INR = 99;
export const DEFAULT_GIFT_TAGLINE = '🎁 मासिक लीडरबोर्ड: हर माह के टॉप रैंकर्स के लिए विशेष रिवॉर्ड & Free Pro Badge!';

export const getPollTimer = (subject: string, diff: string, customSec?: number): number => {
  if (customSec && customSec >= 10 && customSec <= 120) return customSec;
  const isApt = APTITUDE_SUBS.has(normalizeSubject(subject));
  const map: Record<string, number> = isApt
    ? { Easy: 30, Medium: 35, Hard: 40, 'Ultra Hard': 45, 'Max Hard': 55 }
    : { Easy: 15, Medium: 20, Hard: 25, 'Ultra Hard': 30, 'Max Hard': 40 };
  return map[diff] || (isApt ? 35 : 20);
};

export const sleep = (ms: number): Promise<void> => new Promise((res) => setTimeout(res, ms));

export const escHtml = (s: unknown): string =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

export const escPlain = (s: unknown): string => String(s ?? '').replace(/[*_`[\]<>]/g, '').trim();

export const makeQuestionHash = (rawText: string): string => {
  const cleaned = String(rawText || '')
    .replace(/\[.*?\]/g, '')
    .replace(/\(.*?\)/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .trim();
  return crypto.createHash('md5').update(cleaned || rawText).digest('hex');
};

export const fetchWithTimeout = async (url: string, options: RequestInit = {}, timeoutMs: number = 35000): Promise<Response> => {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(id);
  }
};

export const getISTDate = (): Date => new Date(Date.now() + 5.5 * 3600 * 1000);

export const getTodayKey = (): string => {
  const ist = getISTDate();
  return `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, '0')}-${String(ist.getUTCDate()).padStart(2, '0')}`;
};

export const getMonthKey = (): string => {
  const ist = getISTDate();
  return `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, '0')}`;
};

export const getSubjectForHour = (istHour: number): string => {
  const idx = istHour - 8;
  return idx >= 0 && idx < SCHEDULE_15H.length ? SCHEDULE_15H[idx] : SCHEDULE_15H[0];
};

export const getNextISTHourSubject = (): string => getSubjectForHour((getISTDate().getUTCHours() + 1) % 24);

const POSITIONAL_OPT_RE =
  /(?:उपरोक्त|उपर्युक्त|इनमें\s+से\s+कोई|कोई\s+नहीं|सभी|दोनों|\b(?:all|none)\s+of\s+the\s+above\b|\bboth\s+(?:a|b|1|2)\b|\bneither\b|\b[a-d]\s*(?:and|or|&|और|या)\s*[a-d]\b|\b[1-4]\s*(?:and|or|&|और|या)\s*[1-4]\b)/i;

export const shuffleQuestionOptions = (q: {
  option_a: string;
  option_b: string;
  option_c: string;
  option_d: string;
  correct_option: string;
}): { opts: [string, string, string, string]; correctLetter: 'A' | 'B' | 'C' | 'D'; correctIndex: number } => {
  const letters: Array<'A' | 'B' | 'C' | 'D'> = ['A', 'B', 'C', 'D'];
  const origIdx = Math.max(0, letters.indexOf(String(q.correct_option || 'A').trim().toUpperCase().charAt(0) as any));
  const rawOpts: [string, string, string, string] = [
    String(q.option_a ?? ''),
    String(q.option_b ?? ''),
    String(q.option_c ?? ''),
    String(q.option_d ?? '')
  ];
  if (rawOpts.some((opt) => POSITIONAL_OPT_RE.test(opt))) {
    return { opts: rawOpts, correctLetter: letters[origIdx], correctIndex: origIdx };
  }
  const entries = rawOpts.map((text, idx) => ({ text, isCorrect: idx === origIdx }));
  for (let i = entries.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [entries[i], entries[j]] = [entries[j], entries[i]];
  }
  const correctIndex = Math.max(0, entries.findIndex((e) => e.isCorrect));
  return {
    opts: [entries[0].text, entries[1].text, entries[2].text, entries[3].text],
    correctLetter: letters[correctIndex],
    correctIndex
  };
};
