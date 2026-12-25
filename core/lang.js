import fs from 'fs';
import path from 'path';

const LANG_STORE_FILE = path.join(process.cwd(), 'sessions', 'bot_languages.json');
const botLangMap = new Map(); // botKey -> { code, label }
const translationCache = new Map(); // `${langCode}::${text}` -> translatedText
const MAX_TRANSLATION_CACHE = 250;

// 🌍 خريطة شاملة لأغلب لغات العالم (بالعربي والإنجليزي وكود ISO)
const WORLD_LANGUAGES = [
    { code: 'ar', label: 'العربية المصرية 🇪🇬', aliases: ['عربي', 'عربيه', 'العربيه', 'العربية', 'مصري', 'مصريه', 'المصري', 'المصريه', 'arabic', 'ar'] },
    // 🌍 جميع اللهجات العربية (تحويل أصيل وطبيعي باللهجة الكاملة)
    { code: 'ar-MA', label: 'الدارجة المغربية 🇲🇦', aliases: ['مغربي', 'مغربيه', 'المغربي', 'المغربيه', 'المغرب', 'دارجه', 'الدارجه', 'moroccan', 'darija', 'ar-ma'] },
    { code: 'ar-DZ', label: 'الدارجة الجزائرية 🇩🇿', aliases: ['جزائري', 'جزائريه', 'الجزائري', 'الجزائريه', 'الجزائر', 'algerian', 'ar-dz'] },
    { code: 'ar-TN', label: 'التونسية 🇹🇳', aliases: ['تونسي', 'تونسيه', 'التونسي', 'التونسيه', 'تونس', 'tunisian', 'ar-tn'] },
    { code: 'ar-SA', label: 'السعودية / الخليجية 🇸🇦', aliases: ['سعودي', 'سعوديه', 'السعودي', 'السعوديه', 'خليجي', 'خليجيه', 'الخليجي', 'saudi', 'gulf', 'ar-sa'] },
    { code: 'ar-AE', label: 'الإماراتية 🇦🇪', aliases: ['اماراتي', 'اماراتيه', 'الاماراتي', 'الاماراتيه', 'الامارات', 'emirati', 'ar-ae'] },
    { code: 'ar-KW', label: 'الكويتية 🇰🇼', aliases: ['كويتي', 'كويتيه', 'الكويتي', 'الكويتيه', 'الكويت', 'kuwaiti', 'ar-kw'] },
    { code: 'ar-QA', label: 'القطرية 🇶🇦', aliases: ['قطري', 'قطريه', 'القطري', 'قطر', 'qatari', 'ar-qa'] },
    { code: 'ar-BH', label: 'البحرينية 🇧🇭', aliases: ['بحريني', 'بحرينيه', 'البحريني', 'البحرين', 'bahraini', 'ar-bh'] },
    { code: 'ar-OM', label: 'العمانية 🇴🇲', aliases: ['عماني', 'عمانيه', 'العماني', 'عمان', 'omani', 'ar-om'] },
    { code: 'ar-IQ', label: 'العراقية 🇮🇶', aliases: ['عراقي', 'عراقيه', 'العراقي', 'العراقيه', 'العراق', 'iraqi', 'ar-iq'] },
    { code: 'ar-SY', label: 'السورية / الشامية 🇸🇾', aliases: ['سوري', 'سوريه', 'السوري', 'السوريه', 'شامي', 'شاميه', 'الشامي', 'سوريا', 'syrian', 'levantine', 'ar-sy'] },
    { code: 'ar-LB', label: 'اللبنانية 🇱🇧', aliases: ['لبناني', 'لبنانيه', 'اللبناني', 'اللبنانيه', 'لبنان', 'lebanese', 'ar-lb'] },
    { code: 'ar-JO', label: 'الأردنية 🇯🇴', aliases: ['اردني', 'اردنيه', 'الاردني', 'الاردنيه', 'الاردن', 'jordanian', 'ar-jo'] },
    { code: 'ar-PS', label: 'الفلسطينية 🇵🇸', aliases: ['فلسطيني', 'فلسطينيه', 'الفلسطيني', 'الفلسطينيه', 'فلسطين', 'palestinian', 'ar-ps'] },
    { code: 'ar-SD', label: 'السودانية 🇸🇩', aliases: ['سوداني', 'سودانيه', 'السوداني', 'السودانيه', 'السودان', 'sudanese', 'ar-sd'] },
    { code: 'ar-LY', label: 'الليبية 🇱🇾', aliases: ['ليبي', 'ليبيه', 'الليبي', 'الليبيه', 'ليبيا', 'libyan', 'ar-ly'] },
    { code: 'ar-YE', label: 'اليمنية 🇾🇪', aliases: ['يمني', 'يمنيه', 'اليمني', 'اليمنيه', 'اليمن', 'yemeni', 'ar-ye'] },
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

    // 1. مطابقة تامة أولاً (لمنع تداخل الأكواد القصيرة مثل ar و ma داخل كلمات أخرى)
    for (const lang of WORLD_LANGUAGES) {
        for (const alias of lang.aliases) {
            const na = normLangToken(alias);
            if (cleaned === na || cleaned === `ال${na}`) {
                return { code: lang.code, label: lang.label };
            }
        }
    }

    // 2. مطابقة جزئية للأسماء الطويلة فقط (>= 4 أحرف)
    for (const lang of WORLD_LANGUAGES) {
        for (const alias of lang.aliases) {
            const na = normLangToken(alias);
            if (na.length >= 4 && cleaned.includes(na)) {
                return { code: lang.code, label: lang.label };
            }
        }
    }

    // 3. دعم أي كود ISO مباشر مكون من حرفين (مثل: sv, ca, eu, gl, is, ka, hy, km, lo, my, ne, si...)
    if (/^[a-z]{2}(?:-[a-z]{2})?$/i.test(cleaned)) {
        return { code: cleaned.toLowerCase(), label: cleaned.toUpperCase() };
    }
    return null;
}

async function translateChunkReliable(chunk, targetLangCode) {
    // 1. المحرك الأساسي: Google Translate GTX
    try {
        const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLangCode)}&dt=t&q=${encodeURIComponent(chunk)}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(4500) });
        if (res.ok) {
            const data = await res.json();
            if (Array.isArray(data?.[0])) {
                const out = data[0].map(part => (Array.isArray(part) ? (part[0] || '') : '')).join('').trim();
                if (out) return out;
            }
        }
    } catch (_) {}

    // 2. البديل الأول: Google Clients5 (لا يتأثر غالباً بحدود الـ IP)
    try {
        const url2 = `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=ar&tl=${encodeURIComponent(targetLangCode)}&q=${encodeURIComponent(chunk)}`;
        const res2 = await fetch(url2, { signal: AbortSignal.timeout(4500) });
        if (res2.ok) {
            const data2 = await res2.json();
            const out2 = Array.isArray(data2)
                ? (typeof data2[0] === 'string' ? data2[0] : (Array.isArray(data2[0]) ? data2[0][0] : ''))
                : '';
            if (out2 && String(out2).trim()) return String(out2).trim();
        }
    } catch (_) {}

    // 3. البديل الثاني المستقل: MyMemory API (للنصوص القصيرة <= 480 حرف)
    if (chunk.length <= 480) {
        try {
            const url3 = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(chunk)}&langpair=ar|${encodeURIComponent(targetLangCode)}`;
            const res3 = await fetch(url3, { signal: AbortSignal.timeout(4500) });
            if (res3.ok) {
                const data3 = await res3.json();
                const out3 = data3?.responseData?.translatedText;
                if (out3 && typeof out3 === 'string' && out3.trim() && !out3.includes('MYMEMORY WARNING')) {
                    return out3.trim();
                }
            }
        } catch (_) {}
    }

    return null;
}

function getDialectLabelByCode(code) {
    const found = WORLD_LANGUAGES.find(l => l.code === code);
    return found ? found.label : code;
}

async function rewriteToArabDialect(safeText, dialectCode) {
    const dialectName = getDialectLabelByCode(dialectCode);
    try {
        const res = await fetch('https://api.a0.dev/ai/llm', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(6500),
            body: JSON.stringify({
                messages: [
                    {
                        role: 'system',
                        content: `أنت مترجم لهجات عربية محترف. أعد صياغة الرسالة التالية بالكامل بلهجة (${dialectName}) الأصيلة والطبيعية جداً.
- أرجع النص المحوّل فقط بدون أي مقدمات أو شرح.
- حافظ تماماً على الإيموجي وتنسيق واتساب (*نجمة*) وعلامات الأوامر ورموز [[P0]] [[P1]] كما هي بدون تغيير.`
                    },
                    { role: 'user', content: safeText.slice(0, 1800) }
                ]
            })
        });
        if (res.ok) {
            const data = await res.json().catch(() => null);
            const out = (data?.completion || data?.response || data?.text || data?.choices?.[0]?.message?.content || '').trim();
            if (out && out.length >= 2) return out;
        }
    } catch (_) {}
    return null;
}

/**
 * ترجمة تلقائية سريعة وموثوقة للرسائل الخارجة من البوت عند تفعيل لغة غير العربية أو أي لهجة عربية
 * تحافظ على الروابط والمنشن وتنسيق واتساب مع 3 محركات بديلة + محول لهجات عربية وكاش مدمج
 */
export async function translateBotOutputText(text, targetLangCode) {
    if (!text || typeof text !== 'string' || !targetLangCode || targetLangCode === 'ar') return text;
    const trimmed = text.trim();
    if (!trimmed || trimmed.length < 2) return text;
    // لا نترجم النصوص التي لا تحتوي على أحرف عربية أصلاً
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
        let translated = targetLangCode.startsWith('ar-')
            ? await rewriteToArabDialect(safeText, targetLangCode)
            : await translateChunkReliable(safeText.slice(0, 2600), targetLangCode);

        if (translated) {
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

/**
 * ترجمة مصفوفة نصوص دفعة واحدة (مثل عنوان وخيارات الاستطلاعات في المنيو) في طلب واحد سريع
 */
export async function translateTextArray(items, targetLangCode) {
    if (!Array.isArray(items) || items.length === 0 || !targetLangCode || targetLangCode === 'ar') return items;
    const SEP = '\n⟦SEP⟧\n';
    const joined = items.map(x => String(x || '')).join(SEP);
    if (!/[\u0600-\u06FF]/.test(joined)) return items;
    const translated = await translateBotOutputText(joined, targetLangCode);
    const parts = translated.split(/\s*⟦\s*SEP\s*⟧\s*/i);
    if (parts.length === items.length) {
        return parts.map((p, idx) => (p && p.trim()) ? p.trim() : items[idx]);
    }
    return Promise.all(items.map(s => translateBotOutputText(s, targetLangCode)));
}

const incomingCmdCache = new Map();
const MAX_INCOMING_CMD_CACHE = 150;

/**
 * تحويل الأوامر المكتوبة بلغة أجنبية (إنجليزي / فرنسي / إسباني / تركي / إلخ) لأوامر البوت الحقيقية
 * مع بقاء (اوامر / منيو / لغة / lang) شغالة دائماً بكل اللغات
 */
export async function translateIncomingForeignCommand(rawBody, botLangCode) {
    if (!rawBody || typeof rawBody !== 'string' || !botLangCode || botLangCode.startsWith('ar')) {
        return null;
    }
    const trimmed = rawBody.trim();
    if (!trimmed || trimmed.length > 160) return null;
    // لو النص عربي بالفعل -> لا حاجة للترجمة
    if (/[\u0600-\u06FF]/.test(trimmed)) return null;

    const low = trimmed.toLowerCase();
    // أوامر سريعة فورية (0ms) بالإنجليزية والفرنسية والإسبانية والتركية والألمانية
    if (/^(?:bot|hey\s*bot|hi\s*bot|hello\s*bot)$/i.test(low)) return 'بوت';
    if (/^(?:menu|commands|help|cmds|liste|comandos|menü|komutlar)$/i.test(low)) return 'منيو';
    if (/^(?:sound\s*sticker|sticker\s*sound|audio\s*sticker)$/i.test(low)) return 'استيكر صوت';
    if (/^(?:video\s*sticker|sticker\s*video)$/i.test(low)) return 'استيكر فيديو';
    if (/^(?:merge\s*sound|add\s*sound|custom\s*sound\s*sticker)$/i.test(low)) return 'تركيب صوت';
    if (/^(?:sticker|autocollant|pegatina|çıkartma)$/i.test(low)) return 'استيكر';
    if (/^(?:deleted|antidelete|supprimé|eliminado|silinen)(?:\s+(.*))?$/i.test(low)) {
        const m = trimmed.match(/^(?:deleted|antidelete|supprimé|eliminado|silinen)(?:\s+(.*))?$/i);
        return m?.[1] ? `محذوف ${m[1].trim()}` : 'محذوف';
    }
    if (/^(?:lock\s*group|close\s*group|fermer\s*groupe|cerrar\s*grupo)$/i.test(low)) return 'قفل الجروب';
    if (/^(?:open\s*group|unlock\s*group|ouvrir\s*groupe|abrir\s*grupo)$/i.test(low)) return 'فتح الجروب';
    if (/^(?:group\s*info|room\s*info)$/i.test(low)) return 'معلومات الروم';
    if (/^(?:clean\s*room|clean\s*group)$/i.test(low)) return 'تنضيف الروم';
    if (/^(?:prayer\s*times|salat|prière)$/i.test(low)) return 'مواقيت الصلاة';
    if (/^(?:mute|silence|shut\s*up)$/i.test(low)) return 'اسكت';
    if (/^(?:unmute|talk|speak\s*again|wake\s*up)$/i.test(low)) return 'اتكلم';
    if (/^(?:profile|my\s*card)$/i.test(low)) return 'بروفايل';
    if (/^(?:pfp|avatar|dp)(?:\s+(.*))?$/i.test(low)) return 'بروف';
    if (/^(?:kick|remove)(?:\s+(.*))?$/i.test(low)) return 'طرد';
    if (/^(?:tag\s*all|mention\s*all|everyone)(?:\s+(.*))?$/i.test(low)) {
        const m = trimmed.match(/^(?:tag\s*all|mention\s*all|everyone)(?:\s+(.*))?$/i);
        return m?.[1] ? `منشن ${m[1].trim()}` : 'منشن';
    }
    if (/^(?:xo|tic\s*tac\s*toe|ttt)$/i.test(low)) return 'اكس او';
    if (/^(?:football|soccer)$/i.test(low)) return 'كورة';
    if (/^(?:puzzle)$/i.test(low)) return 'بازل';
    if (/^(?:movies|film)$/i.test(low)) return 'افلام';
    if (/^(?:guess)$/i.test(low)) return 'احزر';
    if (/^(?:truth|saraha)$/i.test(low)) return 'صراحة';

    const prefixMaps = [
        { rx: /^(?:song|play|music|chanson|cancion|canción|şarkı|lied)\s+(.+)$/i, ar: 'اغنية' },
        { rx: /^(?:ai\s*image|draw|imagine)\s+(.+)$/i, ar: 'صوره ai' },
        { rx: /^(?:image|img|photo|pic|bild|foto|resim)\s+(.+)$/i, ar: 'صوره' },
        { rx: /^(?:speak|say\s*voice|tts|voice)\s+(.+)$/i, ar: 'انطق' },
        { rx: /^(?:say|repeat)\s+(.+)$/i, ar: 'قول' },
        { rx: /^(?:quran|surah)\s+(.+)$/i, ar: 'قران' },
        { rx: /^(?:download|dl|convert)\s+(.+)$/i, ar: 'تحويل' },
        { rx: /^(?:translate|tr)\s*(.*)$/i, ar: 'ترجمه' },
        { rx: /^(?:font|fonts|style)\s+(.+)$/i, ar: 'خط' },
        { rx: /^(?:ask|question)\s+(.+)$/i, ar: 'سؤال' }
    ];
    for (const pm of prefixMaps) {
        const m = trimmed.match(pm.rx);
        if (m) {
            const arg = (m[1] || '').trim();
            return arg ? `${pm.ar} ${arg}` : pm.ar;
        }
    }

    // للأوامر القصيرة بأي لغة عالمية أخرى (ياباني / روسي / كوري / هندي / إلخ): ترجمة سريعة للكلمة الأولى فقط
    if (trimmed.length <= 45 && !/^https?:\/\//i.test(trimmed)) {
        const cKey = `${botLangCode}::${low}`;
        if (incomingCmdCache.has(cKey)) return incomingCmdCache.get(cKey);
        try {
            const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=ar&dt=t&q=${encodeURIComponent(trimmed)}`;
            const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
            if (res.ok) {
                const data = await res.json();
                const arOut = Array.isArray(data?.[0])
                    ? data[0].map(p => (Array.isArray(p) ? (p[0] || '') : '')).join('').trim()
                    : '';
                if (arOut && /[\u0600-\u06FF]/.test(arOut)) {
                    incomingCmdCache.set(cKey, arOut);
                    if (incomingCmdCache.size > MAX_INCOMING_CMD_CACHE) {
                        incomingCmdCache.delete(incomingCmdCache.keys().next().value);
                    }
                    return arOut;
                }
            }
        } catch (_) {}
    }

    return null;
}
