// plugins/matches.js
// ⚽ أمر متشات — جدول مباريات اليوم وحتى أسبوع قدام + النتائج الحية والمنتهية (بتوقيت القاهرة)
// مُصدَّر أيضاً لـ plugins/ai.js حتى يعرف الذكاء الاصطناعي كل ماتشات ونتائج وأخبار الكورة!
import axios from 'axios';

const LEAGUES = [
    { slug: 'egy.1', name: 'الدوري المصري 🇪🇬' },
    { slug: 'ksa.1', name: 'الدوري السعودي 🇸🇦' },
    { slug: 'uefa.champions', name: 'دوري أبطال أوروبا 🏆' },
    { slug: 'uefa.europa', name: 'الدوري الأوروبي 🇪🇺' },
    { slug: 'eng.1', name: 'الدوري الإنجليزي 🏴󠁧󠁢󠁥󠁮󠁧󠁿' },
    { slug: 'esp.1', name: 'الدوري الإسباني 🇪🇸' },
    { slug: 'ita.1', name: 'الدوري الإيطالي 🇮🇹' },
    { slug: 'ger.1', name: 'الدوري الألماني 🇩🇪' },
    { slug: 'fra.1', name: 'الدوري الفرنسي 🇫🇷' },
    { slug: 'caf.champions', name: 'دوري أبطال أفريقيا 🌍' }
];

const TEAM_AR_MAP = {
    'al ahly': 'الأهلي', 'zamalek': 'الزمالك', 'pyramids': 'بيراميدز',
    'real madrid': 'ريال مدريد', 'barcelona': 'برشلونة', 'atletico madrid': 'أتلتيكو مدريد',
    'liverpool': 'ليفربول', 'manchester city': 'مانشستر سيتي', 'manchester united': 'مانشستر يونايتد',
    'arsenal': 'أرسنال', 'chelsea': 'تشيلسي', 'tottenham': 'توتنهام',
    'bayern munich': 'بايرن ميونخ', 'borussia dortmund': 'دورتموند',
    'paris saint-germain': 'باريس سان جيرمان', 'juventus': 'يوفنتوس',
    'inter': 'إنتر ميلان', 'ac milan': 'ميلان', 'napoli': 'نابولي', 'roma': 'روما',
    'al hilal': 'الهلال', 'al nassr': 'النصر', 'al ittihad': 'الاتحاد', 'al ahli': 'الأهلي السعودي'
};

const TEAM_SEARCH_ALIASES = {
    'الاهلي': 'al ahly', 'اهلي': 'al ahly',
    'الزمالك': 'zamalek', 'زمالك': 'zamalek',
    'بيراميدز': 'pyramids',
    'ريال مدريد': 'real madrid', 'الريال': 'real madrid', 'مدريد': 'real madrid',
    'برشلونه': 'barcelona', 'برشلونة': 'barcelona', 'البارسا': 'barcelona',
    'ليفربول': 'liverpool', 'صلاح': 'liverpool',
    'السيتي': 'manchester city', 'مانشستر سيتي': 'manchester city', 'سيتي': 'manchester city',
    'اليونايتد': 'manchester united', 'مانشستر يونايتد': 'manchester united',
    'ارسنال': 'arsenal', 'تشيلسي': 'chelsea', 'توتنهام': 'tottenham',
    'بايرن': 'bayern', 'باريس': 'paris', 'ميلان': 'milan', 'انتر': 'inter', 'يوفنتوس': 'juventus',
    'الهلال': 'al hilal', 'النصر': 'al nassr', 'الاتحاد': 'al ittihad'
};

function normalizeAr(text) {
    if (!text) return '';
    return String(text).trim().toLowerCase()
        .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
        .replace(/[أإآ]/g, 'ا')
        .replace(/ة/g, 'ه')
        .replace(/ى/g, 'ي')
        .replace(/\s+/g, ' ');
}

function localizeTeamName(rawName) {
    if (!rawName) return 'فريق';
    const low = rawName.toLowerCase();
    for (const [en, ar] of Object.entries(TEAM_AR_MAP)) {
        if (low.includes(en)) return ar;
    }
    return rawName;
}

function getCairoDateStr(offsetDays = 0) {
    const d = new Date(Date.now() + offsetDays * 86400000);
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Africa/Cairo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(d);
    return parts.replace(/-/g, ''); // YYYYMMDD
}

function formatCairoTime(isoDate) {
    try {
        return new Intl.DateTimeFormat('ar-EG', {
            timeZone: 'Africa/Cairo',
            hour: '2-digit',
            minute: '2-digit',
            hour12: true
        }).format(new Date(isoDate));
    } catch (_) {
        return '';
    }
}

function formatCairoDayLabel(offsetDays = 0) {
    const d = new Date(Date.now() + offsetDays * 86400000);
    const label = new Intl.DateTimeFormat('ar-EG', {
        timeZone: 'Africa/Cairo',
        weekday: 'long',
        day: 'numeric',
        month: 'long'
    }).format(d);
    if (offsetDays === 0) return `اليوم (${label})`;
    if (offsetDays === 1) return `غداً (${label})`;
    if (offsetDays === -1) return `أمس (${label})`;
    return label;
}

// كاش قصير (3 دقائق) لتقليل الضغط على الشبكة وسرعة الرد
const matchesCache = new Map();
const CACHE_TTL_MS = 3 * 60 * 1000;

async function fetchLeagueDay(league, dateYYYYMMDD) {
    const cacheKey = `${league.slug}_${dateYYYYMMDD}`;
    const hit = matchesCache.get(cacheKey);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.items;

    try {
        const url = `https://site.api.espn.com/apis/site/v2/sports/soccer/${league.slug}/scoreboard?dates=${dateYYYYMMDD}`;
        const res = await axios.get(url, {
            timeout: 7000,
            headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        const events = res.data?.events || [];
        const items = events.map(ev => {
            const comp = ev.competitions?.[0];
            const competitors = comp?.competitors || [];
            const home = competitors.find(c => c.homeAway === 'home') || competitors[0];
            const away = competitors.find(c => c.homeAway === 'away') || competitors[1];
            const st = comp?.status?.type || ev.status?.type || {};
            const state = st.state || 'pre'; // 'pre' | 'in' | 'post'
            return {
                leagueName: league.name,
                leagueSlug: league.slug,
                date: ev.date,
                timeCairo: formatCairoTime(ev.date),
                homeRaw: home?.team?.displayName || home?.team?.shortDisplayName || '',
                awayRaw: away?.team?.displayName || away?.team?.shortDisplayName || '',
                home: localizeTeamName(home?.team?.displayName || home?.team?.shortDisplayName || ''),
                away: localizeTeamName(away?.team?.displayName || away?.team?.shortDisplayName || ''),
                homeScore: home?.score ?? '0',
                awayScore: away?.score ?? '0',
                state,
                clock: comp?.status?.displayClock || '',
                statusDetail: st.shortDetail || st.description || ''
            };
        });
        matchesCache.set(cacheKey, { at: Date.now(), items });
        if (matchesCache.size > 150) {
            const oldest = matchesCache.keys().next().value;
            matchesCache.delete(oldest);
        }
        return items;
    } catch (_) {
        return [];
    }
}

export async function fetchMatchesForDay(offsetDays = 0) {
    const ymd = getCairoDateStr(offsetDays);
    const results = await Promise.all(LEAGUES.map(l => fetchLeagueDay(l, ymd)));
    return results.flat();
}

export async function fetchMatchesRange(startOffset = 0, daysCount = 7) {
    const all = [];
    const safeDays = Math.min(7, Math.max(1, daysCount));
    for (let d = 0; d < safeDays; d++) {
        const offset = startOffset + d;
        const dayMatches = await fetchMatchesForDay(offset);
        if (dayMatches.length) {
            all.push({ offset, label: formatCairoDayLabel(offset), matches: dayMatches });
        }
    }
    return all;
}

function formatSingleMatchLine(m) {
    if (m.state === 'in') {
        return `🔴 *مباشر (${m.clock || 'الآن'})* | ${m.home} *${m.homeScore} - ${m.awayScore}* ${m.away}`;
    }
    if (m.state === 'post') {
        return `✅ *انتهت* | ${m.home} *${m.homeScore} - ${m.awayScore}* ${m.away}`;
    }
    return `🕒 *${m.timeCairo}* | ${m.home} 🆚 ${m.away}`;
}

function formatGroupedMatches(matches, title, botName = 'شادو بوت') {
    if (!matches.length) {
        return `⚽ *${title}*\n─── 𖤐 ──── 𖤐 ───\nلا توجد مباريات مسجلة في الدوريات الكبرى في هذا التوقيت.\n💡 جرب *متشات الاسبوع* أو *متشات بكرا* أو *متشات خلصت*.`;
    }
    const byLeague = new Map();
    for (const m of matches) {
        if (!byLeague.has(m.leagueName)) byLeague.set(m.leagueName, []);
        byLeague.get(m.leagueName).push(m);
    }

    const sections = [];
    for (const [leagueName, list] of byLeague.entries()) {
        const lines = list.slice(0, 8).map(formatSingleMatchLine).join('\n');
        sections.push(`🏆 *${leagueName}*\n${lines}`);
    }

    return (
        `⚽ *${title}* 🏟️\n` +
        `─── 𖤐 ──── 𖤐 ───\n\n` +
        sections.join('\n\n') +
        `\n\n─── 𖤐 ──── 𖤐 ───\n` +
        `📌 *اختصارات:* *متشات بكرا* | *متشات الاسبوع* | *متشات خلصت* | *متشات [اسم فريق]*\n` +
        `⚡ *${botName}* (بتوقيت القاهرة)`
    );
}

/**
 * دالة مُصدّرة للذكاء الاصطناعي (plugins/ai.js) لتزويده بمباريات ونتائج اليوم والأيام القادمة
 */
export async function fetchMatchesForAi(rawQuestion = '') {
    try {
        const norm = normalizeAr(rawQuestion);
        const [todayMatches, tomorrowMatches] = await Promise.all([
            fetchMatchesForDay(0),
            fetchMatchesForDay(1)
        ]);

        // لو سأل عن فريق معين نبحث في اليوم وبكرا وبعد بكرا
        let teamFilter = '';
        for (const [ar, en] of Object.entries(TEAM_SEARCH_ALIASES)) {
            if (norm.includes(normalizeAr(ar))) { teamFilter = en; break; }
        }

        const formatBrief = (list, label) => {
            const filtered = teamFilter
                ? list.filter(m => m.homeRaw.toLowerCase().includes(teamFilter) || m.awayRaw.toLowerCase().includes(teamFilter))
                : list;
            if (!filtered.length) return '';
            return `[${label}]:\n` + filtered.slice(0, 15).map(m =>
                `- (${m.leagueName}) ${m.home} vs ${m.away} — ${m.state === 'post' ? `انتهت ${m.homeScore}-${m.awayScore}` : m.state === 'in' ? `مباشر الآن ${m.homeScore}-${m.awayScore} (${m.clock})` : `الساعة ${m.timeCairo} بتوقيت القاهرة`}`
            ).join('\n');
        };

        const parts = [
            formatBrief(todayMatches, `مباريات اليوم ${getCairoDateStr(0)}`),
            formatBrief(tomorrowMatches, `مباريات غداً ${getCairoDateStr(1)}`)
        ].filter(Boolean);

        // لو فيه فريق معين ومفيش ماتش اليوم أو بكرا، ندورله في باقي الأسبوع
        if (teamFilter && !parts.length) {
            const week = await fetchMatchesRange(2, 5);
            for (const day of week) {
                const b = formatBrief(day.matches, day.label);
                if (b) parts.push(b);
            }
        }
        return parts.join('\n\n');
    } catch (_) {
        return '';
    }
}

export async function handleMatchesCommand({
    mek,
    currentConn,
    from,
    normalizedBody,
    rawBody,
    botName = 'شادو بوت',
    respondWithStrictTiming
}) {
    const norm = normalizeAr(normalizedBody || rawBody);
    const matchCmd = norm.match(/^(?:\.|\/|!)?(?:متشات|ماتشات|مباريات|المتشات|الماتشات|المباريات|نتائج\s*المباريات|نتائج\s*المتشات)(?:\s+([\s\S]+))?$/i);
    if (!matchCmd) return false;

    const arg = (matchCmd[1] || '').trim();

    await respondWithStrictTiming('⚽', async () => {
        try {
            // 1. متشات الأسبوع (لحد 7 أيام قدام)
            if (/^(?:الاسبوع|اسبوع|الاسبوع\s*الجاي|7\s*ايام|اسبوع\s*جاي)$/i.test(arg)) {
                const weekData = await fetchMatchesRange(0, 7);
                if (!weekData.length) {
                    await currentConn.sendMessage(from, { text: '⚽ لا توجد مباريات مسجلة في الدوريات الكبرى خلال الأسبوع القادم.' }, { quoted: mek });
                    return;
                }
                const blocks = weekData.map(day => {
                    const top = day.matches.slice(0, 8).map(m => `• [${m.leagueName.split(' ')[0]} ${m.leagueName.split(' ')[1] || ''}] ${formatSingleMatchLine(m)}`).join('\n');
                    return `📅 *${day.label}*\n${top}`;
                });
                const msg =
                    `⚽ *جدول أهم مباريات الأسبوع القادم — ${botName}* 🗓️\n` +
                    `─── 𖤐 ──── 𖤐 ───\n\n` +
                    blocks.join('\n\n') +
                    `\n\n─── 𖤐 ──── 𖤐 ───\n` +
                    `💡 لمباريات يوم معين: *متشات اليوم* | *متشات بكرا* | *متشات [اسم فريق]*`;
                await currentConn.sendMessage(from, { text: msg.slice(0, 3900) }, { quoted: mek });
                return;
            }

            // 2. متشات خلصت / نتائج اليوم (ولو مفيش يجيب نتائج إمبارح)
            if (/^(?:خلصت|منتهيه|منتهية|نتائج|النتائج|امبارح|امس)$/i.test(arg)) {
                const isYesterday = /^(?:امبارح|امس)$/i.test(arg);
                let list = (await fetchMatchesForDay(isYesterday ? -1 : 0)).filter(m => m.state === 'post');
                let title = isYesterday ? `نتائج مباريات ${formatCairoDayLabel(-1)}` : `المباريات المنتهية ${formatCairoDayLabel(0)}`;
                if (!list.length && !isYesterday) {
                    list = (await fetchMatchesForDay(-1)).filter(m => m.state === 'post');
                    title = `آخر المباريات المنتهية (${formatCairoDayLabel(-1)})`;
                }
                await currentConn.sendMessage(from, { text: formatGroupedMatches(list, title, botName).slice(0, 3900) }, { quoted: mek });
                return;
            }

            // 3. متشات بكرا / بعد بكرا / رقم يوم (1-7)
            if (/^(?:بكرا|بكره|غدا|غداً)$/i.test(arg)) {
                const list = await fetchMatchesForDay(1);
                await currentConn.sendMessage(from, { text: formatGroupedMatches(list, `مباريات ${formatCairoDayLabel(1)}`, botName).slice(0, 3900) }, { quoted: mek });
                return;
            }
            if (/^(?:بعد\s*بكرا|بعد\s*بكره|بعد\s*غد)$/i.test(arg)) {
                const list = await fetchMatchesForDay(2);
                await currentConn.sendMessage(from, { text: formatGroupedMatches(list, `مباريات ${formatCairoDayLabel(2)}`, botName).slice(0, 3900) }, { quoted: mek });
                return;
            }
            const dayNumMatch = arg.match(/^([1-7])$/);
            if (dayNumMatch) {
                const offset = parseInt(dayNumMatch[1], 10);
                const list = await fetchMatchesForDay(offset);
                await currentConn.sendMessage(from, { text: formatGroupedMatches(list, `مباريات ${formatCairoDayLabel(offset)}`, botName).slice(0, 3900) }, { quoted: mek });
                return;
            }

            // 4. البحث باسم فريق خلال الأسبوع (مثلاً: متشات الاهلي / متشات ريال مدريد)
            if (arg && !/^(?:اليوم|النهارده|النهاردة|النهاردا)$/i.test(arg)) {
                const queryEn = TEAM_SEARCH_ALIASES[arg] || arg;
                const weekData = await fetchMatchesRange(-1, 8);
                const hits = [];
                for (const day of weekData) {
                    for (const m of day.matches) {
                        const hay = `${m.homeRaw} ${m.awayRaw} ${m.home} ${m.away}`.toLowerCase();
                        if (hay.includes(queryEn.toLowerCase()) || normalizeAr(hay).includes(arg)) {
                            hits.push(`📅 *${day.label}* (${m.leagueName})\n${formatSingleMatchLine(m)}`);
                        }
                    }
                }
                if (!hits.length) {
                    await currentConn.sendMessage(from, {
                        text: `⚽ لم أجد مباريات لـ *${arg}* خلال الأسبوع الحالي.\n💡 جرب *متشات اليوم* أو *متشات الاسبوع*.`
                    }, { quoted: mek });
                    return;
                }
                await currentConn.sendMessage(from, {
                    text: `⚽ *مباريات ${arg} — ${botName}*\n─── 𖤐 ──── 𖤐 ───\n\n${hits.slice(0, 10).join('\n\n')}`
                }, { quoted: mek });
                return;
            }

            // 5. الافتراضي: متشات اليوم (مباشر + منتهية + قادمة)
            const todayList = await fetchMatchesForDay(0);
            await currentConn.sendMessage(from, {
                text: formatGroupedMatches(todayList, `مباريات ${formatCairoDayLabel(0)}`, botName).slice(0, 3900)
            }, { quoted: mek });
        } catch (err) {
            console.error('[Shadow Matches Error]:', err?.message || err);
            await currentConn.sendMessage(from, { text: '❌ تعذر جلب جدول المباريات حالياً، جرب بعد لحظات.' }, { quoted: mek });
        }
    });
    return true;
}
