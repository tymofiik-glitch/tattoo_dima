const Busboy = require('busboy');
const { sendEnquiryConfirmation } = require('./utils/email');
const { escapeMd, notifyAlena, createForumTopic, pinMessage, deleteForumTopic } = require('./utils/telegram');
const { setCorsHeaders, setSecurityHeaders } = require('./utils/security');

// In-memory rate limiter: max 5 submissions per IP per hour
const rateLimitMap = new Map();
const RATE_LIMIT = 5;
const RATE_WINDOW_MS = 60 * 60 * 1000;

function isRateLimited(ip) {
  const now = Date.now();
  const times = (rateLimitMap.get(ip) || []).filter(t => now - t < RATE_WINDOW_MS);
  if (times.length >= RATE_LIMIT) return true;
  times.push(now);
  rateLimitMap.set(ip, times);
  return false;
}

const MAX_FIELD_LEN = 3000;

function sanitizeField(val) {
  if (typeof val !== 'string') return '';
  return val.slice(0, MAX_FIELD_LEN).trim();
}

module.exports = async (req, res) => {
    setCorsHeaders(res, req.headers.origin);
    setSecurityHeaders(res);

    if (req.method === 'OPTIONS') {
        res.status(200).end();
        return;
    }

    console.log('--- ENQUIRY REQUEST RECEIVED ---');
    if (req.method !== 'POST') return res.status(405).send('Method Not Allowed');

    const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || 'unknown';
    if (isRateLimited(ip)) {
      return res.status(429).json({ error: 'Too many requests. Please try again later.' });
    }

    try {
        const fields = {};
        const fileUploads = [];
        
        // Use promise to handle busboy
        await new Promise((resolve, reject) => {
            const busboy = Busboy({ headers: req.headers });
            busboy.on('field', (name, val) => { fields[name] = sanitizeField(val); });
            busboy.on('file', (name, file, { filename, mimeType }) => {
                const chunks = [];
                file.on('data', (d) => chunks.push(d));
                file.on('end', () => {
                    if (chunks.length > 0) {
                        fileUploads.push({ filename, content: Buffer.concat(chunks), contentType: mimeType });
                    }
                });
            });
            busboy.on('finish', resolve);
            busboy.on('error', reject);
            req.pipe(busboy);
        });

        console.log('Parsed fields:', Object.keys(fields));

        if (!fields.name || !fields.email || !fields.idea) {
          return res.status(400).json({ error: 'Missing required fields' });
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(fields.email)) {
          return res.status(400).json({ error: 'Invalid email' });
        }

        const token = process.env.TELEGRAM_BOT_TOKEN;
        const chatId = process.env.TELEGRAM_CHAT_ID;

        if (!token || !chatId) throw new Error('Telegram credentials missing');

        const sizeMap = { xs: 'XS \u2014 under 5cm', s: 'S \u2014 5\u201310cm', m: 'M \u2014 10\u201315cm', l: 'L \u2014 15cm+' };
        const budgetMap = { '150-300': '€150-300', '300-500': '€300-500', '500+': '€500+' };
        const displaySize = sizeMap[fields.size] || fields.size || 'Not specified';
        const displayBudget = budgetMap[fields.budget] || fields.budget || 'Not specified';

        // Map form fields to the Airtable schema expected by buildMainMessage
        const groupSize = Math.min(6, Math.max(1, parseInt(fields.groupSize) || 1));
        const mappedFields = {
            Name: fields.name,
            Email: fields.email,
            Instagram: fields.instagram,
            Phone: fields.phone,
            Size: displaySize,
            Placement: fields.placement,
            Budget: displayBudget,
            Idea: fields.idea,
            Notes: fields.notes,
            ...(groupSize > 1 ? { 'Group Size': String(groupSize) } : {})
        };

        const { buildMainMessage } = require('./utils/telegram');
        const messageText = buildMainMessage(mappedFields, { status: 'accepted' });

        const keyboard = {
            inline_keyboard: [[
                { text: '💬 Start Chat', callback_data: `chat|${fields.phone || '0'}|${fields.name || 'Client'}` },
                { text: '❌ Reject', callback_data: 'reject' }
            ]]
        };

        // Create a Forum Topic for this client first
        let topicId = null;
        try {
          topicId = await createForumTopic(chatId, `🟢 ${fields.name}`);
        } catch (topicErr) {
          console.error('Forum topic creation failed (non-fatal):', topicErr.message);
        }

        // Send to Telegram. Treat 4xx as a real failure: returning success
        // here hides bad-Markdown rejections and leaves Alena unaware that
        // a lead arrived. On Markdown parse rejection, retry once as plain
        // text so the lead still surfaces (degraded, but visible).
        // Telegram caps a photo caption at 1024 chars while a text message may
        // run to 4096. A third of real enquiries exceed 1024, so attaching the
        // card as a caption made Telegram reject the whole send — the client saw
        // an error and resubmitted, leaving a trail of empty forum topics.
        // Send the photo bare and put the card in its own message instead.
        // The card is what Alena acts on, so nothing about the reference photo
        // may stop it: an oversized or odd image used to fail the whole send,
        // the client resubmitted, and each attempt left another empty topic.
        const CAPTION_LIMIT = 1024;
        const TEXT_LIMIT = 4096;
        const asCaption = fileUploads.length > 0 && messageText.length <= CAPTION_LIMIT;
        const cardText = messageText.length > TEXT_LIMIT
            ? messageText.slice(0, TEXT_LIMIT - 1) + '…'
            : messageText;
        let referencePhotoSent = false; // never repost it on the plain-text retry

        async function sendPhotoAlone() {
            if (referencePhotoSent || fileUploads.length === 0) return;
            referencePhotoSent = true;
            try {
                const formData = new FormData();
                formData.append('chat_id', chatId);
                if (topicId) formData.append('message_thread_id', String(topicId));
                formData.append('photo', new Blob([fileUploads[0].content], { type: fileUploads[0].contentType }), fileUploads[0].filename);
                const photoRes = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, { method: 'POST', body: formData });
                if (!photoRes.ok) {
                    console.error('Reference photo send failed (non-fatal):', photoRes.status, await photoRes.text());
                }
            } catch (err) {
                console.error('Reference photo send error (non-fatal):', err.message);
            }
        }

        async function sendCardAsText(useMarkdown) {
            const payload = { chat_id: chatId, text: cardText, reply_markup: keyboard };
            if (topicId) payload.message_thread_id = topicId;
            if (useMarkdown) payload.parse_mode = 'Markdown';
            return fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
        }

        async function sendCardWithPhoto(useMarkdown) {
            const formData = new FormData();
            formData.append('chat_id', chatId);
            if (topicId) formData.append('message_thread_id', String(topicId));
            formData.append('photo', new Blob([fileUploads[0].content], { type: fileUploads[0].contentType }), fileUploads[0].filename);
            formData.append('caption', messageText);
            if (useMarkdown) formData.append('parse_mode', 'Markdown');
            formData.append('reply_markup', JSON.stringify(keyboard));
            return fetch(`https://api.telegram.org/bot${token}/sendPhoto`, { method: 'POST', body: formData });
        }

        let photoCaptionRejected = false; // don't retry a photo Telegram already refused

        async function sendToTelegram(useMarkdown) {
            if (asCaption && !photoCaptionRejected) {
                const res = await sendCardWithPhoto(useMarkdown);
                if (res.ok) return res;
                // Photo rejected (too large, odd dimensions, bad type) — the card
                // still has to land, so post it on its own instead.
                console.error('Card with photo rejected, falling back to text:', res.status, await res.text());
                photoCaptionRejected = true;
                referencePhotoSent = true;
                return sendCardAsText(useMarkdown);
            }
            await sendPhotoAlone();
            return sendCardAsText(useMarkdown);
        }

        let tgRes = await sendToTelegram(true);
        if (!tgRes.ok) {
            const errBody = await tgRes.text();
            console.error('Telegram Markdown send failed:', tgRes.status, errBody);
            tgRes = await sendToTelegram(false);
            if (tgRes.ok) {
                await notifyAlena(`⚠️ Markdown parse failed on enquiry — отправлено в plain text. Проверь данные клиента, в них могут быть символы \`_*[\\\`\`.\nFirst error: ${errBody.substring(0, 200)}`);
            }
        }
        if (!tgRes.ok) {
            const errBody = await tgRes.text();
            // Nothing landed in the topic we just opened. Remove it, otherwise a
            // resubmitting client leaves a pile of empty topics behind.
            if (topicId) {
                await deleteForumTopic(chatId, topicId);
                console.error('Deleted orphan forum topic after failed send:', topicId);
            }
            await notifyAlena(`🚨 Заявка не дошла — Telegram отклонил отправку.\n👤 ${fields.name || 'Unknown'}\n📧 ${fields.email || '—'}\nОшибка: ${errBody.substring(0, 200)}`);
            throw new Error(`Telegram send failed: ${tgRes.status} ${errBody.substring(0, 300)}`);
        }

        try {
            const tgData = await tgRes.json();
            const msgId = tgData?.result?.message_id;
            // Store topicId in sessionStorage for webhook to pick up via message_thread_id
            // The webhook reads message.message_thread_id from the callback_query automatically
            if (msgId) {
              console.log('Card sent in topic:', topicId, 'msgId:', msgId);
              await pinMessage(chatId, msgId);
            }
        } catch (parseErr) {
            console.error('Failed to parse Telegram response:', parseErr.message);
        }

        if (fields.email) {
            try {
                await sendEnquiryConfirmation({ name: fields.name || 'there', email: fields.email });
                console.log('Enquiry confirmation email sent successfully');
            } catch (err) {
                console.error('Email #1 failed:', err.message);
            }
        }

        return res.status(200).json({ success: true });
    } catch (error) {
        console.error('SERVER ERROR:', error.message);
        return res.status(500).json({ error: error.message });
    }
};
