// plugins/shadow-games.js
// 🎮 ألعاب شادو بوت الإضافية: تحدي | عواصم | فكك | قنبلة | توب
import { loadDB, modifyUserPoints, getCleanNumber } from '../core/points.js';

function normalizeAr(text) {
    if (!text) return '';
    return String(text).trim().toLowerCase()
        .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
        .replace(/[أإآ]/g, 'ا')
        .replace(/ة/g, 'ه')
        .replace(/ى/g, 'ي')
        .replace(/\s+/g, ' ');
}

function getScopeKey(conn, from) {
    const botKey = conn?.isSubBot
        ? (conn.subBotPhone || getCleanNumber(conn.user?.id) || 'sub')
        : 'main';
    return `${botKey}_${from}`;
}

// ═══════════════════════════════════════════════════
// 1) بيانات لعبة التحدي
// ═══════════════════════════════════════════════════
const DARE_CHALLENGES = [
    'ابعت آخر صورة في معرضك (أو اعترف ليه مش عايز 😅)',
    'غيّر اسمك أو البايو في البروفايل لـ "أسطورة شادو بوت" لمدة 10 دقايق 👑',
    'ابعت فويس تقول فيه جملة مضحكة بأعلى حماس 🎤😂',
    'اعمل منشن لأكتر شخص بتثق فيه في الجروب وقوله كلمة حلوة 💙',
    'اكتب الـ 3 رسائل الجايين بدون استخدام حرف الألف (أ / ا) نهائياً! 🚫',
    'احكي أطرف موقف محرج حصلك في حياتك 😂',
    'اختار عضو في الجروب وامدحه في 3 سطور بدون توقف ✨',
    'تحدي سرعة: اكتب اسم 5 دول تبدأ بحرف الميم في رسالة واحدة خلال 20 ثانية ⏱️',
    'جاوب بصراحة: مين أكتر شخص نشيط ودمه خفيف في الجروب من وجهة نظرك؟ 👀',
    'ابعت 3 إيموجي يعبّروا عن حالتك النفسية دلوقتي بدون ولا كلمة 🎭',
    'اكتب جملة مفيدة من 5 كلمات كلهم يبدأوا بحرف السين! ✍️',
    'اعترف بحاجة عملتها ومحدش في الجروب يعرفها 🤫',
    'اعمل منشن لشخص وقوله أغرب حاجة بتعجبك فيه 🌟',
    'ابعت رسالة بتقول فيها "أنا أعترف إني بخسر دايماً" وخليها في الشات 😂',
    'غني سطر واحد من أغنيتك المفضلة في فويس 5 ثواني 🎵'
];

// ═══════════════════════════════════════════════════
// 2) بيانات لعبة العواصم
// ═══════════════════════════════════════════════════
const CAPITALS_LIST = [
    { country: 'مصر 🇪🇬', answers: ['القاهرة', 'القاهره'] },
    { country: 'السعودية 🇸🇦', answers: ['الرياض'] },
    { country: 'الإمارات 🇦🇪', answers: ['أبوظبي', 'ابوظبي', 'ابو ظبي'] },
    { country: 'المغرب 🇲🇦', answers: ['الرباط'] },
    { country: 'الجزائر 🇩🇿', answers: ['الجزائر', 'الجزاير'] },
    { country: 'تونس 🇹🇳', answers: ['تونس'] },
    { country: 'الأردن 🇯🇴', answers: ['عمان'] },
    { country: 'فلسطين 🇵🇸', answers: ['القدس'] },
    { country: 'لبنان 🇱🇧', answers: ['بيروت'] },
    { country: 'سوريا 🇸🇾', answers: ['دمشق'] },
    { country: 'العراق 🇮🇶', answers: ['بغداد'] },
    { country: 'الكويت 🇰🇼', answers: ['الكويت'] },
    { country: 'قطر 🇶🇦', answers: ['الدوحة', 'الدوحه'] },
    { country: 'البحرين 🇧🇭', answers: ['المنامة', 'المنامه'] },
    { country: 'عمان 🇴🇲', answers: ['مسقط'] },
    { country: 'اليمن 🇾🇪', answers: ['صنعاء'] },
    { country: 'السودان 🇸🇩', answers: ['الخرطوم'] },
    { country: 'ليبيا 🇱🇾', answers: ['طرابلس'] },
    { country: 'موريتانيا 🇲🇷', answers: ['نواكشوط'] },
    { country: 'الصومال 🇸🇴', answers: ['مقديشو'] },
    { country: 'فرنسا 🇫🇷', answers: ['باريس'] },
    { country: 'إيطاليا 🇮🇹', answers: ['روما'] },
    { country: 'إسبانيا 🇪🇸', answers: ['مدريد'] },
    { country: 'ألمانيا 🇩🇪', answers: ['برلين'] },
    { country: 'بريطانيا 🇬🇧', answers: ['لندن'] },
    { country: 'اليابان 🇯🇵', answers: ['طوكيو'] },
    { country: 'الصين 🇨🇳', answers: ['بكين'] },
    { country: 'روسيا 🇷🇺', answers: ['موسكو'] },
    { country: 'تركيا 🇹🇷', answers: ['أنقرة', 'انقرة', 'انقره'] },
    { country: 'البرازيل 🇧🇷', answers: ['برازيليا'] },
    { country: 'الأرجنتين 🇦🇷', answers: ['بوينس آيرس', 'بوينس ايرس'] },
    { country: 'كندا 🇨🇦', answers: ['أوتاوا', 'اوتاوا'] },
    { country: 'أستراليا 🇦🇺', answers: ['كانبرا'] },
    { country: 'الهند 🇮🇳', answers: ['نيودلهي', 'دلهي'] },
    { country: 'كوريا الجنوبية 🇰🇷', answers: ['سيول', 'سول'] },
    { country: 'البرتغال 🇵🇹', answers: ['لشبونة', 'لشبونه'] },
    { country: 'هولندا 🇳🇱', answers: ['أمستردام', 'امستردام'] },
    { country: 'اليونان 🇬🇷', answers: ['أثينا', 'اثينا'] },
    { country: 'سويسرا 🇨🇭', answers: ['برن'] },
    { country: 'المكسيك 🇲🇽', answers: ['مكسيكو', 'مكسيكو سيتي'] },
    { country: 'الولايات المتحدة 🇺🇸', answers: ['واشنطن'] }
];

// ═══════════════════════════════════════════════════
// 3) بيانات لعبة فكك
// ═══════════════════════════════════════════════════
const DISMANTLE_WORDS = [
    'برمجة', 'مستقبل', 'بطولة', 'شجاعة', 'مغامرة', 'سعادة', 'صداقة', 'تكنولوجيا',
    'انترنت', 'جوال', 'مكتبة', 'مدرسة', 'جامعة', 'مستشفى', 'طائرة', 'سفينة',
    'قطار', 'سيارة', 'ملعب', 'مباراة', 'كوكب', 'مجرة', 'نجوم', 'قمر',
    'شمس', 'بحر', 'محيط', 'صحراء', 'غابة', 'جبل', 'بركان', 'شلال',
    'عاصفة', 'مطر', 'ثلج', 'ربيع', 'خريف', 'شتاء', 'صيف', 'فراشة',
    'صقر', 'أسد', 'فهد', 'دلفين', 'بطريق', 'كنغر', 'تمساح', 'ثعبان',
    'شوكولاتة', 'قهوة', 'فراولة', 'بطيخ', 'مانجو', 'برتقال', 'تفاحة', 'موز',
    'كمبيوتر', 'لوحة', 'شاشة', 'سماعة', 'كاميرا', 'ميكروفون', 'ساعة', 'خريطة',
    'أسطورة', 'إمبراطور', 'محارب', 'فارس', 'ساحر', 'تنين', 'قلعة', 'كنز'
];

// ═══════════════════════════════════════════════════
// حالات الألعاب النشطة (محدودة في الرام)
// ═══════════════════════════════════════════════════
const activeCapitals = new Map();  // scope -> { item, timeout, startedAt }
const activeDismantle = new Map(); // scope -> { word, spaced, timeout, startedAt }
const activeBombs = new Map();     // scope -> { stage, owner, players, holder, timer }

const MAX_ACTIVE_GAMES = 80;
function pruneMap(map) {
    while (map.size > MAX_ACTIVE_GAMES) {
        const firstKey = map.keys().next().value;
        const entry = map.get(firstKey);
        if (entry?.timeout) clearTimeout(entry.timeout);
        if (entry?.timer) clearTimeout(entry.timer);
        map.delete(firstKey);
    }
}

function dismantleWord(word) {
    return Array.from(word.trim()).join(' ');
}

function clearBombGame(scope) {
    const g = activeBombs.get(scope);
    if (g?.timer) clearTimeout(g.timer);
    activeBombs.delete(scope);
}

async function scheduleBombExplosion(scope, conn, from, botName) {
    const g = activeBombs.get(scope);
    if (!g) return;
    if (g.timer) clearTimeout(g.timer);
    const ms = 18000 + Math.floor(Math.random() * 14000); // 18-32 ثانية
    g.timer = setTimeout(async () => {
        const cur = activeBombs.get(scope);
        if (!cur || cur.stage !== 'playing') return;
        const loser = cur.holder;
        const loserNum = getCleanNumber(loser);
        cur.players = cur.players.filter(p => p !== loser);

        if (cur.players.length <= 1) {
            const winner = cur.players[0];
            clearBombGame(scope);
            if (winner) {
                const winNum = getCleanNumber(winner);
                const pts = modifyUserPoints(winner, 250);
                await conn.sendMessage(from, {
                    text:
                        `💥 *بووووم!! انفجرت القنبلة في @${loserNum}!* 💀\n\n` +
                        `🏆 *الفائز باللعبة:* @${winNum} 👑\n` +
                        `💰 *الجائزة:* +250 نقطة (رصيدك: ${pts.points})\n` +
                        `⚡ *${botName}*`,
                    mentions: [loser, winner]
                }).catch(() => {});
            } else {
                await conn.sendMessage(from, {
                    text: `💥 *انفجرت القنبلة وانتهت اللعبة!*`
                }).catch(() => {});
            }
            return;
        }

        // اختيار حامل جديد للقنبلة من الباقين
        cur.holder = cur.players[Math.floor(Math.random() * cur.players.length)];
        const nextNum = getCleanNumber(cur.holder);
        await conn.sendMessage(from, {
            text:
                `💥 *بووووم!! القنبلة انفجرت في @${loserNum} وخرج من اللعبة!* 💀\n` +
                `👥 *الباقي:* ${cur.players.length} لاعبين\n\n` +
                `💣 القنبلة الآن في يد: @${nextNum}\n` +
                `⚡ اكتب *مرر @منشن* (أو *مرر* عشوائي) بسرعة قبل ما تنفجر!`,
            mentions: [loser, cur.holder]
        }).catch(() => {});

        scheduleBombExplosion(scope, conn, from, botName);
    }, ms);
    g.timer.unref?.();
}

export async function handleShadowGamesCommands({
    mek,
    currentConn,
    from,
    sender,
    pushName,
    normalizedBody,
    rawBody,
    isRealGroup,
    botName = 'شادو بوت',
    respondWithStrictTiming
}) {
    const scope = getScopeKey(currentConn, from);
    const norm = normalizeAr(normalizedBody || rawBody);
    const replyText = async (emoji, text, mentions = []) => {
        await respondWithStrictTiming(emoji, async () => {
            await currentConn.sendMessage(from, mentions.length ? { text, mentions } : { text }, { quoted: mek });
        });
    };

    // ═══════════════════════════════════════════════════
    // A) التحقق من إجابات الألعاب الجارية (عواصم / فكك / قنبلة)
    // ═══════════════════════════════════════════════════

    // 1. إجابة لعبة عواصم
    const capGame = activeCapitals.get(scope);
    if (capGame) {
        if (/^(?:تلميح\s*عواصم|تلميح)$/i.test(norm)) {
            const firstAns = capGame.item.answers[0];
            await replyText('💡', `💡 *تلميح عواصم:* العاصمة تبدأ بحرف *(${firstAns[0]})* وتتكون من *${firstAns.length}* حروف!`);
            return true;
        }
        if (/^(?:استسلام\s*عواصم|الغاء\s*عواصم|انسحاب\s*عواصم)$/i.test(norm)) {
            clearTimeout(capGame.timeout);
            activeCapitals.delete(scope);
            await replyText('🏳️', `🏳️ *تم إنهاء جولة العواصم*\n✅ الإجابة الصحيحة لعاصمة *${capGame.item.country}* هي: *${capGame.item.answers[0]}*`);
            return true;
        }
        const matched = capGame.item.answers.some(a => normalizeAr(a) === norm);
        if (matched) {
            clearTimeout(capGame.timeout);
            activeCapitals.delete(scope);
            const pts = modifyUserPoints(sender, 150, pushName);
            const sNum = getCleanNumber(sender);
            await replyText(
                '🎉',
                `🎉 *إجابة صحيحة يا بطل!* 🌍✨\n\n` +
                `👤 *الفائز:* @${sNum}\n` +
                `🏛️ *العاصمة:* ${capGame.item.answers[0]}\n` +
                `💰 *الجائزة:* +150 نقطة (رصيدك: ${pts.points})\n` +
                `⚡ *${botName}*`,
                [sender]
            );
            return true;
        }
    }

    // 2. إجابة لعبة فكك
    const disGame = activeDismantle.get(scope);
    if (disGame) {
        if (/^(?:استسلام\s*فكك|الغاء\s*فكك|انسحاب\s*فكك)$/i.test(norm)) {
            clearTimeout(disGame.timeout);
            activeDismantle.delete(scope);
            await replyText('🏳️', `🏳️ *تم إنهاء جولة فكك*\n✅ التفكيك الصحيح: *${disGame.spaced}*`);
            return true;
        }
        if (normalizeAr(rawBody) === normalizeAr(disGame.spaced)) {
            clearTimeout(disGame.timeout);
            activeDismantle.delete(scope);
            const elapsed = ((Date.now() - disGame.startedAt) / 1000).toFixed(1);
            const pts = modifyUserPoints(sender, 150, pushName);
            const sNum = getCleanNumber(sender);
            await replyText(
                '⚡',
                `⚡ *برافو! تفكيك صحيح وسريع!* 🧩✨\n\n` +
                `👤 *الفائز:* @${sNum}\n` +
                `⏱️ *الوقت:* ${elapsed} ثانية\n` +
                `💰 *الجائزة:* +150 نقطة (رصيدك: ${pts.points})\n` +
                `⚡ *${botName}*`,
                [sender]
            );
            return true;
        }
    }

    // 3. تفاعل لعبة قنبلة (انضمام / ابدأ / مرر / ايقاف قنبلة)
    const bombGame = activeBombs.get(scope);
    if (bombGame) {
        if (/^(?:ايقاف\s*قنبله|الغاء\s*قنبله|وقف\s*قنبله)$/i.test(norm)) {
            clearBombGame(scope);
            await replyText('🛑', `🛑 *تم إلغاء لعبة القنبلة!*`);
            return true;
        }
        if (bombGame.stage === 'lobby' && /^(?:انضمام|انضم|دخلني|انا)$/i.test(norm)) {
            if (bombGame.players.includes(sender)) {
                await replyText('⚠️', `⚠️ أنت منضم بالفعل في لعبة القنبلة! (${bombGame.players.length} لاعبين)`);
                return true;
            }
            if (bombGame.players.length >= 15) {
                await replyText('⚠️', `⚠️ وصلت اللعبة للحد الأقصى (15 لاعب).`);
                return true;
            }
            bombGame.players.push(sender);
            const sNum = getCleanNumber(sender);
            await replyText(
                '💣',
                `✅ انضم @${sNum} للعبة القنبلة!\n👥 العدد الآن: *${bombGame.players.length}* لاعبين\n` +
                (bombGame.players.length >= 2 ? `🚀 اكتب *ابدأ قنبلة* للانطلاق الآن!` : `⏳ محتاجين لاعب كمان على الأقل!`),
                [sender]
            );
            return true;
        }
        if (bombGame.stage === 'lobby' && /^(?:ابدا\s*قنبله|ابدأ\s*قنبله|بدء\s*قنبله)$/i.test(norm)) {
            if (bombGame.players.length < 2) {
                await replyText('⚠️', `⚠️ محتاجين على الأقل *لاعبين* للبدء! اكتبوا *انضمام* أولاً.`);
                return true;
            }
            bombGame.stage = 'playing';
            bombGame.holder = bombGame.players[Math.floor(Math.random() * bombGame.players.length)];
            const hNum = getCleanNumber(bombGame.holder);
            await replyText(
                '🔥',
                `🔥 *بدأت لعبة القنبلة!* 💣\n` +
                `👥 *اللاعبون:* ${bombGame.players.length}\n\n` +
                `💣 القنبلة الآن في يد: @${hNum}\n` +
                `⚡ اكتب *مرر @منشن* أو *مرر* لتمريرها بسرعة قبل ما تنفجر!`,
                [bombGame.holder]
            );
            scheduleBombExplosion(scope, currentConn, from, botName);
            return true;
        }
        if (bombGame.stage === 'playing' && /^(?:مرر|ارمي|ابعت)(?:\s|$)/i.test(norm)) {
            if (sender !== bombGame.holder) return false;
            const ctxInfo = mek.message?.extendedTextMessage?.contextInfo;
            const mentioned = ctxInfo?.mentionedJid?.[0] || ctxInfo?.participant || '';
            let target = '';
            if (mentioned && bombGame.players.includes(mentioned) && mentioned !== sender) {
                target = mentioned;
            } else {
                const others = bombGame.players.filter(p => p !== sender);
                target = others[Math.floor(Math.random() * others.length)];
            }
            bombGame.holder = target;
            const fromNum = getCleanNumber(sender);
            const toNum = getCleanNumber(target);
            await replyText(
                '💣',
                `💨 @${fromNum} مرّر القنبلة إلى @${toNum}!\n⚡ بسرعة اكتب *مرر* قبل ما تنفجر فيك! 💣🔥`,
                [sender, target]
            );
            return true;
        }
    }

    // ═══════════════════════════════════════════════════
    // B) أوامر بدء الألعاب
    // ═══════════════════════════════════════════════════

    // 1. أمر تحدي
    if (/^(?:\.|\/|!)?(?:تحدي|dare)(?:\s|$)/i.test(norm)) {
        const ctxInfo = mek.message?.extendedTextMessage?.contextInfo;
        const target = ctxInfo?.mentionedJid?.[0] || ctxInfo?.participant || sender;
        const tNum = getCleanNumber(target);
        const dare = DARE_CHALLENGES[Math.floor(Math.random() * DARE_CHALLENGES.length)];
        await replyText(
            '⚔️',
            `⚔️ *تحدي جديد — ${botName}* 🔥\n` +
            `─── 𖤐 ──── 𖤐 ───\n` +
            `👤 *المتحدَّى:* @${tNum}\n` +
            `🎯 *التحدي:*\n${dare}\n` +
            `─── 𖤐 ──── 𖤐 ───\n` +
            `💡 اكتب *تحدي @منشن* عشان تتحدى صاحبك!`,
            [target]
        );
        return true;
    }

    // 2. أمر عواصم
    if (/^(?:\.|\/|!)?(?:عواصم|عاصمه|عاصمة)$/i.test(norm)) {
        if (activeCapitals.has(scope)) {
            const cur = activeCapitals.get(scope);
            await replyText('🌍', `⚠️ فيه جولة عواصم شغالة بالفعل!\n🏛️ ما هي عاصمة *${cur.item.country}*؟\n💡 اكتب *تلميح عواصم* أو *استسلام عواصم*.`);
            return true;
        }
        const item = CAPITALS_LIST[Math.floor(Math.random() * CAPITALS_LIST.length)];
        const timeout = setTimeout(async () => {
            if (!activeCapitals.has(scope)) return;
            activeCapitals.delete(scope);
            await currentConn.sendMessage(from, {
                text: `⏰ *انتهى وقت جولة العواصم!*\n✅ عاصمة *${item.country}* هي: *${item.answers[0]}*`
            }).catch(() => {});
        }, 45000);
        timeout.unref?.();
        activeCapitals.set(scope, { item, timeout, startedAt: Date.now() });
        pruneMap(activeCapitals);

        await replyText(
            '🌍',
            `🌍 *لعبة العواصم — ${botName}* 🏛️\n` +
            `─── 𖤐 ──── 𖤐 ───\n` +
            `❓ ما هي عاصمة دولة: *${item.country}* ؟\n\n` +
            `⏱️ *الوقت:* 45 ثانية\n` +
            `💰 *الجائزة:* +150 نقطة\n` +
            `💡 للمساعدة: *تلميح عواصم* | للانسحاب: *استسلام عواصم*`
        );
        return true;
    }

    // 3. أمر فكك
    if (/^(?:\.|\/|!)?(?:فكك|تفكيك)$/i.test(norm)) {
        if (activeDismantle.has(scope)) {
            const cur = activeDismantle.get(scope);
            await replyText('🧩', `⚠️ فيه جولة فكك شغالة بالفعل!\n🔤 فكك كلمة: *${cur.word}*\n💡 للانسحاب: *استسلام فكك*.`);
            return true;
        }
        const word = DISMANTLE_WORDS[Math.floor(Math.random() * DISMANTLE_WORDS.length)];
        const spaced = dismantleWord(word);
        const timeout = setTimeout(async () => {
            if (!activeDismantle.has(scope)) return;
            activeDismantle.delete(scope);
            await currentConn.sendMessage(from, {
                text: `⏰ *انتهى وقت لعبة فكك!*\n✅ الحل الصحيح: *${spaced}*`
            }).catch(() => {});
        }, 40000);
        timeout.unref?.();
        activeDismantle.set(scope, { word, spaced, timeout, startedAt: Date.now() });
        pruneMap(activeDismantle);

        await replyText(
            '🧩',
            `🧩 *لعبة فكك الكلمة — ${botName}* ⚡\n` +
            `─── 𖤐 ──── 𖤐 ───\n` +
            `🔤 فكّك الكلمة دي لحروف مفصولة بمسافة بأسرع وقت:\n\n` +
            `👉  *${word}*\n\n` +
            `📌 _مثال: كلمة "قمر" ➔ ق م ر_\n` +
            `⏱️ *الوقت:* 40 ثانية | 💰 *الجائزة:* +150 نقطة`
        );
        return true;
    }

    // 4. أمر قنبلة
    if (/^(?:\.|\/|!)?(?:قنبله|قنبلة|لعبه\s*قنبله)$/i.test(norm)) {
        if (!isRealGroup) {
            await replyText('⚠️', `⚠️ لعبة القنبلة الجماعية بتتلعب جوه الجروبات بس! 💣`);
            return true;
        }
        if (activeBombs.has(scope)) {
            await replyText('💣', `⚠️ فيه لعبة قنبلة شغالة بالفعل في الجروب!\n• اكتب *انضمام* للاشتراك أو *ابدأ قنبلة* للانطلاق أو *ايقاف قنبلة* للإلغاء.`);
            return true;
        }
        activeBombs.set(scope, {
            stage: 'lobby',
            owner: sender,
            players: [sender],
            holder: null,
            timer: null
        });
        pruneMap(activeBombs);
        const sNum = getCleanNumber(sender);
        await replyText(
            '💣',
            `💣 *لعبة القنبلة الجماعية — ${botName}* 🔥\n` +
            `─── 𖤐 ──── 𖤐 ───\n` +
            `👑 *المنشئ:* @${sNum}\n` +
            `👥 *المنضمين:* 1\n\n` +
            `📌 *طريقة اللعب:*\n` +
            `1️⃣ أي حد عايز يلعب يكتب: *انضمام*\n` +
            `2️⃣ لما تتجمعوا (2 أو أكتر) اكتبوا: *ابدأ قنبلة*\n` +
            `3️⃣ اللي معاه القنبلة يكتب *مرر* أو *مرر @منشن* قبل ما تنفجر!\n` +
            `🏆 *جائزة الناجي الأخير:* +250 نقطة`,
            [sender]
        );
        return true;
    }

    // 5. أمر توب / المتصدرين / ترتيب النقاط
    if (/^(?:\.|\/|!)?(?:توب|المتصدرين|ترتيب\s*النقاط|الاغنياء|الأغنياء|leaderboard)$/i.test(norm)) {
        const db = loadDB();
        const users = Object.entries(db.users || {})
            .filter(([, u]) => u && typeof u === 'object' && !u.isInfinite)
            .map(([jid, u]) => ({
                jid,
                num: getCleanNumber(jid),
                name: u.name && u.name !== 'عضو جديد' ? u.name : getCleanNumber(jid),
                points: typeof u.points === 'number' ? u.points : 1000,
                level: u.level || Math.max(1, Math.floor((u.points || 1000) / 1000) + 1)
            }))
            .sort((a, b) => b.points - a.points)
            .slice(0, 10);

        if (!users.length) {
            await replyText('🏆', `🏆 لا يوجد لاعبون مسجلون في لوحة المتصدرين بعد!`);
            return true;
        }

        const medals = ['🥇', '🥈', '🥉', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];
        const lines = users.map((u, i) => `${medals[i]} *${u.name}* — 💰 ${u.points.toLocaleString('en-US')} نقطة (مستوى ${u.level})`);
        await replyText(
            '🏆',
            `🏆 *لوحة المتصدرين (توب 10) — ${botName}* 👑\n` +
            `─── 𖤐 ──── 𖤐 ───\n\n` +
            lines.join('\n') +
            `\n\n─── 𖤐 ──── 𖤐 ───\n` +
            `💡 العب *عواصم / فكك / قنبلة / بكاسة* أو اكتب *يومي* و*عمل* عشان تتصدر!`
        );
        return true;
    }

    return false;
}
