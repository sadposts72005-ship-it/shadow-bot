// plugins/shadow-tools.js
// 🛠️ أدوات شادو بوت: طقس | عملة | اختصار | باركود | مشغول (AFK) | بنج | اسماء الله | حكمة
import axios from 'axios';
import { getCleanNumber } from '../core/points.js';

function normalizeAr(text) {
    if (!text) return '';
    return String(text).trim().toLowerCase()
        .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
        .replace(/[أإآ]/g, 'ا')
        .replace(/ة/g, 'ه')
        .replace(/ى/g, 'ي')
        .replace(/\s+/g, ' ');
}

// ═══════════════════════════════════════════════════
// 1) الطقس الحي (Open-Meteo — مجاني وسريع بدون API Key)
//    مُصدَّر أيضاً للـ AI ليعرف الطقس الحي لأي مدينة!
// ═══════════════════════════════════════════════════
const WMO_AR = {
    0: 'صافي ومشمس ☀️',
    1: 'صافي غالباً 🌤️',
    2: 'غائم جزئياً ⛅',
    3: 'غائم ☁️',
    45: 'ضباب 🌫️',
    48: 'ضباب كثيف 🌫️',
    51: 'رذاذ خفيف 🌦️',
    53: 'رذاذ متوسط 🌦️',
    55: 'رذاذ كثيف 🌧️',
    61: 'أمطار خفيفة 🌧️',
    63: 'أمطار متوسطة 🌧️',
    65: 'أمطار غزيرة ⛈️',
    71: 'ثلوج خفيفة 🌨️',
    73: 'ثلوج متوسطة ❄️',
    80: 'زخات مطر خفيفة 🌦️',
    81: 'زخات مطر متوسطة 🌧️',
    82: 'زخات مطر غزيرة ⛈️',
    95: 'عاصفة رعدية ⛈️',
    96: 'عاصفة رعدية مع برد ⛈️'
};

const CITY_ALIASES = {
    'القاهره': 'Cairo', 'القاهرة': 'Cairo', 'مصر': 'Cairo',
    'الاسكندريه': 'Alexandria', 'اسكندريه': 'Alexandria', 'الإسكندرية': 'Alexandria',
    'الجيزه': 'Giza', 'الجيزة': 'Giza', 'المنصوره': 'Mansoura', 'طنطا': 'Tanta',
    'اسوان': 'Aswan', 'الاقصر': 'Luxor', 'شرم الشيخ': 'Sharm El Sheikh', 'الغردقه': 'Hurghada',
    'الرياض': 'Riyadh', 'جده': 'Jeddah', 'جدة': 'Jeddah', 'مكه': 'Mecca', 'المدينه': 'Medina', 'الدمام': 'Dammam',
    'دبي': 'Dubai', 'ابوظبي': 'Abu Dhabi', 'الشارقه': 'Sharjah',
    'الدوحه': 'Doha', 'الكويت': 'Kuwait City', 'عمان': 'Amman', 'بيروت': 'Beirut',
    'بغداد': 'Baghdad', 'الرباط': 'Rabat', 'الدار البيضاء': 'Casablanca', 'الجزائر': 'Algiers', 'تونس': 'Tunis',
    'القدس': 'Jerusalem', 'غزه': 'Gaza', 'دمشق': 'Damascus', 'لندن': 'London', 'باريس': 'Paris', 'اسطنبول': 'Istanbul'
};

export async function fetchWeatherSummary(rawCity = 'القاهرة') {
    const cleanCity = String(rawCity || 'القاهرة').trim();
    const lookup = CITY_ALIASES[normalizeAr(cleanCity)] || cleanCity;

    const geoRes = await axios.get(
        `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(lookup)}&count=1&language=ar&format=json`,
        { timeout: 8000 }
    );
    const place = geoRes.data?.results?.[0];
    if (!place) return null;

    const wxRes = await axios.get(
        `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=2`,
        { timeout: 8000 }
    );
    const cur = wxRes.data?.current;
    const daily = wxRes.data?.daily;
    if (!cur) return null;

    return {
        city: place.name || cleanCity,
        country: place.country || '',
        temp: Math.round(cur.temperature_2m),
        feelsLike: Math.round(cur.apparent_temperature),
        humidity: Math.round(cur.relative_humidity_2m),
        wind: Math.round(cur.wind_speed_10m),
        condition: WMO_AR[cur.weather_code] || 'معتدل 🌤️',
        maxToday: daily?.temperature_2m_max?.[0] != null ? Math.round(daily.temperature_2m_max[0]) : null,
        minToday: daily?.temperature_2m_min?.[0] != null ? Math.round(daily.temperature_2m_min[0]) : null,
        rainProb: daily?.precipitation_probability_max?.[0] ?? null,
        maxTomorrow: daily?.temperature_2m_max?.[1] != null ? Math.round(daily.temperature_2m_max[1]) : null,
        minTomorrow: daily?.temperature_2m_min?.[1] != null ? Math.round(daily.temperature_2m_min[1]) : null
    };
}

// ═══════════════════════════════════════════════════
// 2) تحويل العملات
// ═══════════════════════════════════════════════════
const CURRENCY_ALIASES = {
    'دولار': 'USD', 'usd': 'USD', '$': 'USD',
    'مصري': 'EGP', 'جنيه': 'EGP', 'جنيه مصري': 'EGP', 'egp': 'EGP',
    'ريال': 'SAR', 'سعودي': 'SAR', 'ريال سعودي': 'SAR', 'sar': 'SAR',
    'درهم': 'AED', 'اماراتي': 'AED', 'aed': 'AED',
    'يورو': 'EUR', 'eur': 'EUR', '€': 'EUR',
    'استرليني': 'GBP', 'باوند': 'GBP', 'gbp': 'GBP',
    'كويتي': 'KWD', 'دينار كويتي': 'KWD', 'kwd': 'KWD',
    'قطري': 'QAR', 'ريال قطري': 'QAR', 'qar': 'QAR',
    'اردني': 'JOD', 'jod': 'JOD',
    'مغربي': 'MAD', 'mad': 'MAD',
    'تركي': 'TRY', 'ليره': 'TRY', 'try': 'TRY',
    'عماني': 'OMR', 'omr': 'OMR',
    'بحريني': 'BHD', 'bhd': 'BHD'
};

let _ratesCache = { at: 0, rates: null, updated: '' };
async function getRates() {
    if (_ratesCache.rates && Date.now() - _ratesCache.at < 30 * 60 * 1000) return _ratesCache;
    const res = await axios.get('https://open.er-api.com/v6/latest/USD', { timeout: 8000 });
    if (res.data?.rates) {
        _ratesCache = { at: Date.now(), rates: res.data.rates, updated: res.data.time_last_update_utc || '' };
    }
    return _ratesCache;
}

// ═══════════════════════════════════════════════════
// 3) نظام AFK (مشغول) — للجروبات فقط ومنفصل تماماً عن "الرد التلقائي (AI)" في الخاص
//    مخزن حسب البوت + العضو + الجروب لمنع أي تداخل بين البوتات أو المحادثات
const afkUsers = new Map(); // `${botKey}_${from}_${cleanNum}` -> { reason, since, name }
const MAX_AFK_USERS = 200;

function getAfkBotKey(conn) {
    return conn?.isSubBot
        ? (conn.subBotPhone || getCleanNumber(conn.user?.id) || 'sub')
        : 'main';
}

function formatAfkDuration(ms) {
    const mins = Math.floor(ms / 60000);
    if (mins < 1) return 'أقل من دقيقة';
    const hrs = Math.floor(mins / 60);
    if (hrs > 0) return `${hrs} ساعة و ${mins % 60} دقيقة`;
    return `${mins} دقيقة`;
}

// ═══════════════════════════════════════════════════
// 4) أسماء الله الحسنى + الحكم
// ═══════════════════════════════════════════════════
const ASMA_ALLAH =
`✨ *أسماء الله الحسنى الـ 99* ✨
─── 𖤐 ──── 𖤐 ───
1- الله | 2- الرحمن | 3- الرحيم | 4- الملك | 5- القدوس
6- السلام | 7- المؤمن | 8- المهيمن | 9- العزيز | 10- الجبار
11- المتكبر | 12- الخالق | 13- البارئ | 14- المصور | 15- الغفار
16- القهار | 17- الوهاب | 18- الرزاق | 19- الفتاح | 20- العليم
21- القابض | 22- الباسط | 23- الخافض | 24- الرافع | 25- المعز
26- المذل | 27- السميع | 28- البصير | 29- الحكم | 30- العدل
31- اللطيف | 32- الخبير | 33- الحليم | 34- العظيم | 35- الغفور
36- الشكور | 37- العلي | 38- الكبير | 39- الحفيظ | 40- المقيت
41- الحسيب | 42- الجليل | 43- الكريم | 44- الرقيب | 45- المجيب
46- الواسع | 47- الحكيم | 48- الودود | 49- المجيد | 50- الباعث
51- الشهيد | 52- الحق | 53- الوكيل | 54- القوي | 55- المتين
56- الولي | 57- الحميد | 58- المحصي | 59- المبدئ | 60- المعيد
61- المحيي | 62- المميت | 63- الحي | 64- القيوم | 65- الواجد
66- الماجد | 67- الواحد | 68- الأحد | 69- الصمد | 70- القادر
71- المقتدر | 72- المقدم | 73- المؤخر | 74- الأول | 75- الآخر
76- الظاهر | 77- الباطن | 78- الوالي | 79- المتعالي | 80- البر
81- التواب | 82- المنتقم | 83- العفو | 84- الرؤوف | 85- مالك الملك
86- ذو الجلال والإكرام | 87- المقسط | 88- الجامع | 89- الغني | 90- المغني
91- المانع | 92- الضار | 93- النافع | 94- النور | 95- الهادي
96- البديع | 97- الباقي | 98- الوارث | 99- الرشيد | الصبور 🤍`;

const WISDOMS = [
    'لا تنتظر الفرصة، اصنعها بنفسك خطوة بخطوة. ✨',
    'النجاح ليس عدم الفشل، بل الاستمرار رغم الفشل. 💪',
    'من يزرع المعروف يحصد الشكر والبركة في حياته. 🌱',
    'الهدوء عند الغضب قوة لا يملكها إلا العظماء. 🧠',
    'وقتك أثمن ما تملك، استثمره فيما يقربك من أهدافك. ⏳',
    'القناعة كنز لا يفنى، والطموح وقود لا ينطفئ. 🔥',
    'اختر أصدقاءك بعناية، فالمرء على دين خليله. 🤝',
    'كل يوم جديد هو فرصة ثانية لتصبح نسخة أفضل من نفسك. ☀️',
    'الكلمة الطيبة صدقة وتفتح أبواباً مغلقة. 🤍',
    'لا تقارن بدايتك بموسم حصاد غيرك، لكل إنسان توقيته. 🌟'
];

export async function checkAfkMentionsAndReturn({
    mek,
    currentConn,
    from,
    sender,
    rawBody,
    isRealGroup = false,
    botName = 'شادو بوت'
}) {
    // 🚫 AFK يعمل في الجروبات فقط — لا يتدخل في الخاص أبداً (الخاص مخصص لـ "الرد التلقائي AI")
    if (!isRealGroup || !from || !from.endsWith('@g.us')) return;
    const sNum = getCleanNumber(sender);
    if (!sNum) return;

    const botKey = getAfkBotKey(currentConn);
    const senderKey = `${botKey}_${from}_${sNum}`;

    // 1. إذا كان المرسل في وضع AFK وكتب رسالة جديدة (ليست أمر مشغول نفسه) -> نلغيه تلقائياً
    const norm = normalizeAr(rawBody);
    if (afkUsers.has(senderKey) && !/^(?:\.|\/|!)?(?:مشغول|افك|afk)(?:\s|$)/i.test(norm)) {
        const info = afkUsers.get(senderKey);
        afkUsers.delete(senderKey);
        const dur = formatAfkDuration(Date.now() - info.since);
        await currentConn.sendMessage(from, {
            text: `👋 *أهلاً بعودتك @${sNum}!* ✨\nتم إلغاء وضع الانشغال (AFK) تلقائياً في الجروب (كنت مشغول لمدة *${dur}*).`,
            mentions: [sender]
        }, { quoted: mek }).catch(() => {});
    }

    // 2. إذا منشن أو رد على شخص مشغول -> نبلغه تلقائياً
    const ctx = mek.message?.extendedTextMessage?.contextInfo;
    const targets = new Set();
    if (Array.isArray(ctx?.mentionedJid)) ctx.mentionedJid.forEach(j => targets.add(j));
    if (ctx?.participant) targets.add(ctx.participant);

    for (const tj of targets) {
        const tNum = getCleanNumber(tj);
        if (!tNum || tNum === sNum) continue;
        const afk = afkUsers.get(`${botKey}_${from}_${tNum}`);
        if (afk) {
            const dur = formatAfkDuration(Date.now() - afk.since);
            await currentConn.sendMessage(from, {
                text:
                    `💤 *@${tNum} مشغول حالياً (AFK)* — *${botName}*\n` +
                    `📝 *السبب:* ${afk.reason}\n` +
                    `⏱️ *منذ:* ${dur}`,
                mentions: [tj]
            }, { quoted: mek }).catch(() => {});
            break;
        }
    }
}

export async function handleShadowToolsCommands({
    mek,
    currentConn,
    from,
    sender,
    pushName,
    normalizedBody,
    rawBody,
    isRealGroup = false,
    botName = 'شادو بوت',
    respondWithStrictTiming
}) {
    const norm = normalizeAr(normalizedBody || rawBody);
    const replyText = async (emoji, text, mentions = []) => {
        await respondWithStrictTiming(emoji, async () => {
            await currentConn.sendMessage(from, mentions.length ? { text, mentions } : { text }, { quoted: mek });
        });
    };

    // 1. أمر طقس [المدينة]
    const wxMatch = (rawBody || '').trim().match(/^(?:\.|\/|!)?(?:طقس|الطقس|الجو|حاله\s*الجو|حالة\s*الجو|weather)(?:\s+([\s\S]+))?$/i);
    if (wxMatch) {
        const city = (wxMatch[1] || 'القاهرة').trim();
        await respondWithStrictTiming('🌤️', async () => {
            try {
                const w = await fetchWeatherSummary(city);
                if (!w) {
                    await currentConn.sendMessage(from, { text: `❌ لم أجد مدينة باسم *${city}*، جرب كتابة اسم المدينة بشكل أوضح.` }, { quoted: mek });
                    return;
                }
                const text =
                    `🌤️ *حالة الطقس الآن — ${w.city}${w.country ? ` (${w.country})` : ''}*\n` +
                    `─── 𖤐 ──── 𖤐 ───\n` +
                    `🌡️ *الحرارة الآن:* ${w.temp}°C (المحسوسة: ${w.feelsLike}°C)\n` +
                    `☁️ *الحالة:* ${w.condition}\n` +
                    `💧 *الرطوبة:* ${w.humidity}% | 💨 *الرياح:* ${w.wind} كم/س\n` +
                    (w.maxToday != null ? `📊 *اليوم:* العظمى ${w.maxToday}°C / الصغرى ${w.minToday}°C\n` : '') +
                    (w.rainProb != null ? `🌧️ *احتمال المطر:* ${w.rainProb}%\n` : '') +
                    (w.maxTomorrow != null ? `📅 *غداً:* العظمى ${w.maxTomorrow}°C / الصغرى ${w.minTomorrow}°C\n` : '') +
                    `─── 𖤐 ──── 𖤐 ───\n` +
                    `⚡ *${botName}*`;
                await currentConn.sendMessage(from, { text }, { quoted: mek });
            } catch (err) {
                console.error('[Shadow Weather Error]:', err?.message || err);
                await currentConn.sendMessage(from, { text: '❌ تعذر جلب حالة الطقس حالياً، جرب بعد لحظات.' }, { quoted: mek });
            }
        });
        return true;
    }

    // 2. أمر عملة [المبلغ] [من] [إلى]
    const curMatch = (rawBody || '').trim().match(/^(?:\.|\/|!)?(?:عمله|عملة|اسعار\s*العملات|أسعار\s*العملات|صرف|دولار)(?:\s+([\s\S]+))?$/i);
    if (curMatch) {
        const argStr = (curMatch[1] || '').trim();
        await respondWithStrictTiming('💱', async () => {
            try {
                const { rates } = await getRates();
                if (!rates) throw new Error('تعذر جلب الأسعار');

                // لو مفيش تفاصيل -> اعرض أسعار أشهر العملات مقابل الجنيه المصري
                if (!argStr) {
                    const egp = rates.EGP;
                    const fmt = (code) => rates[code] ? (egp / rates[code]).toFixed(2) : '—';
                    await currentConn.sendMessage(from, {
                        text:
                            `💱 *أسعار العملات الحية مقابل الجنيه المصري — ${botName}*\n` +
                            `─── 𖤐 ──── 𖤐 ───\n` +
                            `🇺🇸 *1 دولار (USD):* ${egp.toFixed(2)} ج.م\n` +
                            `🇪🇺 *1 يورو (EUR):* ${fmt('EUR')} ج.م\n` +
                            `🇸🇦 *1 ريال سعودي (SAR):* ${fmt('SAR')} ج.م\n` +
                            `🇦🇪 *1 درهم إماراتي (AED):* ${fmt('AED')} ج.م\n` +
                            `🇰🇼 *1 دينار كويتي (KWD):* ${fmt('KWD')} ج.م\n` +
                            `🇬🇧 *1 جنيه إسترليني (GBP):* ${fmt('GBP')} ج.م\n` +
                            `─── 𖤐 ──── 𖤐 ───\n` +
                            `💡 للتحويل المباشر: *عملة 100 دولار مصري*`
                    }, { quoted: mek });
                    return;
                }

                const tokens = argStr.split(/\s+/);
                let amount = parseFloat(tokens[0]);
                let fromTok = tokens[1] || 'دولار';
                let toTok = tokens[2] || 'مصري';
                if (isNaN(amount)) {
                    amount = 1;
                    fromTok = tokens[0];
                    toTok = tokens[1] || 'مصري';
                }
                const fromCode = CURRENCY_ALIASES[normalizeAr(fromTok)] || fromTok.toUpperCase();
                const toCode = CURRENCY_ALIASES[normalizeAr(toTok)] || toTok.toUpperCase();
                if (!rates[fromCode] || !rates[toCode]) {
                    await currentConn.sendMessage(from, {
                        text: `❌ عملة غير معروفة! جرب مثال:\n• *عملة 100 دولار مصري*\n• *عملة 500 ريال مصري*\n• *عملة 50 يورو دولار*`
                    }, { quoted: mek });
                    return;
                }
                const result = (amount / rates[fromCode]) * rates[toCode];
                await currentConn.sendMessage(from, {
                    text:
                        `💱 *محوّل العملات — ${botName}*\n` +
                        `─── 𖤐 ──── 𖤐 ───\n` +
                        `💵 *${amount.toLocaleString('en-US')} ${fromCode}*  =  *${result.toFixed(2)} ${toCode}* ✨`
                }, { quoted: mek });
            } catch (err) {
                console.error('[Shadow Currency Error]:', err?.message || err);
                await currentConn.sendMessage(from, { text: '❌ تعذر جلب أسعار العملات حالياً.' }, { quoted: mek });
            }
        });
        return true;
    }

    // 3. أمر اختصار [الرابط]
    const shortMatch = (rawBody || '').trim().match(/^(?:\.|\/|!)?(?:اختصار|اختصر|short)(?:\s+([\s\S]+))?$/i);
    if (shortMatch) {
        const url = (shortMatch[1] || '').trim();
        if (!/^https?:\/\/\S+$/i.test(url)) {
            await replyText('🔗', `🔗 *اختصار الروابط — ${botName}*\n📌 *الاستخدام:* *اختصار https://example.com*`);
            return true;
        }
        await respondWithStrictTiming('🔗', async () => {
            try {
                const res = await axios.get(`https://tinyurl.com/api-create.php?url=${encodeURIComponent(url)}`, { timeout: 10000 });
                const shortUrl = String(res.data || '').trim();
                if (!shortUrl.startsWith('http')) throw new Error('فشل الاختصار');
                await currentConn.sendMessage(from, {
                    text: `✅ *تم اختصار الرابط — ${botName}*\n🔗 ${shortUrl}`
                }, { quoted: mek });
            } catch (_) {
                await currentConn.sendMessage(from, { text: '❌ تعذر اختصار الرابط حالياً.' }, { quoted: mek });
            }
        });
        return true;
    }

    // 4. أمر باركود [النص/الرابط]
    const qrMatch = (rawBody || '').trim().match(/^(?:\.|\/|!)?(?:باركود|كيو\s*ار|qr)(?:\s+([\s\S]+))?$/i);
    if (qrMatch) {
        const content = (qrMatch[1] || '').trim();
        if (!content) {
            await replyText('📱', `📱 *إنشاء باركود (QR) — ${botName}*\n📌 *الاستخدام:* *باركود https://shadow-bott.web.app* أو أي نص.`);
            return true;
        }
        await respondWithStrictTiming('📱', async () => {
            try {
                const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=512x512&margin=16&data=${encodeURIComponent(content.slice(0, 600))}`;
                const res = await axios.get(qrUrl, { responseType: 'arraybuffer', timeout: 12000 });
                await currentConn.sendMessage(from, {
                    image: Buffer.from(res.data),
                    caption: `📱 *تم إنشاء الباركود — ${botName}* ✨`
                }, { quoted: mek });
            } catch (_) {
                await currentConn.sendMessage(from, { text: '❌ تعذر إنشاء الباركود حالياً.' }, { quoted: mek });
            }
        });
        return true;
    }

    // 5. أمر مشغول [السبب] (AFK — للجروبات فقط ومنفصل تماماً عن "الرد التلقائي AI" للخاص)
    const afkMatch = (rawBody || '').trim().match(/^(?:\.|\/|!)?(?:مشغول|افك|afk)(?:\s+([\s\S]+))?$/i);
    if (afkMatch) {
        if (!isRealGroup || !from || !from.endsWith('@g.us')) {
            await replyText(
                'ℹ️',
                `💤 أمر *مشغول (AFK)* مخصص **للجروبات فقط** (يرد لما حد يعملك منشن جوه الجروب).\n\n` +
                `🤖 أما للرد بالذكاء الاصطناعي في **الخاص** استخدم أمر:\n*الرد التلقائي*`
            );
            return true;
        }
        const sNum = getCleanNumber(sender);
        const botKey = getAfkBotKey(currentConn);
        const reason = (afkMatch[1] || 'مشغول حالياً وهرد أول ما أفضى').trim().slice(0, 120);
        afkUsers.set(`${botKey}_${from}_${sNum}`, { reason, since: Date.now(), name: pushName || sNum });
        while (afkUsers.size > MAX_AFK_USERS) afkUsers.delete(afkUsers.keys().next().value);
        await replyText(
            '💤',
            `💤 *تم تفعيل وضع الانشغال (AFK) في هذا الجروب لـ @${sNum}*\n` +
            `📝 *السبب:* ${reason}\n` +
            `📌 أي شخص هيعملك منشن في الجروب ده هرد عليه تلقائياً، ولما ترجع تكتب أي رسالة هيتلغي تلقائي!`,
            [sender]
        );
        return true;
    }

    // 6. أمر بنج
    if (/^(?:\.|\/|!)?(?:بنج|بينج|سرعه|سرعة|ping)$/i.test(norm)) {
        const t0 = Date.now();
        const memMB = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
        const heapMB = (process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(1);
        const upSec = Math.floor(process.uptime());
        const hrs = Math.floor(upSec / 3600);
        const mins = Math.floor((upSec % 3600) / 60);
        const secs = upSec % 60;
        const speed = Math.max(1, Date.now() - t0);
        await replyText(
            '⚡',
            `⚡ *فحص سرعة وأداء ${botName}* 🚀\n` +
            `─── 𖤐 ──── 𖤐 ───\n` +
            `📶 *الاستجابة:* ${speed} ms\n` +
            `⏱️ *مدة التشغيل:* ${hrs} س ${mins} د ${secs} ث\n` +
            `🧠 *الرام (Heap / RSS):* ${heapMB} MB / ${memMB} MB\n` +
            `🟢 *الحالة:* شغال بكامل طاقته!`
        );
        return true;
    }

    // 7. أمر اسماء الله
    if (/^(?:\.|\/|!)?(?:اسماء\s*الله|أسماء\s*الله|اسماء\s*الله\s*الحسني|اسماء\s*الله\s*الحسنى)$/i.test(norm)) {
        await replyText('🤍', `${ASMA_ALLAH}\n\n⚡ *${botName}*`);
        return true;
    }

    // 8. أمر حكمة
    if (/^(?:\.|\/|!)?(?:حكمه|حكمة|مقوله|مقولة)$/i.test(norm)) {
        const w = WISDOMS[Math.floor(Math.random() * WISDOMS.length)];
        await replyText(
            '📜',
            `📜 *حكمة اليوم — ${botName}*\n` +
            `─── 𖤐 ──── 𖤐 ───\n` +
            `« ${w} »`
        );
        return true;
    }

    return false;
}
