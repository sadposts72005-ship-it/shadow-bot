import fs from 'fs';
import path from 'path';

const LANG_STORE_FILE = path.join(process.cwd(), 'sessions', 'bot_languages.json');
const botLangMap = new Map(); // botKey -> { code, label }
const translationCache = new Map(); // `${langCode}::${text}` -> translatedText
const MAX_TRANSLATION_CACHE = 250;

// 🌍 خريطة شاملة لأغلب لغات العالم (بالعربي والإنجليزي وكود ISO)
const WORLD_LANGUAGES = [
    { code: 'ar', label: 'العربية 🇪🇬', aliases: ['عربي', 'عربيه', 'العربيه', 'العربية', 'مصري', 'مصريه', 'arabic', 'ar'] },
    { code: 'ar-MA', label: 'الدارجة المغربية 🇲🇦', aliases: ['مغربي', 'مغربيه', 'المغربي', 'المغربيه', 'دارجه', 'الدارجه', 'moroccan', 'darija', 'ar-ma', 'ma'] },
    { code: 'en', label: 'English 🇬🇧', aliases: ['انجليزي', 'انجليزيه', 'الانجليزي', 'الانجليزيه', 'انجلش', 'english', 'eng', 'en'] },
    { code: 'fr', label: 'Français 🇫🇷', aliases: ['فرنسي', 'فرنساوي', 'فرنسيه', 'الفرنسي', 'الفرنساوي', 'الفرنسيه', 'french', 'fr'] },
    { code: 'es', label: 'Español 🇪🇸', aliases: ['اسباني', 'اسبانيه', 'الاسباني', 'الاسبانيه', 'spanish', 'es'] },
    { code: 'de', label: 'Deutsch 🇩🇪', aliases: ['الماني', 'المانيه', 'الالماني', 'الالمانيه', 'german', 'de'] },
    { code: 'it', label: 'Italiano 🇮🇹', aliases: ['ايطالي', 'ايطاليه', 'الايطالي', 'الايطاليه', 'italian', 'it'] },
    { code: 'tr', label: 'Türkçe 🇹🇷', aliases: ['تركي', 'تركيه', 'التركي', 'التركيه', 'turkish', 'tr'] },
    { code: 'ru', label: 'Русский 🇷🇺', aliases: ['روسي', 'روسيه', 'الروسي', 'الروسيه', 'russian', 'ru'] },
    { code: 'zh-CN', label: '中文 🇨🇳', aliases: ['صيني', 'صينيه', 'الصيني', 'الصينيه', 'chinese', 'zh', 'zh-cn'] },
    { code: 'ja', label: '日本語 🇯🇵', aliases: ['ياباني', 'يابانيه', 'الياباني', 'اليابانيه', 'japanese', 'ja', 'jp'] },
    { code: 'ko', label: '한국어 🇰🇷', aliases: ['كوري', 'كوريه', 'الكوري', 'الكوريه', 'korean', 'ko', 'kr'] },
    { code: 'pt', label: 'Português 🇧🇷', aliases: ['برتغالي', 'برتغاليه', 'البرتغالي', 'البرتغاليه', 'portuguese', 'pt'] },
    { code: 'hi', label: 'हिन्दी 🇮🇳', aliases: ['هندي', 'هنديه', 'الهندي', 'الهنديه', 'hindi', 'hi'] },
    { code: 'ur', label: 'اردو 🇵🇰', aliases: ['اردو', 'الاردو', 'اوردو', 'urdu', 'ur'] },
    { code: 'fa', label: 'فارسی 🇮🇷', aliases: ['فارسي', 'فارسيه', 'الفارسي', 'الفارسيه', 'ايراني', 'persian', 'farsi', 'fa'] },
    { code: 'id', label: 'Bahasa Indonesia 🇮🇩', aliases: ['اندونيسي', 'اندونيسيه', 'الاندونيسي', 'indonesian', 'id'] },
    { code: 'ms', label: 'Bahasa Melayu 🇲🇾', aliases: ['ماليزي', 'ملايو', 'malay', 'ms'] },
    { code: 'nl', label: 'Nederlands 🇳🇱', aliases: ['هولندي', 'هولنديه', 'الهولندي', 'dutch', 'nl'] },
    { code: 'pl', label: 'Polski 🇵🇱', aliases: ['بولندي', 'بولنديه', 'البولندي', 'polish', 'pl'] },
    { code: 'sv', label: 'Svenska 🇸🇪', aliases: ['سويدي', 'سويديه', 'السويدي', 'swedish', 'sv'] },
    { code: 'el', label: 'Ελληνικά 🇬🇷', aliases: ['يوناني', 'يونانيه', 'اليوناني', 'greek', 'el'] },
    { code: 'uk', label: 'Українська 🇺🇦', aliases: ['اوكراني', 'اوكرانيه', 'الاوكراني', 'ukrainian', 'uk'] },
    { code: 'ro', label: 'Română 🇷🇴', aliases: ['روماني', 'رومانيه', 'الروماني', 'romanian', 'ro'] },
    { code: 'th', label: 'ไทย 🇹🇭', aliases: ['تايلاندي', 'تايلندي', 'thai', 'th'] },
    { code: 'vi', label: 'Tiếng Việt 🇻🇳', aliases: ['فيتنامي', 'فيتناميه', 'vietnamese', 'vi'] },
    { code: 'tl', label: 'Filipino 🇵🇭', aliases: ['فلبيني', 'فلبينيه', 'filipino', 'tagalog', 'tl'] },
    { code: 'bn', label: 'বাংলা 🇧🇩', aliases: ['بنغالي', 'بنغاليه', 'bengali', 'bn'] },
    { code: 'sw', label: 'Kiswahili 🇰🇪', aliases: ['سواحيلي', 'سواحلي', 'swahili', 'sw'] },
    { code: 'cs', label: 'Čeština 🇨🇿', aliases: ['تشيكي', 'تشيكيه', 'czech', 'cs'] },
    { code: 'no', label: 'Norsk 🇳🇴', aliases: ['نرويجي', 'نرويجيه', 'norwegian', 'no'] },
    { code: 'da', label: 'Dansk 🇩🇰', aliases: ['دنماركي', 'دنماركيه', 'danish', 'da'] },
    { code: 'fi', label: 'Suomi 🇫🇮', aliases: ['فنلندي', 'فنلنديه', 'finnish', 'fi'] },
    { code: 'hu', label: 'Magyar 🇭🇺', aliases: ['مجري', 'مجريه', 'hungarian', 'hu'] },
    { code: 'he', label: 'עברית', aliases: ['عبري', 'عبريه', 'العبري', 'hebrew', 'he'] },
    { code: 'am', label: 'አማርኛ 🇪🇹', aliases: ['امهرى', 'امهري', 'اثيوبي', 'amharic', 'am'] },
    { code: 'so', label: 'Soomaali 🇸🇴', aliases: ['صومالي', 'صوماليه', 'somali', 'so'] },
    { code: 'ku', label: 'Kurdî', aliases: ['كردي', 'كرديه', 'kurdish', 'ku'] },
    { code: 'az', label: 'Azərbaycan 🇦🇿', aliases: ['اذربيجاني', 'azerbaijani', 'az'] },
    { code: 'sq', label: 'Shqip 🇦🇱', aliases: ['الباني', 'albanian', 'sq'] },
    { code: 'bg', label: 'Български 🇧🇬', aliases: ['بلغاري', 'bulgarian', 'bg'] },
    { code: 'hr', label: 'Hrvatski 🇭🇷', aliases: ['كرواتي', 'croatian', 'hr'] },
    { code: 'sr', label: 'Српски 🇷🇸', aliases: ['صربي', 'serbian', 'sr'] },
    { code: 'sk', label: 'Slovenčina 🇸🇰', aliases: ['سلوفاكي', 'slovak', 'sk'] },
    { code: 'ta', label: 'தமிழ்', aliases: ['تاميل', 'تاميلي', 'tamil', 'ta'] },
    { code: 'ml', label: 'മലയാളം', aliases: ['مالايالام', 'malayalam', 'ml'] },
    { code: 'ps', label: 'پښتو 🇦🇫', aliases: ['باشتو', 'افغاني', 'pashto', 'ps'] }
];

function normLangToken(s) {
    return String(s || '')
        .trim()
        .toLowerCase()
        .replace(/[أإآ]/g, 'ا')
        .replace(/ة/g, 'ه')
        .replace(/ى/g, 'ي')
        .replace(/^(?:ب)?(?:ال)?لغ[هة]\s*/i, '')
        .replace(/^(?:الي|إلى|لـ|ل|ب)\s*/i, '')
        .trim();
}

function loadBotLanguagesFromDisk() {
    try {
        if (!fs.existsSync(LANG_STORE_FILE)) return;
        const raw = JSON.parse(fs.readFileSync(LANG_STORE_FILE, 'utf8'));
        if (raw && typeof raw === 'object') {
            for (const [k, v] of Object.entries(raw)) {
                if (v && typeof v === 'object' && v.code) {
                    botLangMap.set(k, { code: String(v.code), label: String(v.label || v.code) });
                }
            }
        }
    } catch (_) {}
}

function saveBotLanguagesToDisk() {
    try {
        const dir = path.dirname(LANG_STORE_FILE);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const obj = {};
        for (const [k, v] of botLangMap.entries()) {
            if (v?.code && v.code !== 'ar') obj[k] = v;
        }
        fs.writeFileSync(LANG_STORE_FILE, JSON.stringify(obj, null, 2), 'utf8');
    } catch (_) {}
}
loadBotLanguagesFromDisk();

export function getBotLangKey(conn) {
    if (!conn) return 'main_bot';
    if (conn.isSubBot || conn.subBotPhone || conn.subBotConfig) {
        const p = String(conn.subBotConfig?.phone || conn.subBotPhone || conn.user?.id || '').split(':')[0].replace(/[^0-9]/g, '');
        return p || 'sub';
    }
    return 'main_bot';
}

export function getBotLanguage(conn) {
    const key = getBotLangKey(conn);
    return botLangMap.get(key) || { code: 'ar', label: 'العربية 🇪🇬' };
}

export function setBotLanguage(conn, langObj) {
    const key = getBotLangKey(conn);
    if (!langObj || !langObj.code || langObj.code === 'ar') {
        botLangMap.delete(key);
    } else {
        botLangMap.set(key, { code: langObj.code, label: langObj.label || langObj.code });
    }
    saveBotLanguagesToDisk();
}

export function resolveLanguageInput(rawInput) {
    const cleaned = normLangToken(rawInput);
    if (!cleaned) return null;

    for (const lang of WORLD_LANGUAGES) {
        for (const alias of lang.aliases) {
            const na = normLangToken(alias);
            if (cleaned === na || cleaned === `ال${na}` || cleaned.includes(na)) {
                return { code: lang.code, label: lang.label };
            }
        }
    }

    // دعم أي كود ISO مباشر مكون من حرفين (مثل: sv, ca, eu, gl, is, ka, hy, km, lo, my, ne, si...)
    if (/^[a-z]{2}(?:-[a-z]{2})?$/i.test(cleaned)) {
        return { code: cleaned.toLowerCase(), label: cleaned.toUpperCase() };
    }
    return null;
}

/**
 * ترجمة تلقائية سريعة وخفيفة للرسائل الخارجة من البوت عند تفعيل لغة غير العربية
 * تحافظ على الروابط والمنشن وتنسيق واتساب مع كاش مدمج لسرعة فورية
 */
export async function translateBotOutputText(text, targetLangCode) {
    if (!text || typeof text !== 'string' || !targetLangCode || targetLangCode === 'ar') return text;
    if (targetLangCode === 'ar-MA') {
        // تكييف سريع وخفيف للدارجة المغربية (والذكاء الاصطناعي يتحدث دارجة مغربية كاملة تلقائياً)
        return text
            .replace(/أهلاً بيك|اهلا بيك/g, 'مرحبا بيك')
            .replace(/يا فنان|يا برنس|يا باشا|يا غالي/g, 'أ خويا')
            .replace(/يا صاحب البوت/g, 'أ مول البوت')
            .replace(/الجروب/g, 'الكروب')
            .replace(/جروب/g, 'كروب')
            .replace(/ازيك|عامل ايه|عامل اي/g, 'لاباس عليك')
            .replace(/بنجاح/g, 'مزيان')
            .replace(/دلوقتي/g, 'دابا')
            .replace(/عشان/g, 'باش')
            .replace(/مفيش/g, 'ماكاينش')
            .replace(/عايز/g, 'باغي')
            .replace(/ازاي/g, 'كيفاش');
    }
    const trimmed = text.trim();
    if (!trimmed || trimmed.length < 2) return text;
    // لا نترجم النصوص التي لا تحتوي على أحرف عربية أصلاً (مثل الأكواد أو الأرقام أو الإنجليزية الجاهزة)
    if (!/[\u0600-\u06FF]/.test(trimmed)) return text;

    const cacheKey = `${targetLangCode}::${trimmed}`;
    if (translationCache.has(cacheKey)) {
        return translationCache.get(cacheKey);
    }

    // حماية الروابط والمنشن قبل الترجمة
    const placeholders = [];
    const safeText = trimmed.replace(/(https?:\/\/\S+|@\d{7,16})/g, (m) => {
        const token = `[[P${placeholders.length}]]`;
        placeholders.push(m);
        return token;
    });

    try {
        const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLangCode)}&dt=t&q=${encodeURIComponent(safeText.slice(0, 2600))}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) return text;
        const data = await res.json();
        if (Array.isArray(data?.[0])) {
            let translated = data[0].map(part => (Array.isArray(part) ? (part[0] || '') : '')).join('');
            for (let i = 0; i < placeholders.length; i++) {
                translated = translated.replace(new RegExp(`\\[\\[\\s*P${i}\\s*\\]\\]`, 'gi'), placeholders[i]);
            }
            if (translated && translated.trim()) {
                translationCache.set(cacheKey, translated);
                if (translationCache.size > MAX_TRANSLATION_CACHE) {
                    translationCache.delete(translationCache.keys().next().value);
                }
                return translated;
            }
        }
    } catch (_) {}
    return text;
}
