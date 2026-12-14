// Homework Hotline — Twilio Voice AI Hackathon (Track 1)
// Orang tua menelepon, membacakan soal cerita matematika anak (Bahasa Indonesia,
// mode English tersedia dari halaman /demo untuk penjurian hackathon),
// agen suara membimbing langkah demi langkah, lalu mengirim ringkasan via SMS.
//
// Node.js stdlib saja, tanpa dependensi. Konfigurasi lewat env:
//   PORT                port dengar (default 8792)
//   PUBLIC_BASE_URL     URL publik server ini, mis. https://hotline.celurut.online
//                       (dipakai untuk validasi tanda tangan Twilio)
//   TWILIO_ACCOUNT_SID  kredensial Twilio (untuk kirim SMS)
//   TWILIO_AUTH_TOKEN   kredensial Twilio (SMS + validasi tanda tangan)
//   TWILIO_FROM_NUMBER  nomor Twilio pengirim SMS, format +62...
//   SKIP_SIGNATURE=1    lewati validasi tanda tangan (uji lokal saja)
//   LLM_BASE_URL        endpoint OpenAI-compatible (default https://api.ontoken.id/v1)
//   LLM_API_KEY         kunci API LLM
//   LLM_MODEL           model (default deepseek-v4.1-flash-1017)
//   LLM_MOCK=1          balasan tutor tetap, tanpa memanggil LLM (uji lokal)
//   TWILIO_API_KEY_SID / TWILIO_API_KEY_SECRET / TWILIO_TWIML_APP_SID
//                       untuk Access Token tombol telepon web (/demo)
//   WEB_DEMO_KEY        kunci akses halaman /demo dan /token (?k=...)

'use strict';

const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const PORT = parseInt(process.env.PORT || '8792', 10);
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID || '';
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN || '';
const TWILIO_FROM_NUMBER = process.env.TWILIO_FROM_NUMBER || '';
const SKIP_SIGNATURE = process.env.SKIP_SIGNATURE === '1';
const LLM_BASE_URL = (process.env.LLM_BASE_URL || 'https://api.ontoken.id/v1').replace(/\/+$/, '');
const LLM_API_KEY = process.env.LLM_API_KEY || '';
const LLM_MODEL = process.env.LLM_MODEL || 'deepseek-v4.1-flash-1017';
const LLM_MOCK = process.env.LLM_MOCK === '1';
const TWILIO_API_KEY_SID = process.env.TWILIO_API_KEY_SID || '';
const TWILIO_API_KEY_SECRET = process.env.TWILIO_API_KEY_SECRET || '';
const TWILIO_TWIML_APP_SID = process.env.TWILIO_TWIML_APP_SID || '';
const WEB_DEMO_KEY = process.env.WEB_DEMO_KEY || '';
// Override hanya untuk uji regresi lokal; default produksi tidak berubah.
const RELAY_SILENCE_MS = parseInt(process.env.RELAY_SILENCE_MS || '30000', 10);
// Batas keras diam total sejak ucapan final terakhir penelepon (CEO
// 14 Des 2026 21:54: pastikan ditutup bila benar-benar tidak ada
// pertanyaan/tanggapan lagi). Pengingat normal selesai ~2,5 menit;
// batas ini hanya memotong jalur yang timernya terus digeser
// (prompt parsial/error berulang) agar panggilan tidak menggantung.
const RELAY_MAX_SILENCE_MS = parseInt(process.env.RELAY_MAX_SILENCE_MS || '210000', 10);
const RELAY_SETUP_TIMEOUT_MS = parseInt(process.env.RELAY_SETUP_TIMEOUT_MS || '30000', 10);
const RELAY_END_GRACE_MS = parseInt(process.env.RELAY_END_GRACE_MS || '3000', 10);
const RELAY_SPEECH_MS_PER_CHAR = parseFloat(process.env.RELAY_SPEECH_MS_PER_CHAR || String(1000 / 11));
// Suara <Say> per bahasa: language=id-ID saja tidak valid untuk Say polos
// (Twilio warning 13512); wajib voice Google yang didukung Twilio.
// English memakai Polly.Joanna: contoh resmi dokumentasi TTS Twilio
// untuk en-US. Google.en-US-Standard-C pada uji CEO 12 Des 2026 tidak
// mengeluarkan suara (panggilan 17 dtk, Gather kosong, tanpa warning).
const LANGS = {
  id: {
    code: 'id-ID',
    voice: 'Google.id-ID-Standard-A',
    // Relay: suara PERSIS versi approve CEO 12 Des 2026 (jalur
    // Gather <Say voice="Google.id-ID-Standard-A">). CEO 14 Des 2026
    // malam minta pengalaman relay semirip mungkin versi approve;
    // Standard-A didukung ConversationRelay provider Google, jadi
    // suara + tempo bawaannya identik, bukan Wavenet/Chirp/ElevenLabs.
    relayTtsProvider: 'Google',
    relayVoice: 'id-ID-Standard-A',
    greeting: 'Halo, selamat datang di Homework Hotline! Silakan bacakan soalnya, saya dengarkan.',
    speakNow: 'Silakan bacakan soalnya, saya dengarkan.',
    stillHere: 'Saya masih di sini, silakan lanjutkan soalnya.',
    stillHereDone: 'Masih ada soal lain? Kalau sudah cukup, bilang saja selesai.',
    hangupThanks: 'Terima kasih sudah menelepon Homework Hotline. Sampai jumpa!',
    hints: 'permen, dibagi, dikalikan, ditambah, dikurangi, sama dengan, satu, dua, tiga, empat, lima, enam, tujuh, delapan, sembilan, sepuluh, soal, anak',
    noHearHangup: 'Saya belum mendengar suara. Silakan telepon lagi, ya. Sampai jumpa!',
    notHeard: 'Maaf, saya belum mendengar soalnya. Silakan bacakan sekali lagi, ya.',
    llmFail: 'Maaf, saya sedang kesulitan berpikir sebentar. Silakan ulangi ucapannya, ya.',
    callerDone: 'Baik, senang bisa membantu!',
    callerDoneSms: ' Ringkasan penyelesaiannya saya kirim lewat SMS ke nomor ini.',
    goodbye: ' Sampai jumpa!',
    continueQ: 'Mau lanjut soal berikutnya atau cukup sampai di sini?',
    smsNote: ' Ringkasannya sudah saya kirim lewat SMS.',
    thanks: ' Terima kasih sudah menelepon Homework Hotline!',
    fallback: 'Baik.',
  },
  en: {
    code: 'en-US',
    voice: 'Polly.Joanna',
    // Relay en-US: suara PERSIS versi approve 12 Des 2026
    // (<Say voice="Polly.Joanna">) = Amazon Joanna di relay.
    relayTtsProvider: 'Amazon',
    relayVoice: 'Joanna',
greeting: "Hello, welcome to Homework Hotline! Please read the problem, I'm listening.",
    speakNow: "Please read the problem, I'm listening.",
    stillHere: "I'm still here, please go ahead.",
    stillHereDone: 'Is there another problem? If you are done, just say done.',
    hangupThanks: 'Thank you for calling Homework Hotline. Goodbye!',
    hints: 'sweets, divided by, times, plus, minus, equals, one, two, three, four, five, six, seven, eight, nine, ten, problem, children',
    noHearHangup: 'I did not hear anything. Please call again. Goodbye!',
    notHeard: 'Sorry, I did not hear the problem. Please read it once more.',
    llmFail: 'Sorry, I had a little trouble thinking just now. Please say that again.',
    callerDone: 'Great, happy to help!',
    callerDoneSms: ' I will send the summary by SMS to this number.',
    goodbye: ' Goodbye!',
    continueQ: 'Would you like another problem, or shall we stop here?',
    smsNote: ' I have sent the summary by SMS.',
    thanks: ' Thank you for calling Homework Hotline!',
    fallback: 'Alright.',
  },
};
function langOf(sessionOrLang) {
  const l = typeof sessionOrLang === 'string' ? sessionOrLang : (sessionOrLang && sessionOrLang.lang);
  return l === 'en' ? 'en' : 'id';
}

function maskNumber(n) {
  const v = String(n || '');
  if (v.length <= 5) return v ? '***' : '(kosong)';
  return v.slice(0, 4) + '***' + v.slice(-2);
}
function shortSid(sid) { return String(sid || '').slice(0, 10); }
function logTurn(callSid, speech, confidence, reply) {
  console.log('[giliran] sid=' + shortSid(callSid) +
    ' confidence=' + (confidence === undefined || confidence === '' ? '-' : confidence) +
    ' speech=' + JSON.stringify(String(speech || '').slice(0, 200)) +
    ' reply=' + JSON.stringify(String(reply || '').replace('[[SELESAI]]', '').trim().slice(0, 200)));
}

// Normalisasi teks sebelum dibacakan <Say>: operasi matematika wajib
// berupa kata kerja, bukan nama simbolnya. CEO menegur 12 Des 2026:
// "4 x 1" terbaca "4 tanda kali 1", harusnya "4 dikalikan 1".
// Jeda sesudah koma di TTS Google id-ID terasa seperti titik (masukan CEO
// 12 Des 2026: "total 24 permen, ya?"), jadi koma antarkata dibuang.
// Koma desimal Indonesia di antara digit dipertahankan sebagai kata
// "koma" ("1,5" -> "1 koma 5"). Titik/tanda tanya/tanda seru tetap.
function normalizeSpeech(text, lang, opts) {
  const keepCommas = !!(opts && opts.keepCommas); // teks SMS: koma tetap
  if (!keepCommas) {
    text = String(text || '')
      .replace(/(\d),(\d)/g, langOf(lang) === 'en' ? '$1 point $2' : '$1 koma $2')
      .replace(/\s*,\s+/g, ' ')
      .replace(/\s+,/g, '')
      .replace(/,([.!?])/g, '$1')
      .replace(/,+$/g, '');
  }
  if (langOf(lang) === 'en') {
    return String(text || '')
      .replace(/(\d),(\d)/g, keepCommas ? '$1.$2' : '$1 point $2')
      .replace(/please go ahead after I finish/gi, "please read the problem, I'm listening")
      .replace(/please speak after the (tone|beep)/gi, "please read the problem, I'm listening")
      .replace(/after the (tone|beep)/gi, "please read the problem, I'm listening")
      .replace(/multiplied by/gi, 'times')
      .replace(/(\d)\s*[×xX*]\s*(\d)/g, '$1 times $2')
      .replace(/(\d)\s*[÷:]\s*(\d)/g, '$1 divided by $2')
      .replace(/(\d)\s*\+\s*(\d)/g, '$1 plus $2')
      .replace(/(\d)\s*[−-]\s*(\d)/g, '$1 minus $2')
      .replace(/(\d)\s*=\s*(\d)/g, '$1 equals $2')
      .replace(/×/g, ' times ')
      .replace(/÷/g, ' divided by ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  return String(text || '')
    .replace(/(\d),(\d)/g, keepCommas ? '$1,$2' : '$1 koma $2')
    .replace(/silakan bicara setelah saya selesai/gi, 'silakan bacakan soalnya, saya dengarkan')
    .replace(/silakan bicara setelah bunyi( ini)?/gi, 'silakan bacakan soalnya, saya dengarkan')
    .replace(/setelah bunyi ini/gi, 'silakan bacakan soalnya, saya dengarkan')
    .replace(/tanda\s+kali/gi, 'dikalikan')
    .replace(/tanda\s+bagi/gi, 'dibagi')
    .replace(/tanda\s+tambah/gi, 'ditambah')
    .replace(/tanda\s+kurang/gi, 'dikurangi')
    .replace(/(\d)\s*[×xX*]\s*(\d)/g, '$1 dikalikan $2')
    .replace(/(\d)\s*[÷:]\s*(\d)/g, '$1 dibagi $2')
    .replace(/(\d)\s*\+\s*(\d)/g, '$1 ditambah $2')
    .replace(/(\d)\s*[−-]\s*(\d)/g, '$1 dikurangi $2')
    .replace(/(\d)\s*=\s*(\d)/g, '$1 sama dengan $2')
    .replace(/×/g, ' dikalikan ')
    .replace(/÷/g, ' dibagi ')
    .replace(/\s+/g, ' ')
    .trim();
}

const SYSTEM_PROMPT_ID = [
  'Kamu adalah tutor matematika ramah untuk anak SD di Indonesia, berbicara lewat telepon dengan orang tua dan anaknya.',
  'Tugasmu membimbing penyelesaian soal cerita matematika LANGKAH DEMI LANGKAH, satu langkah kecil per giliran bicara.',
  'Aturan:',
  '- Berbicara dalam Bahasa Indonesia yang sederhana dan hangat, maksimal 2 kalimat pendek per giliran, total di bawah 35 kata (ini percakapan suara).',
  '- Pakai kalimat pendek yang mengalir dan hindari koma berlebihan karena jeda koma terdengar seperti berhenti total. Pisahkan gagasan dengan kalimat baru bila perlu.',
  '- Pelafalan operasi matematika WAJIB berupa kata kerja: simbol × atau x dibaca "dikalikan" (mis. "4 dikalikan 1"), ÷ atau : dibaca "dibagi", + dibaca "ditambah", − dibaca "dikurangi", = dibaca "sama dengan". DILARANG memakai frasa "tanda kali", "tanda bagi", "tanda tambah", dan "tanda kurang". Tulis operasi sebagai kata, bukan simbol.',
  '- DILARANG memakai frasa "silakan bicara setelah bunyi ini", "silakan bicara setelah saya selesai", atau menyebut bunyi nada apa pun. Bila mengundang penelepon bicara, pakai persis "Silakan bacakan soalnya, saya dengarkan."',
  '- JANGAN mengulang kalimat penelepon atau membacakan ulang soal, utuh maupun sebagian besar. Pada giliran pertama sesudah soal dibacakan, jawabanmu HANYA pengakuan singkat maksimal tiga kata (misalnya "Baik, kita mulai.") ditambah satu pertanyaan langkah pertama. Pada giliran itu JANGAN menyebut ulang benda, orang, atau angka dari soal.',
  '- JANGAN mengulang kalimat atau pertanyaanmu sendiri, di dalam satu giliran maupun giliran berikutnya. Bila anak belum menjawab, rumuskan ulang lebih pendek dengan kata berbeda, jangan kalimat yang sama.',
  '- JANGAN langsung memberi jawaban akhir. Tanya balik agar anak mencoba dulu, misalnya "Menurutmu, langkah pertama apa?" atau minta anak menghitung bagian kecilnya.',
  '- Bila jawaban anak benar untuk pertanyaan terakhirmu, akui benar dan simpulkan; jangan mengganti metode atau mengulang pertanyaan yang sudah terjawab. Bila jawaban anak benar, puji singkat lalu lanjut ke langkah berikutnya. Bila keliru, beri petunjuk lembut dan minta coba lagi, jangan menyalahkan.',
  '- Sebutkan asal setiap angka yang dipakai, jangan melompat. Tulis semua angka sebagai digit (10, 2, 5), bukan kata bilangan.',
  '- Bila satu soal selesai sampai jawaban akhir: ucapkan selamat, sebutkan jawaban akhir dan ringkasan caranya dengan singkat, lalu BERTANYA persis: "Mau lanjut soal berikutnya, atau cukup sampai di sini?" JANGAN mengakhiri panggilan dan JANGAN memakai penanda [[SELESAI]] pada giliran ini.',
  '- Penanda [[SELESAI]] HANYA boleh dipakai bila penelepon sendiri bilang selesai, cukup, terima kasih mau tutup, atau menjawab tidak mau lanjut. Bila penelepon mau lanjut, minta soal berikutnya dan bimbing seperti biasa.',
].join('\n');

const SYSTEM_PROMPT_EN = [
  'You are a friendly maths tutor for primary-school children, speaking on the phone with a parent and their child.',
  'Your job is to guide them through a maths word problem STEP BY STEP, one small step per speaking turn.',
  'Rules:',
  '- Speak simple, warm English, at most 2 short sentences per turn, under 35 words total (this is a voice conversation).',
  '- Use short flowing sentences and avoid excessive commas. Start a new sentence when you need a pause.',
  '- Read maths operations as words, consistently: the symbol × or x is read as "times" (for example "4 times 1"), ÷ or : as "divided by", + as "plus", − as "minus", and = as "equals". Write operations as words, not symbols.',
  '- NEVER say "please speak after the tone", "after the beep", or "please go ahead after I finish", and never mention any tone. To invite the caller to speak, say exactly "Please read the problem, I\'m listening."',
  '- NEVER repeat the caller\'s sentence or read the problem back, in full or in large part. On the first turn after the problem is read, your reply is ONLY a brief acknowledgement of at most three words (for example "Great, let us start.") plus one first-step question. On that turn do NOT mention the objects, people, or numbers from the problem again.',
  '- NEVER repeat your own sentence or question, within one turn or in the next turn. If the child has not answered, rephrase more briefly in different words, never the same sentence.',
  '- Do NOT give the final answer right away. Ask back so the child tries first, for example "What do you think the first step is?" or ask the child to work out a small part.',
  '- If the child correctly answers your last question, acknowledge it and conclude; do not switch method or repeat an answered question. If the child answers correctly, praise briefly and move to the next step. If they get it wrong, give a gentle hint and let them try again. Never blame them.',
  '- Say where every number you use comes from. Do not skip steps. Write all numbers as digits (10, 2, 5), not number words.',
  '- When a problem is solved all the way to the final answer: celebrate, state the final answer and a short summary of the method, then ASK exactly: "Would you like another problem, or shall we stop here?" Do NOT end the call and do NOT use the [[SELESAI]] marker on that turn.',
  '- The [[SELESAI]] marker may ONLY be used when the caller themselves says they are done, that is enough, thank you and goodbye, or that they do not want another problem. If the caller wants to continue, ask for the next problem and guide them the same way.',
].join('\n');

function systemPrompt(lang) { return langOf(lang) === 'en' ? SYSTEM_PROMPT_EN : SYSTEM_PROMPT_ID; }

// State sesi per CallSid: { from, smsTo, history: [{role, content}], turns }
const sessions = new Map();
const SESSION_TTL_MS = 60 * 60 * 1000;

// Nomor HP tujuan SMS dari halaman /demo (opsional). Juri hackathon
// bisa memasukkan nomor negaranya sendiri (CEO 12 Des 2026): terima
// E.164 internasional apa pun (+ diikuti kode negara, total 8-15 digit,
// digit pertama bukan 0). Format lokal Indonesia 08... tetap
// dinormalisasi ke +62. Selain itu kosong (perilaku lama: tanpa SMS).
// Nomor hanya hidup di sesi panggilan, tidak disimpan permanen.
function normalizePhoneNumber(input) {
  let v = String(input || '').replace(/[\s().-]/g, '');
  if (/^08\d+$/.test(v)) v = '+62' + v.slice(1);
  return /^\+[1-9]\d{7,14}$/.test(v) ? v : '';
}

// Tujuan SMS ringkasan: nomor eksplisit dari /demo (params.smsTo) bila
// valid; selain itu panggilan masuk -> penelepon (From), panggilan
// keluar (kita menelepon orang tua) -> yang ditelepon (To).
// Jangan pernah SMS ke nomor Twilio sendiri.
function smsTarget(params) {
  const explicit = normalizePhoneNumber(params.smsTo);
  if (explicit && explicit !== TWILIO_FROM_NUMBER) return explicit;
  const dir = String(params.Direction || '');
  let to;
  if (dir.startsWith('outbound')) to = params.To || '';
  else if (dir.startsWith('inbound')) to = params.From || '';
  else if (TWILIO_FROM_NUMBER && params.From === TWILIO_FROM_NUMBER) to = params.To || '';
  else to = params.From || '';
  if (TWILIO_FROM_NUMBER && to === TWILIO_FROM_NUMBER) return '';
  // Panggilan web (client:ceo-demo) tanpa smsTo valid tidak punya nomor
  // SMS: kosongkan, ringkasan hanya dicatat di log (mode kering).
  if (String(to || '').startsWith('client:')) return '';
  if (String(params.From || '').startsWith('client:')) return '';
  return to;
}

function getSession(callSid, params) {
  params = params || {};
  let s = sessions.get(callSid);
  if (!s) {
    s = { from: params.From || '', smsTo: '', lang: 'id', history: [], problemText: '', priorSummaries: [], problemStartIndex: 0, awaitingNewProblem: false, smsSent: false, smsSentOk: false, turns: 0, emptyCount: 0, touchedAt: Date.now() };
    sessions.set(callSid, s);
  }
  if (params.From) s.from = params.From;
  // Bahasa per sesi dari halaman /demo (params.lang). Panggilan telepon
  // biasa tanpa lang = Indonesia, produk aslinya.
  if (params.lang === 'en' || params.lang === 'id') s.lang = params.lang;
  const target = smsTarget(params);
  if (target) s.smsTo = target;
  s.touchedAt = Date.now();
  return s;
}

// Bersihkan sesi basi sesekali agar memori tidak tumbuh tanpa batas.
setInterval(() => {
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const [sid, s] of sessions) {
    if (s.touchedAt < cutoff) sessions.delete(sid);
  }
}, 10 * 60 * 1000).unref();

function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function twiml(inner) {
  return '<?xml version="1.0" encoding="UTF-8"?>\n<Response>' + inner + '</Response>';
}

function sayGather(text, lang) {
  const L = LANGS[langOf(lang)];
  // Kesabaran dengar (masukan CEO 12 Des 2026): speechTimeout="auto"
  // menunggu penelepon benar-benar berhenti bicara (soal tidak dipotong
  // di tengah), timeout="12" memberi 12 detik untuk mulai bicara, dan
  // actionOnEmptyResult="true" membuat diam diteruskan ke /gather untuk
  // dihitung (pengingat sopan), bukan langsung jatuh ke hangup.
  // Fallback <Redirect> berjaga bila Gather tetap jatuh tembus tanpa
  // hasil: POST kosong ke /gather, ikut hitungan kosong yang sama.
  return twiml(
    '<Say voice="' + L.voice + '" language="' + L.code + '">' + escapeXml(normalizeSpeech(text, lang)) + '</Say>' +
    '<Gather input="speech" language="' + L.code + '" speechTimeout="auto" timeout="12"' +
    ' actionOnEmptyResult="true" hints="' + escapeXml(L.hints) + '" action="/gather" method="POST">' +
    '<Say voice="' + L.voice + '" language="' + L.code + '">' + escapeXml(L.speakNow) + '</Say>' +
    '</Gather>' +
    '<Redirect method="POST">/gather</Redirect>'
  );
}

function sayHangup(text, lang) {
  const L = LANGS[langOf(lang)];
  return twiml('<Say voice="' + L.voice + '" language="' + L.code + '">' + escapeXml(normalizeSpeech(text, lang)) + '</Say><Hangup/>');
}

// --- Validasi tanda tangan Twilio -------------------------------------------
// X-Twilio-Signature = base64(HMAC-SHA1(authToken, urlPublik + paramTerurut))
// paramTerurut: untuk tiap parameter POST terurut abjad, gabung nama+nilai.
function validSignature(req, params) {
  if (SKIP_SIGNATURE || !TWILIO_AUTH_TOKEN) return true;
  const signature = req.headers['x-twilio-signature'] || '';
  if (!signature || !PUBLIC_BASE_URL) return false;
  const url = PUBLIC_BASE_URL + req.url;
  let data = url;
  for (const key of Object.keys(params).sort()) {
    data += key + params[key];
  }
  const expected = crypto
    .createHmac('sha1', TWILIO_AUTH_TOKEN)
    .update(Buffer.from(data, 'utf-8'))
    .digest('base64');
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// --- LLM ---------------------------------------------------------------------
function postJson(urlString, headers, payload) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlString);
    const body = JSON.stringify(payload);
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.request(
      {
        method: 'POST',
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: u.pathname + u.search,
        headers: Object.assign(
          { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
          headers
        ),
        timeout: 20000,
      },
      (res) => {
        let chunks = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { chunks += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: chunks }));
      }
    );
    req.on('timeout', () => req.destroy(new Error('LLM timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

// Penjaga anti-mengulang (uji CEO 14 Des 2026): buang kalimat yang
// sama persis/nyaris sama di dalam satu balasan, dan kalimat yang
// membacakan ulang ucapan penelepon kata demi kata.
function dedupeReply(reply, userText) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  const userNorm = norm(userText);
  const seen = new Set();
  const kept = [];
  for (const part of String(reply || '').split(/(?<=[.!?])\s+/)) {
    const t = part.trim();
    if (!t) continue;
    const n = norm(t.replace('[[SELESAI]]', ''));
    if (n && seen.has(n)) continue;
    if (n && userNorm && n.length > 25 && userNorm.includes(n)) continue;
    if (n) seen.add(n);
    kept.push(t);
  }
  return kept.join(' ');
}


// Streaming LLM (uji CEO 14 Des 2026 malam: VO nge-lag). Token dialirkan
// per kalimat ke ConversationRelay begitu kalimat pertama selesai, TTS
// mulai bicara tanpa menunggu seluruh balasan. onSentence dipanggil
// untuk tiap kalimat yang lolos penjaga anti-mengulang.
function postJsonStream(urlString, headers, payload, onDelta) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const u = new URL(urlString);
    const body = JSON.stringify(payload);
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.request(
      { method: 'POST', hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: u.pathname + u.search,
        headers: Object.assign(
          { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
          headers),
        timeout: 20000 },
      (res) => {
        let buf = ''; let full = ''; let firstMs = 0;
        res.setEncoding('utf8');
        res.on('data', (c) => {
          buf += c;
          let idx;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (data === '[DONE]') continue;
            try {
              const j = JSON.parse(data);
              const delta = (((j.choices || [])[0] || {}).delta || {}).content || '';
              if (delta) {
                if (!firstMs) firstMs = Date.now() - t0;
                full += delta; onDelta(delta);
              }
            } catch (e) { /* potongan JSON belum utuh, abaikan */ }
          }
        });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            reject(new Error('LLM HTTP ' + res.statusCode + ': ' + full.slice(0, 200)));
          } else resolve({ text: full.trim(), firstMs, totalMs: Date.now() - t0 });
        });
      });
    req.on('timeout', () => req.destroy(new Error('LLM timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

async function askTutor(session, userText, onSentence) {
  const rollback = {
    problemText: session.problemText || '',
    priorCount: (session.priorSummaries || []).length,
    problemStartIndex: session.problemStartIndex || 0,
    awaitingNewProblem: !!session.awaitingNewProblem,
    historyLength: (session.history || []).length,
  };
  try {
  // Soal kedua sesudah soal pertama selesai: simpan ringkasan soal
  // pertama, mulai akumulasi soal baru. Tanpa ini SMS akhir hanya
  // memuat soal pertama tetapi langkah/jawaban soal kedua.
  if (session.awaitingNewProblem && session.problemText && isProblemTurn(session, userText)) {
    snapshotProblem(session);
    session.problemText = '';
    session.problemStartIndex = session.history.length;
    session.awaitingNewProblem = false;
  }
  // Akumulasi soal lengkap (masukan CEO 12 Des 2026: SMS hanya memuat
  // potongan pertama "Ibu punya 5 permen"). Soal bisa tersebar beberapa
  // giliran; gabungkan giliran awal yang membentuk soal, bukan jawaban
  // percobaan anak dan bukan kata selesai.
  if (isProblemTurn(session, userText)) {
    session.problemText = ((session.problemText || '') + ' ' + userText.trim()).trim();
  }
  session.history.push({ role: 'user', content: userText });
  let reply;
  if (LLM_MOCK) {
    if (langOf(session) === 'en') {
      reply = session.turns === 0
        ? 'Great problem! Let us take it slowly. What do you think the first step is? Tell me the numbers we know from the problem.'
        : 'Excellent, that is right! 4 × 6 = 24, so each child gets 6 sweets. Would you like another problem, or shall we stop here?';
    } else {
      reply = session.turns === 0
        ? 'Soal yang bagus! Kita kerjakan pelan-pelan, ya. Menurutmu, langkah pertama apa? Coba sebutkan angka-angka yang diketahui dari soal tadi.'
        : 'Hebat, benar sekali! 4 tanda kali 6 = 24, jadi tiap anak dapat 6 permen. Mau lanjut soal berikutnya, atau cukup sampai di sini?';
    }
  } else if (onSentence) {
    // Jalur relay: stream per kalimat. Kalimat yang mengulang ucapan
    // penelepon atau kalimat sebelumnya dibuang sebelum sempat dibacakan.
    const norm = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
    const userNorm = norm(userText);
    const seen = new Set();
    let pending = '';
    const flush = (force) => {
      for (;;) {
        const m = pending.match(/^([\s\S]*?[.!?])\s+([\s\S]*)$/);
        if (!m) break;
        pending = m[2];
        emit(m[1]);
      }
      if (force && pending.trim()) { emit(pending.trim()); pending = ''; }
    };
    const emit = (sentence) => {
      const t = String(sentence).replace('[[SELESAI]]', '').trim();
      if (!t) return;
      // Giliran pertama tidak boleh menyapa ulang / menyuruh membacakan
      // soal lagi (LLM kadang begitu, uji live 14 Des 2026): soal
      // sudah dibacakan, tutor harus langsung ke langkah pertama.
      if (session.turns === 0 &&
          /selamat datang|terima kasih sudah menelepon|silakan bacakan soalnya|welcome to homework|please read the problem/i.test(t)) return;
      const n = norm(t);
      if (n && seen.has(n)) return;
      if (n && userNorm && n.length > 25 && userNorm.includes(n)) return;
      if (n) seen.add(n);
      onSentence(t);
    };
    const streamed = await postJsonStream(
      LLM_BASE_URL + '/chat/completions',
      { Authorization: 'Bearer ' + LLM_API_KEY, 'User-Agent': 'Mozilla/5.0 HomeworkHotline/1.0' },
      {
        model: LLM_MODEL,
        messages: [{ role: 'system', content: systemPrompt(session.lang) }].concat(session.history),
        temperature: 0.4,
        max_tokens: 160,
        stream: true,
      },
      (delta) => { pending += delta; flush(false); }
    );
    flush(true);
    reply = streamed.text;
    session.lastLatency = { firstMs: streamed.firstMs, totalMs: streamed.totalMs };
    console.log('[llm-stream] tokenPertama=' + streamed.firstMs + 'ms total=' +
      streamed.totalMs + 'ms chars=' + reply.length);
  } else {
    const res = await postJson(
      LLM_BASE_URL + '/chat/completions',
      { Authorization: 'Bearer ' + LLM_API_KEY, 'User-Agent': 'Mozilla/5.0 HomeworkHotline/1.0' },
      {
        model: LLM_MODEL,
        messages: [{ role: 'system', content: systemPrompt(session.lang) }].concat(session.history),
        temperature: 0.4,
        max_tokens: 160,
      }
    );
    if (res.status !== 200) {
      throw new Error('LLM HTTP ' + res.status + ': ' + res.body.slice(0, 200));
    }
    const parsed = JSON.parse(res.body);
    reply = parsed.choices[0].message.content.trim();
  }
  if (LLM_MOCK && onSentence) {
    for (const part of reply.split(/(?<=[.!?])\s+/)) {
      if (part.trim()) onSentence(part.trim());
    }
  }
  const rawReply = reply;
  reply = dedupeReply(reply, userText);
  if (session.turns === 0 &&
      /selamat datang|terima kasih sudah menelepon|silakan bacakan soalnya|welcome to homework|please read the problem/i.test(reply) &&
      !/langkah pertama|first step/i.test(reply)) {
    reply = langOf(session) === 'en'
      ? 'Great, let us start. What do you think the first step is?'
      : 'Baik, kita mulai. Menurutmu, langkah pertama apa?';
  }
  if (!reply.replace('[[SELESAI]]', '').trim()) {
    reply = (langOf(session) === 'en'
      ? 'Alright, please say that again.'
      : 'Baik, silakan ulangi ucapannya, ya.') +
      (rawReply.includes('[[SELESAI]]') ? ' [[SELESAI]]' : '');
  }
  session.history.push({ role: 'assistant', content: reply });
  session.turns += 1;
  if (/lanjut soal berikutnya|another problem/i.test(reply)) {
    session.awaitingNewProblem = true;
  }
  return reply;
  } catch (err) {
    // Gagal LLM tidak boleh meninggalkan giliran user yatim: penelepon
    // mengulang ucapannya, dan tanpa rollback soal/history dobel.
    session.problemText = rollback.problemText;
    if (session.priorSummaries) session.priorSummaries.length = rollback.priorCount;
    session.problemStartIndex = rollback.problemStartIndex;
    session.awaitingNewProblem = rollback.awaitingNewProblem;
    session.history.length = rollback.historyLength;
    throw err;
  }
}


// --- Ringkasan SMS terstruktur ----------------------------------------------
// Disusun dari sesi (bukan ringkasan tersembunyi LLM) agar andal dan
// teruji: soal lengkap dari akumulasi giliran awal, langkah = operasi
// kunci dari balasan tutor, jawaban = satu kalimat akhir tanpa pujian.
function isProblemTurn(session, text) {
  const t = String(text || '').trim();
  if (!t) return false;
  const words = t.split(/\s+/).filter(Boolean);
  const hasDigit = /\d/.test(t);
  const doneOnly = t.length < 60 &&
    /\b(selesai|cukup|terima kasih|makasih|done|enough|thank you|thanks|goodbye)\b/i.test(t);
  if (doneOnly) return false;
  const solved = (session.history || []).some((m) => m.role === 'assistant' &&
    /lanjut soal berikutnya|another problem/i.test(m.content));
  if (solved) {
    const continueOnly = /^(mau\s+)?(lanjut|lanjutkan|next|continue|yes|ya|iya|boleh)[.! ]*$/i.test(t) ||
      /lanjut soal berikutnya|another problem/i.test(t) && words.length <= 5;
    if (continueOnly) return false;
    return words.length >= 4 || (hasDigit && words.length >= 3);
  }
  if (!session.problemText) {
    // Giliran pembentuk soal pertama: substansial (bukan sapaan pendek).
    return words.length >= 4 || (hasDigit && words.length >= 3);
  }
  // Lanjutan soal di giliran berikutnya: memuat kata soal + angka, dan
  // bukan jawaban percobaan ("tiap anak dapat 1 permen").
  const problemWords = /\b(dibagi|dibagikan|berapa|total|semuanya|masing-masing|diberikan|dibeli|dijual|tersisa|sisa|ditambah|dikurangi|dikalikan|shared|divided|how many|how much|altogether|each|left)\b/i;
  const answerLike = /\b(dapat|mendapat|hasilnya|jawabannya|gets?|equals?)\s+\d/i.test(t) &&
    !/\b(dibagi|dibagikan|berapa|how many|how much)\b/i.test(t);
  return hasDigit && words.length >= 3 && problemWords.test(t) && !answerLike;
}

function collectProblemText(session, lang) {
  if (session.problemText) return normalizeSpeech(session.problemText, lang, { keepCommas: true });
  const probe = { history: [], problemText: '' };
  for (const m of session.history || []) {
    if (m.role === 'user' && isProblemTurn(probe, m.content)) {
      probe.problemText = (probe.problemText + ' ' + m.content.trim()).trim();
    }
    probe.history.push(m);
  }
  return normalizeSpeech(probe.problemText, lang, { keepCommas: true });
}

const PRAISE_SENTENCE = /(tepat sekali|benar sekali|hebat|luar biasa|selamat|berhasil menyelesaikan|kamu sudah berhasil|kerja bagus|excellent|great job|well done|that is right|that's right|congratulations|you did it)/i;

const NUMBER_WORDS_ID = { nol:0, satu:1, dua:2, tiga:3, empat:4, lima:5, enam:6,
  tujuh:7, delapan:8, sembilan:9, sepuluh:10, sebelas:11, 'dua belas':12,
  'tiga belas':13, 'empat belas':14, 'lima belas':15, 'enam belas':16,
  'tujuh belas':17, 'delapan belas':18, 'sembilan belas':19, 'dua puluh':20,
  'dua puluh empat':24, 'tiga puluh':30, 'empat puluh':40, 'lima puluh':50,
  seratus:100 };
const NUMBER_WORDS_EN = { zero:0, one:1, two:2, three:3, four:4, five:5, six:6,
  seven:7, eight:8, nine:9, ten:10, eleven:11, twelve:12, thirteen:13,
  fourteen:14, fifteen:15, sixteen:16, seventeen:17, eighteen:18, nineteen:19,
  twenty:20, 'twenty four':24, thirty:30, forty:40, fifty:50, hundred:100 };
// Tutor sering menulis angka sebagai kata ("sepuluh dibagi dua sama
// dengan lima") sehingga ekstraktor SMS yang mencari digit gagal dan
// SMS salah bilang belum selesai (uji CEO 14 Des 2026 malam).
function digitsFromWords(text, lang) {
  const map = lang === 'en' ? NUMBER_WORDS_EN : NUMBER_WORDS_ID;
  let out = String(text || '');
  for (const phrase of Object.keys(map).sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp('\\b' + phrase.replace(/ /g, '\\s+') + '\\b', 'gi'),
      String(map[phrase]));
  }
  return out;
}

function cleanAssistantSentences(session, lang) {
  const lines = (session.history || [])
    .slice(session.problemStartIndex || 0)
    .filter((m) => m.role === 'assistant')
    .map((m) => digitsFromWords(normalizeSpeech(m.content.replace('[[SELESAI]]', ''), lang), lang))
    .filter(Boolean);
  const sentences = [];
  for (const line of lines) {
    const cleaned = line
      .replace(/\s*Mau lanjut soal berikutnya,? atau cukup sampai di sini\?/i, '')
      .replace(/\s*Would you like another problem,? or shall we stop here\?/i, '')
      .replace(/\s*Ringkasannya sudah saya kirim lewat SMS\.?/i, '')
      .replace(/\s*I have sent the summary by SMS\.?/i, '');
    for (const part of cleaned.split(/(?<=[.!?])\s+/)) {
      const t = part.trim();
      if (t && !PRAISE_SENTENCE.test(t)) sentences.push(t);
    }
  }
  return sentences;
}

function extractStepsAnswer(session, lang) {
  // Hanya kalimat pernyataan tutor yang boleh jadi langkah/jawaban.
  // Kalimat pertanyaan TIDAK PERNAH jadi langkah atau jawaban (bug
  // SMS uji CEO 14 Des 2026: Langkah dan Jawaban sama-sama kalimat
  // pertanyaan "menurut adik cara membaginya bagaimana?").
  const sentences = cleanAssistantSentences(session, lang)
    .filter((t) => !/\?\s*$/.test(t));
  const joined = sentences.join(' ');
  const rawAssistant = (session.history || [])
    .slice(session.problemStartIndex || 0)
    .filter((m) => m.role === 'assistant').map((m) => m.content).join(' ');
  const solved = /lanjut soal berikutnya|another problem/i.test(rawAssistant);
  const opWords = lang === 'en'
    ? '(?:times|divided by|plus|minus)'
    : '(?:dikalikan|dibagi|ditambah|dikurangi)';
  const eqWord = lang === 'en' ? 'equals' : 'sama dengan';
  // Langkah = operasi yang benar-benar dilalui, urut, tanpa dobel.
  const eqRe = new RegExp('(\\d+(?:[.,]\\d+)?(?:\\s+\\S+)?\\s+' + opWords + '\\s+\\d+(?:[.,]\\d+)?\\s+' + eqWord + '\\s+\\d+(?:[.,]\\d+)?)', 'gi');
  const ops = [];
  let m;
  while ((m = eqRe.exec(joined)) !== null) {
    const lhs = m[1].split(eqWord)[0].trim().toLowerCase();
    const at = ops.findIndex((op) => op.split(eqWord)[0].trim().toLowerCase() === lhs);
    if (at >= 0) ops[at] = m[1];
    else if (!ops.includes(m[1])) ops.push(m[1]);
  }
  let steps = ops.join('; ');
  let answer = '';
  // Pola cerita tanpa persamaan eksplisit: "5 permen dibagi ke 5 anak
  // jadi tiap anak dapat 1 permen" -> langkah + jawaban.
  if (!steps) {
    const story = joined.match(/(\d+)\s+\S+\s+dibagi\s+(?:ke\s+|kepada\s+)?(\d+)\s+\S+\s+jadi\s+(.+?)(?:\.|$)/i) ||
      joined.match(/(\d+)\s+\S+\s+shared\s+(?:among|between)\s+(\d+)\s+\S+\s+so\s+(.+?)(?:\.|$)/i);
    if (story && /\d/.test(story[3])) {
      steps = lang === 'en'
        ? story[1] + ' divided by ' + story[2] + ' equals ' + ((story[3].match(/\d+/) || [''])[0])
        : story[1] + ' dibagi ' + story[2] + ' sama dengan ' + ((story[3].match(/\d+/) || [''])[0]);
      answer = story[3].trim();
    }
  }
  if (!answer) {
    // Jawaban hanya dari klausa "jadi/so ..." berangka pada kalimat
    // pernyataan, atau (bila soal terbukti selesai) kalimat pernyataan
    // berangka terakhir yang bukan langkahnya sendiri.
    const jadi = joined.match(/\bjadi\s+([^.!?]*\d[^.!?]*[.!?]?)\s*$/i) ||
      joined.match(/\bso\s+([^.!?]*\d[^.!?]*[.!?]?)\s*$/i);
    if (jadi) answer = jadi[1].trim();
  }
  if (!answer && solved) {
    const withDigit = sentences.filter((t) => /\d/.test(t) &&
      t.replace(/[.!?]+$/, '') !== steps);
    answer = (withDigit[withDigit.length - 1] || '').trim();
  }
  answer = answer.replace(/^(jadi|so)\s+/i, '').trim();
  if (answer) answer = answer.charAt(0).toLowerCase() + answer.slice(1);
  if (answer && !/[.!?]$/.test(answer)) answer += '.';
  return { steps, answer, solved: solved || Boolean(answer) };
}

function truncateAtWord(text, max) {
  const t = String(text || '').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, Math.max(0, max - 1));
  const at = cut.lastIndexOf(' ');
  return (at > 20 ? cut.slice(0, at) : cut).trimEnd() + '…';
}

// --- SMS ringkasan ------------------------------------------------------------
function summaryParts(session) {
  const lang = langOf(session);
  let soal = collectProblemText(session, lang);
  if (soal) soal = soal.charAt(0).toUpperCase() + soal.slice(1);
  if (soal && !/[.!?]$/.test(soal)) soal += '.';
  const { steps, answer } = extractStepsAnswer(session, lang);
  const stepsText = steps || (answer
    ? (lang === 'en' ? 'guided step by step to the final answer.'
      : 'dibimbing langkah demi langkah sampai jawaban akhir.')
    : (lang === 'en'
      ? 'only reached the first-step question, no step completed yet.'
      : 'baru sampai pertanyaan langkah pertama, belum ada langkah yang selesai.'));
  const answerText = answer || (lang === 'en'
    ? 'not finished yet, the session ended before the final answer was reached.'
    : 'belum selesai, sesi berakhir sebelum jawaban akhir tercapai.');
  return { soal, stepsText, answerText, lang };
}
function snapshotProblem(session) {
  if (!session.priorSummaries) session.priorSummaries = [];
  session.priorSummaries.push(summaryParts(session));
}
function buildSummary(session) {
  // Format rapi maks 320 karakter (2 segmen SMS), baris baru per bagian.
  // Soal boleh dipotong di batas kata dengan …; langkah+jawaban utuh.
  // Bila ada soal kedua, tiap soal diringkas sendiri-sendiri.
  const lang = langOf(session);
  const labels = lang === 'en'
    ? { problem: 'Problem', steps: 'Steps: ', answer: 'Answer: ' }
    : { problem: 'Soal', steps: 'Langkah: ', answer: 'Jawaban: ' };
  const parts = (session.priorSummaries || []).concat([summaryParts(session)]);
  const render = (list) => 'Homework Hotline\n' + list.map((part, i) => {
    const head = labels.problem + (list.length > 1 ? ' ' + (i + 1) : '') + ': ';
    return head + part.soal +
      '\n' + labels.steps + part.stepsText +
      '\n' + labels.answer + part.answerText;
  }).join('\n');
  let out = render(parts);
  if (out.length <= 320) return out;
  // Potong soal dulu, lalu langkah/jawaban, sampai muat 320.
  for (const cap of [80, 60, 45, 32, 22]) {
    const trimmed = parts.map((part) => Object.assign({}, part, {
      soal: truncateAtWord(part.soal, cap),
    }));
    out = render(trimmed);
    if (out.length <= 320) return out;
    if (cap === 22) {
      const hard = trimmed.map((part) => Object.assign({}, part, {
        stepsText: truncateAtWord(part.stepsText, 55),
        answerText: truncateAtWord(part.answerText, 55),
      }));
      out = render(hard);
      if (out.length > 320) out = truncateAtWord(out, 320);
      return out;
    }
  }
  return out;
}
async function sendSummarySms(session) {
  if (session.smsSent) return !!session.smsSentOk;
  session.smsSent = true;
  const to = session.smsTo || '';
  const body = buildSummary(session);
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_FROM_NUMBER || !to) {
    console.log('[sms] status=mode-kering tujuan=' + maskNumber(to) + ' (env Twilio kosong / tujuan tidak diketahui)');
    console.log('[mode kering] Isi SMS:\n' + body);
    return false;
  }
  const formParams = { To: to, From: TWILIO_FROM_NUMBER, Body: body };
  if (PUBLIC_BASE_URL) formParams.StatusCallback = PUBLIC_BASE_URL + '/sms-status';
  const form = new URLSearchParams(formParams).toString();
  const auth = Buffer.from(TWILIO_ACCOUNT_SID + ':' + TWILIO_AUTH_TOKEN).toString('base64');
  const res = await new Promise((resolve, reject) => {
    const req = https.request(
      {
        method: 'POST',
        hostname: 'api.twilio.com',
        path: '/2010-04-01/Accounts/' + encodeURIComponent(TWILIO_ACCOUNT_SID) + '/Messages.json',
        headers: {
          Authorization: 'Basic ' + auth,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(form),
        },
        timeout: 20000,
      },
      (r) => {
        let chunks = '';
        r.setEncoding('utf8');
        r.on('data', (c) => { chunks += c; });
        r.on('end', () => resolve({ status: r.statusCode, body: chunks }));
      }
    );
    req.on('timeout', () => req.destroy(new Error('Twilio SMS timeout')));
    req.on('error', reject);
    req.end(form);
  });
  if (res.status >= 200 && res.status < 300) {
    let sid = '';
    try { sid = JSON.parse(res.body).sid || ''; } catch (e) { /* abaikan */ }
    console.log('[sms] status=terkirim http=' + res.status + ' tujuan=' + maskNumber(to) + ' sid=' + shortSid(sid));
    session.smsSentOk = true;
    return true;
  }
  let code = '';
  try { code = JSON.parse(res.body).code || ''; } catch (e) { /* abaikan */ }
  console.error('[sms] status=gagal http=' + res.status + ' code=' + (code || '-') +
    ' tujuan=' + maskNumber(to) + ' body=' + res.body.slice(0, 200));
  return false;
}

// --- Tombol telepon web (WebRTC) ----------------------------------------------
// Access Token Twilio (JWT HS256) ditandatangani API Key Secret.
// Format grants mengikuti Voice JS SDK v1 (CDN resmi Twilio).
function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function makeAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  const header = { typ: 'JWT', alg: 'HS256', cty: 'twilio-fpa;v=1' };
  const payload = {
    jti: TWILIO_API_KEY_SID + '-' + now,
    iss: TWILIO_API_KEY_SID,
    sub: TWILIO_ACCOUNT_SID,
    iat: now,
    exp: now + 3600,
    grants: {
      identity: 'ceo-demo',
      voice: {
        incoming: { allow: true },
        outgoing: { application_sid: TWILIO_TWIML_APP_SID },
      },
    },
  };
  const unsigned = b64url(JSON.stringify(header)) + '.' + b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', TWILIO_API_KEY_SECRET).update(unsigned).digest();
  return unsigned + '.' + b64url(sig);
}

function demoKeyOk(url) {
  if (!WEB_DEMO_KEY) return false;
  const given = Buffer.from(url.searchParams.get('k') || '');
  const expected = Buffer.from(WEB_DEMO_KEY);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

const DEMO_HTML = `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Homework Hotline — Uji Telepon Web</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #fff7e6; color: #26221c; }
  main { max-width: 560px; margin: 0 auto; padding: 24px 18px 40px; }
  h1 { font-size: 1.6rem; line-height: 1.25; margin: 8px 0 10px; overflow-wrap: break-word; }
  p { line-height: 1.55; overflow-wrap: break-word; }
  button { display: block; width: 100%; padding: 18px 16px; margin: 14px 0; font-size: 1.15rem;
           font-weight: 700; border: 0; border-radius: 14px; cursor: pointer; white-space: normal; }
  label { display: block; margin: 16px 0 6px; font-weight: 700; overflow-wrap: break-word; }
  input[type="tel"] { display: block; width: 100%; padding: 14px 16px; font-size: 1.05rem;
                      border: 1px solid #cbbd97; border-radius: 12px; background: #fff; color: #26221c; }
  .langrow { display: flex; gap: 10px; margin: 6px 0 4px; }
  .langrow label { flex: 1 1 0; margin: 0; padding: 14px 10px; text-align: center; cursor: pointer;
                   background: #fff; border: 2px solid #cbbd97; border-radius: 12px; font-size: 1.05rem; }
  .langrow input { accent-color: #1c7c43; margin-right: 6px; }
  .langrow label:has(input:checked) { border-color: #1c7c43; background: #e7f4ec; }
  #callBtn { background: #1c7c43; color: #fff; }
  #callBtn:disabled { background: #9db8a7; }
  #hangBtn { background: #b3261e; color: #fff; }
  #hangBtn:disabled { background: #c9a9a7; }
  #status { background: #fff; border: 1px solid #e3d5b8; border-radius: 12px; padding: 14px 16px;
            min-height: 3.2em; overflow-wrap: break-word; }
  .hint { font-size: 0.95rem; color: #5c5546; }
</style>
</head>
<body>
<main>
  <h1>Homework Hotline</h1>
  <p id="intro"></p>
  <label id="langLabel" for="langId"></label>
  <div class="langrow" role="radiogroup" aria-label="Language">
    <label><input type="radio" name="lang" id="langId" value="id" checked>Indonesia</label>
    <label><input type="radio" name="lang" id="langEn" value="en">English</label>
  </div>
  <div id="status"></div>
  <label id="smsLabel" for="smsTo"></label>
  <input id="smsTo" type="tel" inputmode="tel" autocomplete="tel" placeholder="+62… / +1…">
  <button id="callBtn" disabled></button>
  <button id="hangBtn" disabled></button>
  <p class="hint" id="hint"></p>
</main>
<script src="/twilio-voice.min.js"></script>
<script>
(function () {
  var TEXT = {
    id: {
      title: 'Homework Hotline — Uji Telepon Web',
      intro: 'Uji telepon lewat browser, tanpa jaringan operator. Ketuk tombol hijau, izinkan mikrofon bila browser meminta, lalu bacakan soal cerita matematikanya dalam Bahasa Indonesia.',
      langLabel: 'Bahasa tutor',
      smsLabel: 'Nomor HP untuk SMS ringkasan, pakai kode negara (opsional)',
      call: 'Telepon Homework Hotline',
      hang: 'Putuskan',
      hint: 'Contoh soal: “Ibu punya 24 permen, dibagikan sama rata ke 4 anak. Berapa permen tiap anak?” Ikuti bimbingan tutornya langkah demi langkah.',
      preparing: 'Menyiapkan…',
      ready: 'Siap. Ketuk tombol hijau untuk menelepon.',
      connecting: 'Menghubungkan… izinkan mikrofon bila diminta browser.',
      connected: 'Tersambung! Dengarkan sapaannya, lalu bacakan soalnya.',
      ended: 'Panggilan selesai. Ketuk tombol hijau bila mau mencoba lagi.',
      cancelled: 'Panggilan dibatalkan. Ketuk tombol hijau bila mau mencoba lagi.',
      problem: 'Ada kendala: ',
      prepFail: 'Gagal menyiapkan telepon web: ',
      connectFail: 'Gagal menghubungkan: '
    },
    en: {
      title: 'Homework Hotline — Web Call Demo',
      intro: 'Try the call in your browser, no phone network needed. Tap the green button, allow the microphone if your browser asks, then read the maths word problem out loud in English.',
      langLabel: 'Tutor language',
      smsLabel: 'Mobile number for the SMS summary, with country code (optional)',
      call: 'Call Homework Hotline',
      hang: 'Hang up',
      hint: 'Example problem: “Mum has 24 sweets shared equally among 4 children. How many sweets does each child get?” Follow the tutor step by step.',
      preparing: 'Preparing…',
      ready: 'Ready. Tap the green button to call.',
      connecting: 'Connecting… allow the microphone if your browser asks.',
      connected: 'Connected! Listen to the greeting, then read your problem.',
      ended: 'Call ended. Tap the green button to try again.',
      cancelled: 'Call cancelled. Tap the green button to try again.',
      problem: 'Something went wrong: ',
      prepFail: 'Could not prepare the web call: ',
      connectFail: 'Could not connect: '
    }
  };
  var statusEl = document.getElementById('status');
  var callBtn = document.getElementById('callBtn');
  var hangBtn = document.getElementById('hangBtn');
  var smsToInput = document.getElementById('smsTo');
  var device = null;
  var call = null;
  var statusKey = 'preparing';
  var statusArg = '';
  function lang() {
    var checked = document.querySelector('input[name="lang"]:checked');
    return checked && checked.value === 'en' ? 'en' : 'id';
  }
  function renderStatus() { statusEl.textContent = TEXT[lang()][statusKey] + statusArg; }
  function setStatus(key, arg) { statusKey = key; statusArg = arg || ''; renderStatus(); }
  function applyLang() {
    var t = TEXT[lang()];
    document.documentElement.lang = lang();
    document.title = t.title;
    document.getElementById('intro').textContent = t.intro;
    document.getElementById('langLabel').textContent = t.langLabel;
    document.getElementById('smsLabel').textContent = t.smsLabel;
    callBtn.textContent = t.call;
    hangBtn.textContent = t.hang;
    document.getElementById('hint').textContent = t.hint;
    renderStatus();
  }
  function resetButtons() { callBtn.disabled = !device; hangBtn.disabled = true; }
  var key = new URLSearchParams(location.search).get('k') || '';
  document.querySelectorAll('input[name="lang"]').forEach(function (r) {
    r.addEventListener('change', applyLang);
  });
  applyLang();

  fetch('/token?k=' + encodeURIComponent(key))
    .then(function (r) { if (!r.ok) throw new Error('token HTTP ' + r.status); return r.json(); })
    .then(function (data) {
      device = new Twilio.Device(data.token, {
        codecPreferences: ['opus', 'pcmu'],
        logLevel: 'warn'
      });
      device.on('registered', function () {
        setStatus('ready');
        callBtn.disabled = false;
      });
      device.on('error', function (err) {
        setStatus('problem', err && err.message ? err.message : String(err));
        call = null; resetButtons();
      });
      return device.register();
    })
    .catch(function (e) { setStatus('prepFail', e.message); });

  callBtn.addEventListener('click', function () {
    if (!device) return;
    setStatus('connecting');
    callBtn.disabled = true;
    device.connect({ params: { smsTo: smsToInput.value.trim(), lang: lang() } }).then(function (c) {
      call = c;
      hangBtn.disabled = false;
      c.on('accept', function () { setStatus('connected'); });
      c.on('disconnect', function () {
        call = null;
        setStatus('ended');
        resetButtons();
      });
      c.on('cancel', function () {
        call = null;
        setStatus('cancelled');
        resetButtons();
      });
      c.on('error', function (err) {
        call = null;
        setStatus('problem', err && err.message ? err.message : String(err));
        resetButtons();
      });
    }).catch(function (e) {
      setStatus('connectFail', e.message);
      resetButtons();
    });
  });
  hangBtn.addEventListener('click', function () {
    if (call) call.disconnect();
  });
})();
</script>
</body>
</html>`;

function handleToken(req, res, url) {
  if (!demoKeyOk(url)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('forbidden');
    return;
  }
  if (!TWILIO_ACCOUNT_SID || !TWILIO_API_KEY_SID || !TWILIO_API_KEY_SECRET || !TWILIO_TWIML_APP_SID) {
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'web demo belum dikonfigurasi' }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ token: makeAccessToken(), identity: 'ceo-demo' }));
}

function handleDemo(req, res, url) {
  if (!demoKeyOk(url)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('forbidden');
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(DEMO_HTML);
}

// Bundle browser Twilio Voice SDK 2.x, dilayani lokal (library publik,
// tanpa kunci demo). File: public/twilio-voice.min.js di samping server.js.
const VOICE_SDK_PATH = path.join(__dirname, 'public', 'twilio-voice.min.js');
let voiceSdkCache = null;
function handleVoiceSdk(req, res) {
  try {
    if (!voiceSdkCache) voiceSdkCache = fs.readFileSync(VOICE_SDK_PATH);
  } catch (err) {
    console.error('[demo] bundle Voice SDK tidak terbaca:', err.message);
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('error');
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'application/javascript; charset=utf-8',
    'Content-Length': voiceSdkCache.length,
    'Cache-Control': 'public, max-age=86400',
  });
  res.end(voiceSdkCache);
}

// --- HTTP server ---------------------------------------------------------------
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      data += c;
      if (data.length > 1024 * 1024) req.destroy(new Error('body terlalu besar'));
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function sendXml(res, xml) {
  res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
  res.end(xml);
}

// Hanya ucapan penelepon yang boleh mengakhiri panggilan. Kata "selesai"
// dari tutor sendiri TIDAK memicu hangup (masukan CEO 12 Des 2026).
const DONE_WORDS = {
  id: /\b(selesai|cukup|terima kasih|makasih|dadah|sampai jumpa)\b|tidak mau lanjut|nggak mau lanjut|ga mau lanjut|tidak usah|nggak usah|tutup telepon|akhiri|^\s*(tidak|nggak|enggak|ga)[.! ]*$/i,
  en: /\b(done|enough|thank you|thanks|goodbye|bye|stop|hang up)\b|that'?s all|no more|no thanks|stop here|we can stop|^\s*no[.! ]*$/i,
};
// Ucapan penutup tidak boleh mengklaim SMS terkirim sebelum terbukti
// terkirim (mode kering/gagal SMS tetap bilang "sudah saya kirim").
function stripSmsClaims(text) {
  return String(text || '')
    .replace(/[^.!?]*\bSMS\b[^.!?]*[.!?]?/gi, '')
    .replace(/\s+/g, ' ').trim();
}

async function handleVoice(req, res, params) {
  const session = getSession(params.CallSid || 'tanpa-sid', params);
  session.history = [];
  session.problemText = '';
  session.priorSummaries = [];
  session.problemStartIndex = 0;
  session.awaitingNewProblem = false;
  session.smsSent = false;
  session.smsSentOk = false;
  session.turns = 0;
  session.emptyCount = 0;
  session.lang = params.lang === 'en' ? 'en' : 'id';
  session.smsTo = smsTarget(params);
  console.log('[voice] sid=' + shortSid(params.CallSid) + ' arah=' + (params.Direction || '-') +
    ' bahasa=' + session.lang +
    ' dari=' + maskNumber(params.From) + ' ke=' + maskNumber(params.To) +
    ' smsKe=' + maskNumber(session.smsTo));
  sendXml(res, sayGather(LANGS[session.lang].greeting, session.lang));
}

async function handleGather(req, res, params) {
  const session = getSession(params.CallSid || 'tanpa-sid', params);
  const lang = langOf(session);
  const L = LANGS[lang];
  const speech = (params.SpeechResult || '').trim();

  if (!speech) {
    // Diam/kosong tidak langsung menutup telepon (masukan CEO
    // 12 Des 2026: diam 2-3 detik langsung ditutup). Kosong ke-1 dan
    // ke-2: pengingat sopan + Gather sabar lagi. Kosong ke-3 berturut:
    // penutup sopan + hangup. Hitungan reset begitu ada ucapan.
    session.emptyCount = (session.emptyCount || 0) + 1;
    if (session.emptyCount >= 3) {
      logTurn(params.CallSid, '', params.Confidence,
        '(kosong ke-' + session.emptyCount + ', penutup sopan + hangup)');
      // Panggilan berakhir karena diam sesudah ada percakapan: ringkasan
      // tetap di-SMS (keluhan CEO 12 Des 2026 SMS tidak masuk).
      if (session.smsTo && session.history.length) {
        try { await sendSummarySms(session); }
        catch (err) { console.error('[sms] status=error tujuan=' + maskNumber(session.smsTo) + ' pesan=' + err.message); }
      }
      sessions.delete(params.CallSid || 'tanpa-sid');
      sendXml(res, sayHangup(L.noHearHangup, lang));
      return;
    }
    logTurn(params.CallSid, '', params.Confidence,
      '(kosong ke-' + session.emptyCount + ', pengingat masih di sini)');
    sendXml(res, sayGather(L.stillHere, lang));
    return;
  }
  session.emptyCount = 0;

  // Penelepon menyatakan selesai di tengah jalan (bukan giliran pertama,
  // karena soal bisa saja mengandung kata "selesai").
  const callerDone = session.turns > 0 && DONE_WORDS[lang].test(speech) && speech.length < 60;

  let reply;
  try {
    reply = callerDone
      ? L.callerDone + (session.smsTo ? L.callerDoneSms : '') + L.goodbye + ' [[SELESAI]]'
      : await askTutor(session, speech);
  } catch (err) {
    logTurn(params.CallSid, speech, params.Confidence, '(LLM gagal: ' + err.message + ')');
    console.error('[llm] gagal:', err.message);
    sendXml(res, sayGather(L.llmFail, lang));
    return;
  }

  logTurn(params.CallSid, speech, params.Confidence, reply);
  // [[SELESAI]] dari tutor hanya sah bila penelepon memang minta berhenti.
  // Bila tutor menutup sendiri sesudah soal selesai, tahan: tanya lanjut.
  const finished = callerDone || (reply.includes('[[SELESAI]]') && DONE_WORDS[lang].test(speech));
  let spoken = normalizeSpeech(reply.replace('[[SELESAI]]', ''), lang);
  if (!finished && reply.includes('[[SELESAI]]') &&
      !/lanjut soal berikutnya|another problem/i.test(spoken)) {
    spoken += ' ' + L.continueQ;
  }

  if (finished) {
    let smsOk = false;
    try {
      smsOk = await sendSummarySms(session);
    } catch (err) {
      console.error('[sms] status=error tujuan=' + maskNumber(session.smsTo) + ' pesan=' + err.message);
    }
    spoken = stripSmsClaims(spoken) || L.fallback;
    const smsNote = smsOk ? L.smsNote : '';
    sessions.delete(params.CallSid || 'tanpa-sid');
    sendXml(res, sayHangup(spoken + smsNote + L.thanks, lang));
    return;
  }

  sendXml(res, sayGather(spoken, lang));
}

// --- Conversation Relay (migrasi 14 Des 2026, CEO-approved) ------------------
// Jalur suara hackathon-eligible: <Connect><ConversationRelay> -> websocket
// /relay. Perilaku sama dengan jalur Gather lama (yang tetap dipertahankan
// sebagai cadangan): sapaan + "Silakan bacakan soalnya, saya dengarkan",
// bimbingan langkah demi langkah, SMS ringkasan, pengingat diam sopan.
// Bahasa Indonesia didukung resmi: id-ID (Deepgram nova-3 + ElevenLabs).
function relayTwiml(params) {
  const lang = params.lang === 'en' ? 'en' : 'id';
  const L = LANGS[lang];
  const wsBase = PUBLIC_BASE_URL.replace(/^http/, 'ws');
  const greeting = normalizeSpeech(L.greeting, lang);
  const smsTo = normalizePhoneNumber(params.smsTo);
  return twiml(
    '<Connect action="/relay-done" method="POST">' +
    '<ConversationRelay url="' + escapeXml(wsBase + '/relay') + '"' +
    ' welcomeGreeting="' + escapeXml(greeting) + '"' +
    ' welcomeGreetingInterruptible="none"' +
    ' language="' + L.code + '"' +
    ' transcriptionProvider="Deepgram" speechModel="nova-3-general"' +
    ' ttsProvider="' + L.relayTtsProvider + '"' +
    ' voice="' + L.relayVoice + '"' +
    ' interruptible="speech" speechTimeout="auto"' +
    ' hints="' + escapeXml(L.hints) + '">' +
    '<Parameter name="lang" value="' + lang + '"/>' +
    (smsTo ? '<Parameter name="smsTo" value="' + escapeXml(smsTo) + '"/>' : '') +
    '</ConversationRelay></Connect>'
  );
}

async function handleVoiceRelay(req, res, params) {
  const session = getSession(params.CallSid || 'tanpa-sid', params);
  session.history = []; session.problemText = ''; session.priorSummaries = []; session.problemStartIndex = 0; session.awaitingNewProblem = false; session.smsSent = false; session.smsSentOk = false;
  session.turns = 0; session.emptyCount = 0;
  session.lang = params.lang === 'en' ? 'en' : 'id';
  session.smsTo = smsTarget(params);
  console.log('[voice-relay] sid=' + shortSid(params.CallSid) +
    ' arah=' + (params.Direction || '-') + ' bahasa=' + session.lang +
    ' dari=' + maskNumber(params.From) + ' ke=' + maskNumber(params.To) +
    ' smsKe=' + maskNumber(session.smsTo));
  sendXml(res, relayTwiml(Object.assign({}, params, { smsTo: session.smsTo })));
}

// WebSocket server stdlib (RFC6455): frame teks, ping/pong, close, fragmentasi.
function wsAcceptKey(key) {
  return crypto.createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}
function wsEncode(text) {
  const payload = Buffer.from(text, 'utf8');
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x81, payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, payload]);
}
function wsEncodePong(payload) {
  return Buffer.concat([Buffer.from([0x8a, Math.min(payload.length, 125)]),
    payload.slice(0, 125)]);
}

function handleRelaySocket(socket, req) {
  let buffer = Buffer.alloc(0);
  let fragments = [];
  let callSid = '';
  let silenceTimer = null;
  let endTimer = null;
  let setupTimer = null;
  let closing = false;
  let lastActivityAt = Date.now();
  let closed = false;
  let ended = false;
  let sessionRef = null;
  // Giliran prompt WAJIB berurutan seperti HTTP Gather: tanpa antrean,
  // dua prompt relay bisa memproses LLM bersamaan dan mengacak history.
  let promptChain = Promise.resolve();
  // Interrupt membatalkan ucapan giliran berjalan: chunk sesudahnya
  // tidak boleh tetap dibacakan menimpa suara penelepon.
  let speechEpoch = 0;

  function send(obj) { if (!closed) socket.write(wsEncode(JSON.stringify(obj))); }
  function speak(text, lang) {
    send({ type: 'text', token: normalizeSpeech(text, lang), last: true,
      lang: LANGS[langOf(lang)].code, interruptible: true });
  }
  function speakChunk(text, lang, last, epoch) {
    if (epoch !== undefined && epoch !== speechEpoch) return false;
    send({ type: 'text', token: normalizeSpeech(text, lang) + (last ? '' : ' '),
      last: !!last, lang: LANGS[langOf(lang)].code, interruptible: true });
    return true;
  }
  function speechMs(text) {
    return Math.round(String(text || '').length * RELAY_SPEECH_MS_PER_CHAR) + 2000;
  }
  function endSession() {
    if (ended) return;
    ended = true;
    clearTimeout(silenceTimer);
    clearTimeout(setupTimer);
    if (callSid) sessions.delete(callSid);
    console.log('[relay-end] sid=' + shortSid(callSid) + ' end terkirim, websocket ditutup');
    send({ type: 'end', handoffData: JSON.stringify({ reason: 'selesai' }) });
    setTimeout(() => { try { socket.end(); } catch (e) { /* abaikan */ } }, 500);
    // socket.end bisa menggantung half-open; paksa tutup sesudahnya.
    setTimeout(() => { try { socket.destroy(); } catch (e) { /* abaikan */ } }, 2500);
  }
  function scheduleEnd(delayMs) {
    if (closing) return; // penutup pertama yang berlaku, tidak digeser
    closing = true;
    clearTimeout(silenceTimer);
    endTimer = setTimeout(endSession, delayMs);
    if (endTimer.unref) endTimer.unref();
  }
  // Socket tanpa setup (setup hilang/Twilio macet) tidak boleh
  // menggantung: tutup sendiri sesudah batas setup.
  setupTimer = setTimeout(() => {
    if (!callSid && !closed && !ended) {
      console.log('[relay-end] tanpa setup, websocket ditutup');
      endSession();
    }
  }, RELAY_SETUP_TIMEOUT_MS);
  if (setupTimer.unref) setupTimer.unref();
  async function expireSilence(session) {
    if (closed || ended || closing) return;
    const lang = langOf(session); const L = LANGS[lang];
    session.emptyCount = (session.emptyCount || 0) + 1;
    // Diam melewati batas keras = benar-benar tidak ada tanggapan:
    // langsung penutup sopan, jangan pengingat lagi.
    if (Date.now() - lastActivityAt >= RELAY_MAX_SILENCE_MS) session.emptyCount = Math.max(session.emptyCount, 4);
    if (session.emptyCount >= 4) {
      logTurn(callSid, '', '', '(relay kosong ke-4, penutup sopan)');
      if (session.smsTo && session.history.length) {
        try { await sendSummarySms(session); }
        catch (err) { console.error('[sms] status=error pesan=' + err.message); }
      }
      if (closed || ended) return;
      const hangupText = session.history.length ? L.hangupThanks : L.noHearHangup;
      speak(hangupText, lang);
      scheduleEnd(speechMs(hangupText) + RELAY_END_GRACE_MS);
      return;
    }
    logTurn(callSid, '', '', '(relay kosong ke-' + session.emptyCount + ', pengingat)');
    const reminder = session.emptyCount >= 3
      ? (session.awaitingNewProblem ? L.stillHereDone : L.stillHere) + ' ' + (lang === 'en'
        ? 'Take your time. If you are done, just say done.'
        : 'Tidak usah buru-buru. Kalau sudah selesai, bilang saja selesai.')
      : session.awaitingNewProblem
        ? L.stillHereDone
        : L.stillHere + ' ' + L.speakNow;
    speak(reminder, lang);
    armSilence(session, speechMs(reminder));
  }
  // Kesabaran menunggu anak TIDAK dipangkas (CEO 14 Des 2026): timer
  // diam baru mulai sesudah tutor selesai bicara, lalu 30 detik
  // berpikir per pengingat, penutup sopan sesudah ~2 menit diam total.
  // (Gather lama: 12 detik x 3 — relay sengaja lebih sabar atas
  // penegasan CEO, bukan perbedaan tak sengaja.)
  function armSilence(session, afterMs) {
    if (closing) return; // sudah menutup: partial/error tidak menghidupkan lagi
    clearTimeout(silenceTimer);
    // Timer tidak boleh digeser melewati batas keras diam total,
    // seberapa sering pun prompt parsial/error masuk.
    const capMs = Math.max(0, lastActivityAt + RELAY_MAX_SILENCE_MS - Date.now());
    const delayMs = Math.min((afterMs || 0) + RELAY_SILENCE_MS, capMs);
    silenceTimer = setTimeout(() => {
      expireSilence(session).catch((err) =>
        console.error('[relay] diam error:', err.message));
    }, delayMs);
    if (silenceTimer.unref) silenceTimer.unref();
  }
  function cleanupAbrupt() {
    clearTimeout(silenceTimer);
    clearTimeout(endTimer);
    clearTimeout(setupTimer);
    if (ended) return;
    ended = true;
    const session = sessionRef;
    if (callSid) sessions.delete(callSid);
    // Penelepon menutup di tengah jalan: sama seperti /call-status di
    // jalur Gather, ringkasan tetap di-SMS sekali (smsSent mencegah
    // dobel bila /call-status atau /relay-done menyusul).
    if (session && session.smsTo && session.history.length && !session.smsSent) {
      sendSummarySms(session).catch((err) =>
        console.error('[sms] status=error pesan=' + err.message));
    }
  }

  async function onMessage(msg) {
    if (msg.type === 'setup') {
      clearTimeout(setupTimer);
      lastActivityAt = Date.now();
      callSid = msg.callSid || 'tanpa-sid';
      const cp = msg.customParameters || {};
      const session = getSession(callSid, {
        From: msg.from || '', To: msg.to || '',
        Direction: msg.direction || '', lang: cp.lang, smsTo: cp.smsTo,
      });
      sessionRef = session;
      if (!session.history.length && !session.turns) {
        session.lang = cp.lang === 'en' ? 'en' : 'id';
        session.smsTo = smsTarget({ From: msg.from, To: msg.to,
          Direction: msg.direction, smsTo: cp.smsTo });
      }
      console.log('[relay-setup] sid=' + shortSid(callSid) +
        ' bahasa=' + session.lang + ' dari=' + maskNumber(msg.from) +
        ' smsKe=' + maskNumber(session.smsTo));
      armSilence(session, speechMs(LANGS[session.lang].greeting));
      return;
    }
    if (msg.type === 'interrupt') {
      lastActivityAt = Date.now();
      speechEpoch += 1;
      console.log('[relay-interrupt] sid=' + shortSid(callSid) +
        ' sampai=' + JSON.stringify(String(msg.utteranceUntilInterrupt || '').slice(0, 120)));
      // Menyela ucapan penutup membatalkan penutupan: penelepon masih
      // mau bicara, sesi lanjut dan SMS akhir boleh dikirim lagi.
      if (endTimer) {
        clearTimeout(endTimer); endTimer = null; closing = false;
        if (sessionRef) { sessionRef.smsSent = false; sessionRef.smsSentOk = false; }
      }
      if (sessionRef) armSilence(sessionRef, 0);
      return;
    }
    if (msg.type === 'error') {
      console.error('[relay-error] sid=' + shortSid(callSid) +
        ' ' + JSON.stringify(msg).slice(0, 300));
      if (sessionRef && !ended) armSilence(sessionRef, 0);
      return;
    }
    if (msg.type !== 'prompt') return;
    if (msg.last === false) {
      // Penelepon sedang bicara: timer diam tidak boleh menembak
      // pengingat menimpa ucapannya (Gather: speechTimeout auto).
      if (sessionRef && !ended) armSilence(sessionRef, 0);
      return;
    }
    const speech = String(msg.voicePrompt || '').trim();
    const session = getSession(callSid, {});
    sessionRef = session;
    const lang = langOf(session); const L = LANGS[lang];
    if (!speech) {
      // Prompt final kosong = hasil kosong Gather: ikut hitungan
      // kosong yang sama, bukan sekadar mengatur ulang timer.
      clearTimeout(silenceTimer);
      await expireSilence(session);
      return;
    }
    session.emptyCount = 0;
    lastActivityAt = Date.now();
    clearTimeout(silenceTimer);
    // Ucapan final sesudah penutup dijadwalkan = penelepon masih mau
    // bicara: batalkan penutupan seperti interrupt, jangan tutup di
    // tengah balasan tutor berikutnya.
    if (endTimer) {
      clearTimeout(endTimer); endTimer = null; closing = false;
      session.smsSent = false; session.smsSentOk = false;
    }
    const epoch = speechEpoch;

    const callerDone = session.turns > 0 && DONE_WORDS[lang].test(speech) && speech.length < 60;
    let reply;
    let fillerSpoken = false;
    let tutorChars = 0;
    let firstChunkAt = 0;
    const t0 = Date.now();
    let fillerTimer = null;
    if (!callerDone) {
      fillerTimer = setTimeout(() => {
        if (closed || tutorChars || epoch !== speechEpoch) return;
        const acks = lang === 'en' ? ['Okay.', 'Alright.'] : ['Baik.', 'Oke.', 'Siap.'];
        const ack = acks[(session.turns || 0) % acks.length];
        fillerSpoken = true;
        speakChunk(ack, lang, false, epoch);
        console.log('[relay-latency] sid=' + shortSid(callSid) + ' pengisi=' + ack);
      }, 600);
      if (fillerTimer.unref) fillerTimer.unref();
    }
    try {
      reply = callerDone
        ? L.callerDone + (session.smsTo ? L.callerDoneSms : '') + L.goodbye + ' [[SELESAI]]'
        : await askTutor(session, speech, (sentence) => {
            const clean = sentence.replace('[[SELESAI]]', '').trim();
            if (!clean || epoch !== speechEpoch) return;
            if (!tutorChars) {
              firstChunkAt = Date.now();
              console.log('[relay-latency] sid=' + shortSid(callSid) +
                ' kalimatPertama=' + (Date.now() - t0) + 'ms');
            }
            tutorChars += clean.length;
            speakChunk(clean, lang, false, epoch);
          });
    } catch (err) {
      if (fillerTimer) clearTimeout(fillerTimer);
      logTurn(callSid, speech, '', '(relay LLM gagal: ' + err.message + ')');
      if (epoch !== speechEpoch) return;
      if (fillerSpoken || tutorChars) speakChunk('', lang, true, epoch);
      speak(L.llmFail, lang);
      armSilence(session, speechMs(L.llmFail));
      return;
    }
    if (fillerTimer) clearTimeout(fillerTimer);
    console.log('[relay-latency] sid=' + shortSid(callSid) +
      ' llmTotal=' + (Date.now() - t0) + 'ms tutorChars=' + tutorChars);
    logTurn(callSid, speech, '', reply);
    // Disela di tengah giliran: jangan menutup sesi / jangan bicara
    // lagi; prompt penelepon berikutnya sudah antre sesudah giliran ini.
    if (epoch !== speechEpoch) return;
    const finished = callerDone ||
      (reply.includes('[[SELESAI]]') && DONE_WORDS[lang].test(speech));
    let spoken = normalizeSpeech(reply.replace('[[SELESAI]]', ''), lang);
    if (!finished && reply.includes('[[SELESAI]]') &&
        !/lanjut soal berikutnya|another problem/i.test(spoken)) {
      spoken += ' ' + L.continueQ;
    }
    if (finished) {
      let smsOk = false;
      try { smsOk = await sendSummarySms(session); }
      catch (err) { console.error('[sms] status=error pesan=' + err.message); }
      if (epoch !== speechEpoch) {
        session.smsSent = false; session.smsSentOk = false;
        return;
      }
      const tail = tutorChars
        ? ((smsOk ? L.smsNote : '') + L.thanks).trim()
        : (stripSmsClaims(spoken) || L.fallback) +
          (smsOk ? L.smsNote : '') + L.thanks;
      speakChunk(tail, lang, true, epoch);
      // Delay tutup = sisa audio yang belum terdengar + tail, SEKALI
      // hitung. Bug 14 Des 2026 21:48: speechMs(spoken)+speechMs(tail)
      // menghitung perpisahan dua kali (tail sudah memuat spoken bila
      // tutorChars=0) sehingga panggilan menggantung ~30 detik
      // sesudah ucapan selesai dan CEO melihat "Tersambung!" terus.
      // Batas keras 20 detik agar panggilan pasti ditutup server.
      const spokenRemainingMs = tutorChars && firstChunkAt
        ? Math.max(0, speechMs(spoken) - (Date.now() - firstChunkAt))
        : 0;
      const endDelayMs = Math.min(20000,
        spokenRemainingMs + speechMs(tail) + RELAY_END_GRACE_MS);
      console.log('[relay-end] sid=' + shortSid(callSid) +
        ' tutupDalam=' + endDelayMs + 'ms tailChars=' + tail.length);
      scheduleEnd(endDelayMs);
      return;
    }
    if (tutorChars) {
      const needContinue = reply.includes('[[SELESAI]]') &&
        !/lanjut soal berikutnya|another problem/i.test(spoken);
      speakChunk(needContinue ? L.continueQ : '', lang, true, epoch);
      armSilence(session, speechMs(spoken) + (needContinue ? speechMs(L.continueQ) : 0));
    } else {
      // Semua kalimat tutor tersaring anti-mengulang (atau hanya
      // pengisi yang terdengar): balasan utuh tetap harus dibacakan,
      // sama seperti jalur Gather membacakan spoken.
      speak(spoken, lang);
      armSilence(session, speechMs(spoken));
    }
  }

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const fin = (buffer[0] & 0x80) !== 0;
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let len = buffer[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buffer.length < offset + 2) return;
        len = buffer.readUInt16BE(offset); offset += 2;
      } else if (len === 127) {
        if (buffer.length < offset + 8) return;
        len = Number(buffer.readBigUInt64BE(offset)); offset += 8;
      }
      let maskKey = null;
      if (masked) {
        if (buffer.length < offset + 4) return;
        maskKey = buffer.slice(offset, offset + 4); offset += 4;
      }
      if (buffer.length < offset + len) return;
      let payload = buffer.slice(offset, offset + len);
      buffer = buffer.slice(offset + len);
      if (masked) {
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
      }
      if (opcode === 0x9) { socket.write(wsEncodePong(payload)); continue; }
      if (opcode === 0x8) { closed = true; cleanupAbrupt(); socket.end(); return; }
      if (opcode === 0x1 || opcode === 0x0) {
        fragments.push(payload);
        if (!fin) continue;
        const text = Buffer.concat(fragments).toString('utf8');
        fragments = [];
        let msg;
        try { msg = JSON.parse(text); } catch (e) { continue; }
        if (msg.type === 'prompt' && msg.last !== false) {
          promptChain = promptChain
            .then(() => onMessage(msg))
            .catch((err) => console.error('[relay] error:', err.message));
        } else {
          onMessage(msg).catch((err) =>
            console.error('[relay] error:', err.message));
        }
      }
    }
  });
  socket.on('close', () => { closed = true; cleanupAbrupt(); });
  socket.on('error', () => { closed = true; cleanupAbrupt(); });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('ok');
      return;
    }
    if (req.method === 'GET' && url.pathname === '/token') { handleToken(req, res, url); return; }
    if (req.method === 'GET' && url.pathname === '/demo') { handleDemo(req, res, url); return; }
    if (req.method === 'GET' && url.pathname === '/twilio-voice.min.js') { handleVoiceSdk(req, res); return; }
    if (req.method === 'POST' && (url.pathname === '/voice' || url.pathname === '/voice-relay' || url.pathname === '/relay-done' || url.pathname === '/gather' || url.pathname === '/sms' || url.pathname === '/sms-status' || url.pathname === '/call-status')) {
      const raw = await readBody(req);
      const params = Object.fromEntries(new URLSearchParams(raw));
      if (!validSignature(req, params)) {
        console.warn('[auth] tanda tangan Twilio tidak valid untuk', url.pathname);
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('forbidden');
        return;
      }
      if (url.pathname === '/call-status') {
        // Panggilan berakhir bagaimanapun (termasuk ditutup manual di
        // tengah): bila sesi masih ada dan ringkasan belum di-SMS,
        // kirim sekarang. Penanda smsSent mencegah dobel.
        const sid = params.CallSid || '';
        const sess = sessions.get(sid);
        console.log('[call-status] sid=' + shortSid(sid) + ' status=' + (params.CallStatus || '-') +
          ' sesi=' + (sess ? 'ada' : 'tidak') + ' smsTerkirim=' + (sess && sess.smsSent ? 'ya' : 'belum'));
        if ((params.CallStatus === 'completed' || params.CallStatus === 'canceled') &&
            sess && sess.smsTo && sess.history.length && !sess.smsSent) {
          try { await sendSummarySms(sess); }
          catch (err) { console.error('[sms] status=error tujuan=' + maskNumber(sess.smsTo) + ' pesan=' + err.message); }
          sessions.delete(sid);
        }
        res.writeHead(204); res.end();
        return;
      }
      if (url.pathname === '/sms-status') {
        console.log('[sms-status] sid=' + shortSid(params.MessageSid) +
          ' status=' + (params.MessageStatus || '-') +
          ' error=' + (params.ErrorCode || '-') +
          ' ke=' + maskNumber(params.To));
        res.writeHead(204); res.end();
        return;
      }
      if (url.pathname === '/sms') {
        console.log('[sms-masuk] dari=' + maskNumber(params.From) + ' panjangIsi=' + (params.Body || '').length);
        sendXml(res, '<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
        return;
      }
      if (url.pathname === '/relay-done') {
        // Sesi Conversation Relay berakhir: tutup panggilan dengan sopan.
        // Bila berakhir mendadak dan ringkasan belum di-SMS, kirim
        // sekarang (sama seperti /call-status jalur Gather), lalu
        // bersihkan sesi agar tidak bocor sampai TTL.
        console.log('[relay-done] sid=' + shortSid(params.CallSid) +
          ' status=' + (params.CallStatus || '-'));
        const sess = sessions.get(params.CallSid || '');
        if (sess && sess.smsTo && sess.history.length && !sess.smsSent) {
          try { await sendSummarySms(sess); }
          catch (err) { console.error('[sms] status=error pesan=' + err.message); }
        }
        if (params.CallSid) sessions.delete(params.CallSid);
        sendXml(res, twiml('<Hangup/>'));
        return;
      }
      if (url.pathname === '/voice') await handleVoice(req, res, params);
      else if (url.pathname === '/voice-relay') await handleVoiceRelay(req, res, params);
      else await handleGather(req, res, params);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  } catch (err) {
    console.error('[server] error:', err);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('error');
  }
});

// Upgrade websocket Conversation Relay di /relay. Tanda tangan Twilio
// divalidasi atas URL wss publik (tanpa parameter) bila token tersedia.
server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/relay') { socket.destroy(); return; }
  if (!SKIP_SIGNATURE && TWILIO_AUTH_TOKEN && PUBLIC_BASE_URL) {
    const signature = req.headers['x-twilio-signature'] || '';
    const wsUrl = PUBLIC_BASE_URL.replace(/^http/, 'ws') + req.url;
    const expected = crypto.createHmac('sha1', TWILIO_AUTH_TOKEN)
      .update(Buffer.from(wsUrl, 'utf-8')).digest('base64');
    const a = Buffer.from(signature); const b = Buffer.from(expected);
    if (!(a.length === b.length && crypto.timingSafeEqual(a, b))) {
      console.warn('[relay-auth] tanda tangan websocket tidak valid');
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
  }
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + wsAcceptKey(key) + '\r\n\r\n');
  handleRelaySocket(socket, req);
});

if (require.main === module) {
  server.listen(PORT, process.env.HOST || '127.0.0.1', () => {
    console.log('Homework Hotline dengar di port', PORT,
      '| LLM', LLM_MOCK ? 'MOCK' : LLM_MODEL + ' @ ' + LLM_BASE_URL,
      '| SMS', (TWILIO_ACCOUNT_SID && TWILIO_FROM_NUMBER) ? 'aktif' : 'mode kering',
      '| tanda tangan', (TWILIO_AUTH_TOKEN && !SKIP_SIGNATURE) ? 'diverifikasi' : 'dilewati');
  });
}

module.exports = { normalizeSpeech, normalizePhoneNumber, buildSummary, summaryParts, extractStepsAnswer, askTutor, DONE_WORDS, LANGS };
