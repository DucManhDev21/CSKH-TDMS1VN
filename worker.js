// worker.js - Bot Telegram CSKH cho web SMM (Cloudflare Workers, Webhook, không dùng thư viện ngoài)
// Luồng: nút bấm / lệnh nhanh -> trả lời cố định (0 đồng)
//        hỏi giá -> tra danh sách dịch vụ thật từ backend (không bịa giá)
//        câu hỏi tự do -> Groq (chính), lỗi hoặc 429 -> Gemini (dự phòng)

// ================== CẤU HÌNH NỘI DUNG (chỉnh tại đây) ==================
const CONFIG = {
  WEB_NAME: 'TDMS1VN',
  ADMIN_USERNAME: 'myddrindzz',           // không có @
  MIN_DEPOSIT: '10.000đ',                 // mức nạp tối thiểu
  DEPOSIT_TIME: 'Admin duyệt sau khi nhận chuyển khoản. Nếu quá 10 phút chưa thấy cộng tiền, gửi bill cho admin.',
  // Chính sách bảo hành & đơn hàng: CHỈNH LẠI cho đúng với shop trước khi chạy
  WARRANTY: 'Đơn có nhãn bảo hành (BH) được hỗ trợ theo chính sách bảo hành đã công bố. Đơn đã hoàn thành hoặc nhập sai link thì không hoàn tiền. Đơn kẹt quá 24 giờ, gửi mã đơn cho admin để kiểm tra.',
  ORDER_STUCK: 'Đơn chạy chậm hoặc kẹt: vui lòng gửi mã đơn cho admin, admin sẽ kiểm tra trạng thái.',
  GET_LINK: 'Lấy link đúng: mở trang cá nhân hoặc bài viết, sao chép địa chỉ trên thanh trình duyệt (phải bắt đầu bằng https://). Không dùng link rút gọn hoặc link riêng tư.',
  // Sau này có thể đưa vào biến môi trường
};

// Biến môi trường (env) cần có: TELEGRAM_TOKEN, GROQ_API_KEY, GEMINI_API_KEY,
// WEBHOOK_SECRET (tùy chọn), SHOP_API_URL (link backend, KHÔNG có /api ở cuối),
// BANK_NAME, BANK_ACCOUNT, BANK_HOLDER

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODEL = 'llama-3.1-8b-instant';
const GEMINI_MODEL = 'gemini-1.5-flash';
const MAX_TOKENS = 300;
const MAX_REPLY_CHARS = 1000;
const COOLDOWN_MS = 2000;                 // chống spam: mỗi người tối thiểu 2 giây giữa 2 tin
const lastSeen = new Map();               // chống spam theo người dùng (tạm thời, trong bộ nhớ)

// ================== CÁC NỘI DUNG TRẢ LỜI CỐ ĐỊNH ==================
function bankInfo(env) {
  return [
    `Ngân hàng: ${env.BANK_NAME || '[chưa cấu hình]'}`,
    `Số tài khoản: ${env.BANK_ACCOUNT || '[chưa cấu hình]'}`,
    `Chủ tài khoản: ${env.BANK_HOLDER || '[chưa cấu hình]'}`,
  ].join('\n');
}

const CANNED = {
  start: () =>
    `Chào bạn, mình là trợ lý CSKH của ${CONFIG.WEB_NAME}.\nChọn nút bên dưới hoặc nhắn câu hỏi, mình sẽ trả lời ngay.`,
  nap: (env) =>
    `Hướng dẫn nạp tiền ${CONFIG.WEB_NAME}:\n` +
    `1) Mức nạp tối thiểu: ${CONFIG.MIN_DEPOSIT}\n` +
    `2) Chuyển khoản tới:\n${bankInfo(env)}\n` +
    `3) Nội dung chuyển khoản: đúng nội dung hiển thị trên trang nạp tiền\n` +
    `4) ${CONFIG.DEPOSIT_TIME}\n` +
    `Nạp xong nhưng chưa thấy cộng tiền: gửi mã đơn hoặc bill chuyển khoản cho admin @${CONFIG.ADMIN_USERNAME}.`,
  baohanh: () => `Chính sách bảo hành:\n${CONFIG.WARRANTY}`,
  don: () => `${CONFIG.ORDER_STUCK}\nAdmin: @${CONFIG.ADMIN_USERNAME}`,
  link: () => `${CONFIG.GET_LINK}`,
  lienhe: () => `Liên hệ admin trực tiếp: @${CONFIG.ADMIN_USERNAME}\nKhi nhắn, vui lòng ghi rõ mã đơn hoặc mã nạp tiền.`,
};

const MENU_KEYBOARD = {
  inline_keyboard: [
    [{ text: '💰 Cách nạp tiền', callback_data: 'nap' }, { text: '🛡 Bảo hành', callback_data: 'baohanh' }],
    [{ text: '⏳ Đơn chậm / kẹt', callback_data: 'don' }, { text: '🔗 Cách lấy link', callback_data: 'link' }],
    [{ text: '🏷 Hỏi giá dịch vụ', callback_data: 'gia' }],
    [{ text: '💬 Liên hệ admin', url: `https://t.me/${CONFIG.ADMIN_USERNAME}` }],
  ],
};

// ================== TIỆN ÍCH ==================
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

function isSpam(userId) {
  const now = Date.now();
  const last = lastSeen.get(userId) || 0;
  lastSeen.set(userId, now);
  if (lastSeen.size > 5000) lastSeen.clear();   // tránh tràn bộ nhớ
  return now - last < COOLDOWN_MS;
}

function trimReply(text) {
  const t = String(text || '').trim();
  return t.length > MAX_REPLY_CHARS ? t.slice(0, MAX_REPLY_CHARS) + '…' : t;
}

async function tg(env, method, payload) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return r.ok;
}

const sendText = (env, chatId, text, extra = {}) =>
  tg(env, 'sendMessage', { chat_id: chatId, text: trimReply(text), ...extra });

// ================== TRA GIÁ THẬT (không để AI bịa giá) ==================
const PRICE_WORDS = ['giá', 'gia', 'bao nhiêu', 'bao nhieu', 'price', 'bao tiền', 'bao tien', 'đơn giá', 'don gia'];

function isPriceQuestion(text) {
  const t = text.toLowerCase();
  return PRICE_WORDS.some((w) => t.includes(w));
}

async function loadServices(env) {
  if (!env.SHOP_API_URL) return null;
  try {
    const r = await fetch(`${env.SHOP_API_URL.replace(/\/$/, '')}/api/services`);
    if (!r.ok) return null;
    const data = await r.json();
    if (data.degraded || !Array.isArray(data.services)) return null;
    return data.services.filter((s) => s.service != null && s.enabled !== false);
  } catch {
    return null;
  }
}

function keywordsOf(text) {
  const stop = new Set(['giá', 'gia', 'bao', 'nhiêu', 'nhieu', 'bao nhiêu', 'của', 'cua', 'dịch', 'vụ', 'vu', 'là', 'la', 'với', 'voi', 'cho', 'và', 'va', 'mình', 'minh', 'tôi', 'toi', 'hỏi', 'hoi', 'please', 'ạ', 'à', 'nhé', 'the']);
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !stop.has(w));
}

function formatPrices(services, keywords) {
  const scored = services
    .map((s) => {
      const hay = `${s.name} ${s.platform || ''} ${s.category || ''}`.toLowerCase();
      const score = keywords.reduce((a, k) => a + (hay.includes(k) ? 1 : 0), 0);
      return { s, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map((x) => x.s);
  if (!scored.length) return null;
  const lines = scored.map((s) => {
    const per1000 = Math.round(Number(s.rate) * 1000).toLocaleString('vi-VN');
    return `• [${s.service}] ${s.name}\n  Giá: ${per1000}đ / 1.000 · SL: ${s.min} - ${s.max}`;
  });
  return `Giá tham khảo (lấy trực tiếp từ hệ thống ${CONFIG.WEB_NAME}):\n${lines.join('\n')}\nGiá có thể thay đổi, đặt đơn theo giá hiện tại.`;
}

async function priceReply(env, text) {
  const services = await loadServices(env);
  if (!services) {
    return `Hiện mình chưa lấy được bảng giá. Vui lòng liên hệ admin @${CONFIG.ADMIN_USERNAME} để được báo giá.`;
  }
  const kw = keywordsOf(text);
  const out = kw.length ? formatPrices(services, kw) : null;
  return out || `Mình chưa tìm thấy dịch vụ khớp với câu hỏi. Bạn ghi rõ tên dịch vụ (ví dụ: Instagram follow) hoặc liên hệ admin @${CONFIG.ADMIN_USERNAME}.`;
}

// ================== AI: GROQ CHÍNH, GEMINI DỰ PHÒNG ==================
function systemPrompt(env) {
  return [
    `Bạn là trợ lý CSKH của web SMM ${CONFIG.WEB_NAME}. Chỉ trả lời về web này, bằng tiếng Việt, ngắn gọn (tối đa 5 câu).`,
    `Thông tin nạp tiền: mức tối thiểu ${CONFIG.MIN_DEPOSIT}. ${bankInfo(env)}. ${CONFIG.DEPOSIT_TIME}`,
    `Chính sách bảo hành & đơn hàng: ${CONFIG.WARRANTY}`,
    `Đơn chậm/kẹt: ${CONFIG.ORDER_STUCK}`,
    `Cách lấy link: ${CONFIG.GET_LINK}`,
    `Admin hỗ trợ: @${CONFIG.ADMIN_USERNAME}.`,
    'QUY TẮC BẮT BUỘC:',
    '- Chỉ trả lời dựa trên thông tin trên. Không tự bịa giá, không hứa hoàn tiền, không cam kết thời gian hoàn thành chính xác.',
    '- Không biết câu trả lời thì nói không rõ và hướng khách tới admin.',
    '- Nếu khách báo lỗi cần kiểm tra hệ thống (nạp chưa cộng, đơn kẹt, lỗi đơn), lịch sự xin Mã đơn hoặc Bill chuyển khoản và hướng dẫn liên hệ admin.',
    '- Không trả lời các chủ đề ngoài web này.',
  ].join('\n');
}

async function callGroq(env, text) {
  if (!env.GROQ_API_KEY) throw new Error('no-groq');
  const r = await fetch(GROQ_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.GROQ_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: GROQ_MODEL,
      max_tokens: MAX_TOKENS,
      temperature: 0.2,
      messages: [
        { role: 'system', content: systemPrompt(env) },
        { role: 'user', content: text },
      ],
    }),
  });
  if (!r.ok) throw Object.assign(new Error('groq-' + r.status), { status: r.status });
  const data = await r.json();
  const out = data?.choices?.[0]?.message?.content;
  if (!out) throw new Error('groq-empty');
  return out;
}

async function callGemini(env, text) {
  if (!env.GEMINI_API_KEY) throw new Error('no-gemini');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${env.GEMINI_API_KEY}`;
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt(env) }] },
      contents: [{ role: 'user', parts: [{ text }] }],
      generationConfig: { maxOutputTokens: MAX_TOKENS, temperature: 0.2 },
    }),
  });
  if (!r.ok) throw new Error('gemini-' + r.status);
  const data = await r.json();
  const out = data?.candidates?.[0]?.content?.parts?.map((p) => p.text).join('');
  if (!out) throw new Error('gemini-empty');
  return out;
}

async function aiReply(env, text) {
  try {
    return await callGroq(env, text);
  } catch (e) {
    // Groq lỗi hoặc 429 (hết lượt) -> chuyển sang Gemini
    return await callGemini(env, text);
  }
}

// ================== XỬ LÝ CẬP NHẬT TỪ TELEGRAM ==================
async function handleCallback(env, cb) {
  await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id });
  const chatId = cb.message.chat.id;
  const key = cb.data;
  if (key === 'gia') return sendText(env, chatId, 'Nhắn tên dịch vụ bạn muốn hỏi giá, ví dụ: "giá instagram follow".');
  const fn = CANNED[key];
  if (fn) return sendText(env, chatId, fn(env), { reply_markup: MENU_KEYBOARD });
}

async function handleMessage(env, msg) {
  // Bỏ qua tin nhắn từ bot (tránh bot tự trả lời chính nó) và tin không có chữ
  if (msg.from?.is_bot) return;
  const chatId = msg.chat.id;
  if (typeof msg.text !== 'string' || !msg.text.trim()) {
    return sendText(env, chatId, 'Mình chỉ đọc được tin nhắn chữ. Bạn vui lòng nhắn bằng chữ nhé.');
  }
  if (isSpam(msg.from.id)) return;   // đang gửi quá nhanh: bỏ qua

  const text = msg.text.trim();
  const cmd = text.split(/\s+/)[0].toLowerCase().split('@')[0];

  if (cmd === '/start') return sendText(env, chatId, CANNED.start(), { reply_markup: MENU_KEYBOARD });
  if (cmd === '/nap') return sendText(env, chatId, CANNED.nap(env), { reply_markup: MENU_KEYBOARD });
  if (cmd === '/baohanh') return sendText(env, chatId, CANNED.baohanh(), { reply_markup: MENU_KEYBOARD });
  if (cmd === '/lienhe') return sendText(env, chatId, CANNED.lienhe(), { reply_markup: MENU_KEYBOARD });
  if (cmd === '/gia') return sendText(env, chatId, await priceReply(env, text.slice(4).trim() || text));

  // Câu hỏi về giá: trả theo dữ liệu thật, không dùng AI
  if (isPriceQuestion(text)) {
    return sendText(env, chatId, await priceReply(env, text), { reply_markup: MENU_KEYBOARD });
  }

  // Câu hỏi tự do: AI (Groq -> Gemini)
  try {
    const answer = await aiReply(env, text);
    return sendText(env, chatId, answer, { reply_markup: MENU_KEYBOARD });
  } catch {
    return sendText(env, chatId, `Hiện hệ thống trả lời đang bận. Vui lòng thử lại sau hoặc liên hệ admin @${CONFIG.ADMIN_USERNAME}.`);
  }
}

// ================== ENTRY POINT ==================
export default {
  async fetch(request, env) {
    if (request.method !== 'POST') return new Response('Bot CSKH đang chạy.', { status: 200 });

    // Xác thực webhook bằng secret token (đặt khi setWebhook)
    if (env.WEBHOOK_SECRET) {
      const token = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
      if (token !== env.WEBHOOK_SECRET) return new Response('Forbidden', { status: 403 });
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response('Bad Request', { status: 400 });
    }

    try {
      if (update.callback_query) await handleCallback(env, update.callback_query);
      else if (update.message) await handleMessage(env, update.message);
    } catch (e) {
      // Không ném lỗi ra ngoài để Telegram không gửi lại cập nhật liên tục
      console.log('handler error', e && e.message);
    }
    return json({ ok: true });
  },
};
