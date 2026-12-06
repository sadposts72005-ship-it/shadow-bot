import axios from 'axios';
import { downloadContentFromMessage, downloadMediaMessage } from '@whiskeysockets/baileys';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { loadLocalDB } from '../core/database.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// 🧠 ذاكرة محادثة خفيفة لكل مستخدم داخل الشات لمتابعة الأسئلة المتتالية (مع حد أقصى صارم لحماية الرام)
const aiConversations = new Map();
const MAX_HISTORY_CHATS = 120;
const MAX_TURNS_PER_CHAT = 8; // 4 أسئلة + 4 ردود
const CONVERSATION_TTL_MS = 30 * 60 * 1000;

function normalizeArabic(text) {
    if (!text) return '';
    return text.trim().toLowerCase()
        .replace(/[أإآ]/g, 'ا')
        .replace(/ة/g, 'ه')
        .replace(/ى/g, 'ي');
}

function getConversationKey(currentConn, from, sender) {
    const botKey = currentConn?.isSubBot
        ? (currentConn.subBotPhone || currentConn.user?.id?.split(':')[0] || 'sub')
        : 'main';
    const userNum = String(sender || from || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '') || 'u';
    return `${botKey}_${from}_${userNum}`;
}

function getRecentHistory(convKey) {
    const entry = aiConversations.get(convKey);
    if (!entry) return [];
    if (Date.now() - entry.updatedAt > CONVERSATION_TTL_MS) {
        aiConversations.delete(convKey);
        return [];
    }
    return entry.messages || [];
}

function appendToHistory(convKey, userText, assistantText) {
    if (!userText || !assistantText) return;
    if (aiConversations.has(convKey)) {
        aiConversations.delete(convKey);
    }
    const existing = getRecentHistory(convKey);
    const updated = [
        ...existing,
        { role: 'user', content: String(userText).slice(0, 1200) },
        { role: 'assistant', content: String(assistantText).slice(0, 1800) }
    ].slice(-MAX_TURNS_PER_CHAT);

    aiConversations.set(convKey, {
        messages: updated,
        updatedAt: Date.now()
    });

    while (aiConversations.size > MAX_HISTORY_CHATS) {
        const oldestKey = aiConversations.keys().next().value;
        aiConversations.delete(oldestKey);
    }
}

/**
 * تنسيق رد الذكاء الاصطناعي ليظهر بشكل واضح ومقروء داخل واتساب
 */
export function formatAiResponseForWhatsApp(rawText) {
    if (!rawText || typeof rawText !== 'string') return '';
    let text = rawText
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/\\\[([\s\S]*?)\\\]/g, '$1')
        .replace(/\\\(([\s\S]*?)\\\)/g, '$1')
        .replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, '($1 / $2)')
        .replace(/\\sqrt\{([^{}]+)\}/g, '√($1)')
        .replace(/\\times/g, '×')
        .replace(/\\cdot/g, '×')
        .replace(/\\div/g, '÷')
        .replace(/\\approx/g, '≈')
        .replace(/\\leq?/g, '≤')
        .replace(/\\geq?/g, '≥')
        .replace(/\\neq?/g, '≠')
        .replace(/\\pm/g, '±')
        .replace(/\*\*(.+?)\*\*/g, '*$1*')
        .replace(/^[ \t]*#{1,6}[ \t]+(.+)$/gm, '*$1*')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    return text;
}

function splitForWhatsApp(text, maxLen = 3600) {
    if (!text || text.length <= maxLen) return [text];
    const chunks = [];
    let rest = text;
    while (rest.length > maxLen) {
        let cut = rest.lastIndexOf('\n\n', maxLen);
        if (cut < maxLen * 0.4) cut = rest.lastIndexOf('\n', maxLen);
        if (cut < maxLen * 0.4) cut = rest.lastIndexOf(' ', maxLen);
        if (cut < maxLen * 0.4) cut = maxLen;
        chunks.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
    }
    if (rest) chunks.push(rest);
    return chunks;
}

function unwrapMessage(msg) {
    let cur = msg;
    let depth = 0;
    while (cur && depth < 8) {
        depth++;
        if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message;
        else if (cur.viewOnceMessage?.message) cur = cur.viewOnceMessage.message;
        else if (cur.viewOnceMessageV2?.message) cur = cur.viewOnceMessageV2.message;
        else if (cur.viewOnceMessageV2Extension?.message) cur = cur.viewOnceMessageV2Extension.message;
        else if (cur.documentWithCaptionMessage?.message) cur = cur.documentWithCaptionMessage.message;
        else break;
    }
    return cur;
}

function extractContextInfo(mek) {
    const msg = unwrapMessage(mek?.message);
    if (!msg) return null;
    return msg.extendedTextMessage?.contextInfo ||
           msg.imageMessage?.contextInfo ||
           msg.videoMessage?.contextInfo ||
           msg.stickerMessage?.contextInfo ||
           msg.documentMessage?.contextInfo ||
           msg.audioMessage?.contextInfo ||
           mek?.message?.extendedTextMessage?.contextInfo ||
           null;
}

function extractQuotedText(ctxInfo) {
    const q = unwrapMessage(ctxInfo?.quotedMessage);
    if (!q) return '';
    return (
        q.conversation ||
        q.extendedTextMessage?.text ||
        q.imageMessage?.caption ||
        q.videoMessage?.caption ||
        q.documentMessage?.caption ||
        ''
    ).trim();
}

async function downloadMediaBuffer(mediaMessage, type, targetMek, currentConn) {
    if (targetMek && currentConn && typeof downloadMediaMessage === 'function') {
        try {
            const buf = await downloadMediaMessage(
                targetMek,
                'buffer',
                {},
                { reuploadRequest: currentConn.updateMediaMessage }
            );
            if (buf && buf.length > 0) return buf;
        } catch (_) {}
    }
    try {
        const stream = await downloadContentFromMessage(mediaMessage, type);
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        return Buffer.concat(chunks);
    } catch (_) {
        return null;
    }
}

async function normalizeImageBufferForVision(rawBuffer, originalMime = 'image/jpeg') {
    if (!rawBuffer || rawBuffer.length === 0) return null;
    try {
        const sharpMod = await import('sharp');
        const sharp = sharpMod.default || sharpMod;
        const jpegBuf = await sharp(rawBuffer)
            .rotate()
            .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
            .jpeg({ quality: 86 })
            .toBuffer();
        if (jpegBuf && jpegBuf.length > 0) {
            return { buffer: jpegBuf, mimeType: 'image/jpeg' };
        }
    } catch (_) {}
    return { buffer: rawBuffer, mimeType: originalMime || 'image/jpeg' };
}

async function extractImageForAi(mek, currentConn) {
    const msg = unwrapMessage(mek?.message);
    if (msg?.imageMessage) {
        const buf = await downloadMediaBuffer(msg.imageMessage, 'image', mek, currentConn);
        if (buf) return normalizeImageBufferForVision(buf, msg.imageMessage.mimetype || 'image/jpeg');
    }
    if (msg?.stickerMessage && !msg.stickerMessage.isAnimated) {
        const buf = await downloadMediaBuffer(msg.stickerMessage, 'sticker', mek, currentConn);
        if (buf) return normalizeImageBufferForVision(buf, 'image/webp');
    }

    const ctxInfo = extractContextInfo(mek);
    const quoted = unwrapMessage(ctxInfo?.quotedMessage);
    if (quoted) {
        const quotedMek = {
            key: {
                remoteJid: mek.key?.remoteJid || mek.chat,
                id: ctxInfo?.stanzaId,
                participant: ctxInfo?.participant
            },
            message: quoted
        };
        if (quoted.imageMessage) {
            const buf = await downloadMediaBuffer(quoted.imageMessage, 'image', quotedMek, currentConn);
            if (buf) return normalizeImageBufferForVision(buf, quoted.imageMessage.mimetype || 'image/jpeg');
        }
        if (quoted.stickerMessage && !quoted.stickerMessage.isAnimated) {
            const buf = await downloadMediaBuffer(quoted.stickerMessage, 'sticker', quotedMek, currentConn);
            if (buf) return normalizeImageBufferForVision(buf, 'image/webp');
        }
    }
    return null;
}

function getConfiguredKeys() {
    let dbKeys = {};
    try {
        const db = loadLocalDB();
        if (db?.aiKeys && typeof db.aiKeys === 'object') dbKeys = db.aiKeys;
    } catch (_) {}
    return {
        geminiKey: (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || dbKeys.gemini || '').trim(),
        groqKey: (process.env.GROQ_API_KEY || dbKeys.groq || '').trim(),
        openrouterKey: (process.env.OPENROUTER_API_KEY || dbKeys.openrouter || '').trim(),
        pollinationsKey: (process.env.POLLINATIONS_API_KEY || dbKeys.pollinations || '').trim()
    };
}

function buildSystemPrompt(botName = 'شادو') {
    return (
        `أنت مساعد ذكاء اصطناعي فائق الذكاء والدقة اسمك "${botName} AI" مدمج داخل بوت واتساب.\n` +
        `- أجب على أي سؤال (دراسة، برمجة، رياضيات، علوم، ثقافة عامة، مشاكل تقنية، كتابة، تلخيص، ترجمة، استشارات عامة، حلول مسائل) بدقة ووضوح وذكاء.\n` +
        `- استخدم العربية الفصحى المبسطة أو المصرية المهذبة الواضحة حسب لغة السؤال، وإذا كان السؤال بالإنجليزية أجب بالإنجليزية (أو حسب طلب المستخدم).\n` +
        `- قدّم إجابات منظمة ومباشرة ومفيدة.\n` +
        `- تنسيق واتساب فقط: استخدم نجمة واحدة *هكذا* للعناوين والكلمات المهمة، وتجنب رموز LaTeX مثل \\( \\) أو \\[ \\] أو **نجمتين** واكتب المعادلات برموز واضحة مثل x = 7 و × و ÷.`
    );
}

function isPollinationsLimitErrorText(str) {
    if (!str) return false;
    const low = String(str).toLowerCase();
    return low.includes('free limit reached') ||
           low.includes('api key used for this request') ||
           low.includes('valid api key is required') ||
           low.includes('enter.pollinations.ai');
}

function isGradioErrorText(str) {
    if (!str) return false;
    const low = String(str).toLowerCase();
    return low.includes('[error]') ||
           low.includes('zerogpu') ||
           low.includes('exceeded your') ||
           low.includes('authenticate with a hugging face');
}

async function queryGemini({ prompt, history = [], systemPrompt, image = null, apiKey }) {
    if (!apiKey) return null;
    const genAI = new GoogleGenerativeAI(apiKey);
    const models = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash'];
    for (const modelName of models) {
        try {
            const model = genAI.getGenerativeModel({
                model: modelName,
                systemInstruction: systemPrompt
            });
            const parts = [];
            if (history.length > 0 && !image) {
                const histBlock = history.map(m => `${m.role === 'user' ? 'المستخدم' : 'المساعد'}: ${m.content}`).join('\n');
                parts.push(`سياق المحادثة السابقة:\n${histBlock}\n\nالسؤال الحالي: ${prompt}`);
            } else {
                parts.push(prompt);
            }
            if (image?.buffer) {
                parts.push({
                    inlineData: {
                        data: image.buffer.toString('base64'),
                        mimeType: image.mimeType || 'image/jpeg'
                    }
                });
            }
            const res = await model.generateContent(parts);
            const text = res?.response?.text?.();
            if (text && text.trim()) return text.trim();
        } catch (_) {}
    }
    return null;
}

async function queryOpenAICompatible({ url, apiKey, model, messages, timeoutMs = 28000 }) {
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
    const res = await axios.post(url, { model, messages, temperature: 0.6 }, {
        headers,
        timeout: timeoutMs
    });
    const content = res?.data?.choices?.[0]?.message?.content;
    if (typeof content === 'string' && content.trim() && !isPollinationsLimitErrorText(content)) {
        return content.trim();
    }
    return null;
}

async function queryA0DevText(messages, timeoutMs = 28000) {
    try {
        const res = await axios.post('https://api.a0.dev/ai/llm', { messages }, {
            headers: { 'Content-Type': 'application/json' },
            timeout: timeoutMs
        });
        const comp = res?.data?.completion;
        if (typeof comp === 'string' && comp.trim()) return comp.trim();
    } catch (_) {}
    return null;
}

async function queryPollinationsText(messages, timeoutMs = 25000) {
    try {
        const res = await axios.post('https://text.pollinations.ai/', {
            model: 'openai-fast',
            private: true,
            messages
        }, {
            headers: { 'Content-Type': 'application/json' },
            timeout: timeoutMs,
            responseType: 'text',
            transformResponse: [(data) => data]
        });
        const raw = typeof res.data === 'string' ? res.data : JSON.stringify(res.data || '');
        if (!raw || isPollinationsLimitErrorText(raw)) return null;
        try {
            const parsed = JSON.parse(raw);
            const txt = parsed?.choices?.[0]?.message?.content || parsed?.content || '';
            if (txt && !isPollinationsLimitErrorText(txt)) return String(txt).trim();
            return null;
        } catch (_) {
            return raw.trim();
        }
    } catch (_) {}
    return null;
}

async function queryMlvocaFallback(prompt, systemPrompt) {
    try {
        const fullPrompt = `${systemPrompt}\n\nسؤال المستخدم: ${prompt}\nالإجابة بالعربية بوضوح:`;
        const res = await axios.post('https://mlvoca.com/api/generate', {
            model: 'deepseek-r1:1.5b',
            prompt: fullPrompt,
            stream: false
        }, {
            headers: { 'Content-Type': 'application/json' },
            timeout: 22000
        });
        const raw = res?.data?.response;
        if (typeof raw === 'string' && raw.trim()) {
            return raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
        }
    } catch (_) {}
    return null;
}

function parseLastGradioSseOutput(sseText) {
    if (!sseText || typeof sseText !== 'string') return null;
    const blocks = sseText.split(/\r?\n\r?\n/);
    let completeData = null;
    let genData = null;
    for (const blk of blocks) {
        const lines = blk.split(/\r?\n/);
        let evt = '';
        let dataLine = '';
        for (const l of lines) {
            if (l.startsWith('event:')) evt = l.slice(6).trim();
            else if (l.startsWith('data:')) dataLine += l.slice(5).trim();
        }
        if (evt === 'complete' && dataLine) {
            try { completeData = JSON.parse(dataLine); } catch (_) {}
        } else if (evt === 'generating' && dataLine) {
            try { genData = JSON.parse(dataLine); } catch (_) {}
        }
    }
    const chosen = completeData || genData;
    if (Array.isArray(chosen) && typeof chosen[0] === 'string' && chosen[0].trim()) {
        return chosen[0].trim();
    }
    return null;
}

async function queryQwen3VlOutpostVision(image, prompt) {
    try {
        const b64Uri = `data:${image.mimeType || 'image/jpeg'};base64,${image.buffer.toString('base64')}`;
        const host = 'https://prithivmlmods-qwen3-vl-outpost.hf.space';
        const callRes = await axios.post(`${host}/gradio_api/call/run_router`, {
            data: ['Qwen3-VL-4B-Instruct', prompt, b64Uri, 900, 0.4, 0.9, 50, 1.1, 60]
        }, {
            headers: { 'Content-Type': 'application/json' },
            timeout: 12000
        });
        const eventId = callRes?.data?.event_id;
        if (!eventId) return null;

        const evtRes = await axios.get(`${host}/gradio_api/call/run_router/${eventId}`, {
            timeout: 35000,
            responseType: 'text',
            transformResponse: [(d) => d]
        });
        const ans = parseLastGradioSseOutput(evtRes?.data);
        if (ans && !isGradioErrorText(ans)) {
            return ans;
        }
    } catch (_) {}
    return null;
}

async function extractOcrTextFree(image) {
    const b64Uri = `data:${image.mimeType || 'image/jpeg'};base64,${image.buffer.toString('base64')}`;
    const attempts = [
        { apikey: 'helloworld', OCREngine: '2', scale: 'true', detectOrientation: 'true' },
        { apikey: 'helloworld', OCREngine: '1', language: 'ara', scale: 'true', detectOrientation: 'true' }
    ];
    for (const cfg of attempts) {
        try {
            const form = new FormData();
            for (const [k, v] of Object.entries(cfg)) form.append(k, v);
            form.append('base64Image', b64Uri);
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 18000);
            const res = await fetch('https://api.ocr.space/parse/image', {
                method: 'POST',
                body: form,
                signal: controller.signal
            });
            clearTimeout(timer);
            const json = await res.json().catch(() => null);
            const parsed = json?.ParsedResults?.[0]?.ParsedText?.trim();
            if (parsed && parsed.length >= 2) {
                return parsed;
            }
        } catch (_) {}
    }
    return '';
}

export async function askTextAI(question, { history = [], botName = 'شادو' } = {}) {
    const keys = getConfiguredKeys();
    const systemPrompt = buildSystemPrompt(botName);
    const messages = [
        { role: 'system', content: systemPrompt },
        ...history,
        { role: 'user', content: question }
    ];

    // 1. مفاتيح مجانية اختيارية إن وجدت
    if (keys.geminiKey) {
        const gRes = await queryGemini({ prompt: question, history, systemPrompt, apiKey: keys.geminiKey });
        if (gRes) return gRes;
    }
    if (keys.groqKey) {
        try {
            const grRes = await queryOpenAICompatible({
                url: 'https://api.groq.com/openai/v1/chat/completions',
                apiKey: keys.groqKey,
                model: 'llama-3.3-70b-versatile',
                messages
            });
            if (grRes) return grRes;
        } catch (_) {}
    }
    if (keys.openrouterKey) {
        try {
            const orRes = await queryOpenAICompatible({
                url: 'https://openrouter.ai/api/v1/chat/completions',
                apiKey: keys.openrouterKey,
                model: 'meta-llama/llama-3.3-70b-instruct:free',
                messages
            });
            if (orRes) return orRes;
        } catch (_) {}
    }
    if (keys.pollinationsKey) {
        try {
            const plRes = await queryOpenAICompatible({
                url: 'https://gen.pollinations.ai/v1/chat/completions',
                apiKey: keys.pollinationsKey,
                model: 'openai',
                messages
            });
            if (plRes) return plRes;
        } catch (_) {}
    }

    // 2. المحرك الأساسي المجاني المفتوح (api.a0.dev/ai/llm - بدون مفتاح وبدون ليميت رسائل)
    const a0Res = await queryA0DevText(messages);
    if (a0Res) return a0Res;

    // 3. محرك احتياطي (Pollinations OpenAI-Fast)
    const pollRes = await queryPollinationsText(messages);
    if (pollRes) return pollRes;

    // 4. محرك طوارئ أخير
    const mlRes = await queryMlvocaFallback(question, systemPrompt);
    if (mlRes) return mlRes;

    return null;
}

export async function askVisionAI(image, question, { history = [], botName = 'شادو' } = {}) {
    const keys = getConfiguredKeys();
    const systemPrompt = buildSystemPrompt(botName);
    const dataUri = `data:${image.mimeType || 'image/jpeg'};base64,${image.buffer.toString('base64')}`;
    const visionPrompt = question || 'تعرّف على هذه الصورة بدقة: اشرح ما فيها، ولو فيها مسألة أو سؤال أو كود أو خطأ أو نص، اقرأه وحلّه خطوة بخطوة باللغة العربية.';

    // 1. لو متوفر مفتاح مجاني متعدد الوسائط (Gemini / OpenRouter / Pollinations)
    if (keys.geminiKey) {
        const gRes = await queryGemini({ prompt: visionPrompt, history, systemPrompt, image, apiKey: keys.geminiKey });
        if (gRes) return { answer: gRes, mode: 'vision' };
    }

    const visionMessages = [
        { role: 'system', content: systemPrompt },
        {
            role: 'user',
            content: [
                { type: 'text', text: visionPrompt },
                { type: 'image_url', image_url: { url: dataUri } }
            ]
        }
    ];

    if (keys.openrouterKey) {
        try {
            const orRes = await queryOpenAICompatible({
                url: 'https://openrouter.ai/api/v1/chat/completions',
                apiKey: keys.openrouterKey,
                model: 'meta-llama/llama-3.2-11b-vision-instruct:free',
                messages: visionMessages
            });
            if (orRes) return { answer: orRes, mode: 'vision' };
        } catch (_) {}
    }
    if (keys.pollinationsKey) {
        try {
            const plRes = await queryOpenAICompatible({
                url: 'https://gen.pollinations.ai/v1/chat/completions',
                apiKey: keys.pollinationsKey,
                model: 'openai',
                messages: visionMessages
            });
            if (plRes) return { answer: plRes, mode: 'vision' };
        } catch (_) {}
    }

    // 2. محرك الرؤية المجاني المباشر بدون مفتاح (Qwen3-VL Outpost)
    const fullVisionInstruction = `${systemPrompt}\n\nسؤال المستخدم عن الصورة: ${visionPrompt}`;
    const qwenRes = await queryQwen3VlOutpostVision(image, fullVisionInstruction);
    if (qwenRes) return { answer: qwenRes, mode: 'vision' };

    // 3. مسار احتياطي بلا حد رسائل: قراءة النص/المعادلات/الكود من الصورة عبر OCR ثم حله عبر محرك النص الذكي
    const ocrText = await extractOcrTextFree(image);
    if (ocrText) {
        const combinedPrompt =
            `أرسل المستخدم صورة وسأل عنها.\n` +
            `النص/المحتوى المستخرج من الصورة هو:\n"""\n${ocrText}\n"""\n\n` +
            `طلب المستخدم: ${visionPrompt}\n` +
            `قدّم الشرح أو الحل الصحيح خطوة بخطوة بالعربية.`;
        const solvedText = await askTextAI(combinedPrompt, { history, botName });
        if (solvedText) {
            return { answer: solvedText, mode: 'ocr_ai' };
        }
    }

    return { answer: null, mode: 'unavailable' };
}

/**
 * معالج أمر الذكاء الاصطناعي: سؤال <السؤال> / ai <السؤال>
 */
export async function handleAiCommand(mek, currentConn, rawBody, meta = {}) {
    try {
        const body = (rawBody || '').trim();
        if (!body) return false;

        let cleanCmd = body.replace(/^[./#!]+/, '').trim();
        const normalized = normalizeArabic(cleanCmd);

        const aiPrefixRegex = /^(?:سؤال|سوال|السؤال|ai|ذكاء)(?:\s+([\s\S]+))?$/i;
        const matchNorm = normalized.match(aiPrefixRegex);
        if (!matchNorm) return false;

        // استخراج النص الأصلي بعد كلمة الأمر للحفاظ على حالة الأحرف الإنجليزية والأكواد والرموز
        const rawMatch = cleanCmd.match(/^(?:سؤال|سوال|السؤال|ai|ذكاء)(?:\s+([\s\S]+))?$/i);
        const userQuestion = (rawMatch?.[1] || '').trim();

        const from = mek.key?.remoteJid || mek.chat;
        if (!from) return false;

        const sender = meta.sender || mek.key?.participant || from;
        const botName = meta.botName || currentConn?.botName || currentConn?.subBotConfig?.botName || 'شادو';
        const convKey = getConversationKey(currentConn, from, sender);

        // أمر مسح ذاكرة المحادثة الحالية
        const normQ = normalizeArabic(userQuestion);
        if (normQ && /^(?:مسح|امسح|حذف|تصفير|جديد|محادثه جديده|بدايه جديده|نسيت|reset|clear)$/i.test(normQ)) {
            aiConversations.delete(convKey);
            await currentConn.sendMessage(from, { react: { text: '🧹', key: mek.key } }).catch(() => {});
            await currentConn.sendMessage(from, {
                text: `🧹 *تم مسح ذاكرة محادثتك السابقة مع ${botName} AI بنجاح!*\nتقدر تبدأ موضوع جديد بأمر: *سؤال [سؤالك]* ✨`
            }, { quoted: mek });
            return true;
        }

        const ctxInfo = extractContextInfo(mek);
        const quotedText = extractQuotedText(ctxInfo);
        const imageObj = await extractImageForAi(mek, currentConn);

        // لو كتب سؤال أو ai لوحده بدون نص ولا صورة ولا ريبلاي
        if (!userQuestion && !imageObj && !quotedText) {
            await currentConn.sendMessage(from, { react: { text: '💡', key: mek.key } }).catch(() => {});
            const guide =
                `🤖 *[ ${botName} AI — المساعد الذكي الشامل ]* 🧠✨\n` +
                `━━━━━━━━━━━━━━━━━━━━\n` +
                `اسألني أي سؤال في أي مجال، أو ابعتلي صورة أقرأها وأشرحها وأحللك مسائلها!\n\n` +
                `🔹 *الاستخدام:*\n` +
                `• *سؤال [سؤالك]*\n` +
                `  _مثال:_ *سؤال حل المعادلة 3x - 9 = 12*\n` +
                `• *ai [سؤالك]*\n` +
                `  _مثال:_ *ai اكتبلي كود صفحة تسجيل دخول*\n` +
                `• 🖼️ *تحليل وحل الصور:*\n` +
                `  ابعت صورة واكتب في الكابشن *سؤال* (أو *سؤال [طلبك]*)، أو اعمل ريبلاي على أي صورة واكتب *سؤال* أو *ai*!\n` +
                `• 💬 *تقدر تكمل الكلام كأنه شات AI عادي* لأن البوت فاكر آخر كلامك، وللبدء من جديد اكتب: *سؤال جديد*`;
            await currentConn.sendMessage(from, { text: guide }, { quoted: mek });
            return true;
        }

        await delay(500);
        await currentConn.sendMessage(from, { react: { text: '🧠', key: mek.key } }).catch(() => {});

        const history = getRecentHistory(convKey);
        let finalAnswer = '';
        let historyUserPrompt = userQuestion;

        if (imageObj) {
            const promptForImg = userQuestion || (quotedText ? `الرسالة المرفقة: ${quotedText}\nتعرّف على الصورة وجاوب وحل المطلوب بالعربية.` : '');
            const { answer, mode } = await askVisionAI(imageObj, promptForImg, { history, botName });
            imageObj.buffer = null;
            if (!answer) {
                await currentConn.sendMessage(from, { react: { text: '⚠️', key: mek.key } }).catch(() => {});
                await currentConn.sendMessage(from, {
                    text:
                        `⚠️ تعذر تحليل هذه الصورة بالرؤية الكاملة حالياً (الصورة لا تحتوي على نص واضح لاستخراجه، وحصة الرؤية المجانية المؤقتة على السيرفر وصلت للحد اللحظي).\n` +
                        `💡 _جرب بعد قليل، أو اكتب سؤالك نصياً بعد *سؤال* وهيشتغل فوراً بدون أي حد!_`
                }, { quoted: mek });
                return true;
            }
            finalAnswer = answer;
            historyUserPrompt = `[أرسل صورة] ${userQuestion || 'تحليل الصورة'} (${mode})`;
        } else {
            const combinedQuestion = quotedText
                ? (userQuestion
                    ? `النص المقتبس:\n"""\n${quotedText}\n"""\n\nسؤال المستخدم: ${userQuestion}`
                    : `الرسالة التالية مقتبسة من الشات:\n"""\n${quotedText}\n"""\n\nاشرحها أو جاوب عنها أو قدّم الحل المناسب بوضوح.`)
                : userQuestion;

            historyUserPrompt = combinedQuestion;
            finalAnswer = await askTextAI(combinedQuestion, { history, botName });
        }

        if (!finalAnswer) {
            await currentConn.sendMessage(from, { react: { text: '❌', key: mek.key } }).catch(() => {});
            await currentConn.sendMessage(from, {
                text: `❌ حصل ضغط مؤقت في الاتصال بمحرك الذكاء الاصطناعي، جرب تبعت سؤالك تاني بعد ثوانٍ.`
            }, { quoted: mek });
            return true;
        }

        const formatted = formatAiResponseForWhatsApp(finalAnswer);
        appendToHistory(convKey, historyUserPrompt, formatted);

        const header = imageObj ? `🤖 *تحليل ${botName} AI للصورة:* 🖼️\n━━━━━━━━━━━━━━━━━━━━\n` : `🤖 *${botName} AI:* 🧠\n━━━━━━━━━━━━━━━━━━━━\n`;
        const fullReply = header + formatted;
        const parts = splitForWhatsApp(fullReply);

        for (let i = 0; i < parts.length; i++) {
            await currentConn.sendMessage(from, { text: parts[i] }, i === 0 ? { quoted: mek } : {});
        }
        await currentConn.sendMessage(from, { react: { text: '✅', key: mek.key } }).catch(() => {});
        return true;
    } catch (err) {
        console.error('⚠️ [AI Command Error]:', err?.message || err);
        return false;
    }
}

export default handleAiCommand;
