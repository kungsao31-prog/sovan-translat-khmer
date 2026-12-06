const express = require('express');
const cors = require('cors');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const util = require('util');

const execFileAsync = util.promisify(execFile);
const app = express();
const PORT = process.env.PORT || 10000;

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

const publicDir = path.join(__dirname, 'public');
const workRoot = path.join(__dirname, 'tmp_work');
if (!fs.existsSync(publicDir)) fs.mkdirSync(publicDir, { recursive: true });
if (!fs.existsSync(workRoot)) fs.mkdirSync(workRoot, { recursive: true });

app.use(express.static(publicDir));
app.use('/downloads', express.static(workRoot));

const upload = multer({
  dest: workRoot,
  limits: { fileSize: 500 * 1024 * 1024 }
});

const jobs = {};
const VALID_MODELS = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-2.5-flash'];

const EDGE_VOICES = {
  km: { male: 'km-KH-PisethNeural', female: 'km-KH-SreymomNeural' },
  zh: { male: 'zh-CN-YunxiNeural', female: 'zh-CN-XiaoxiaoNeural' },
  en: { male: 'en-US-GuyNeural', female: 'en-US-JennyNeural' },
  th: { male: 'th-TH-NiwatNeural', female: 'th-TH-PremwadeeNeural' },
  vi: { male: 'vi-VN-NamMinhNeural', female: 'vi-VN-HoaiMyNeural' },
  ko: { male: 'ko-KR-InJoonNeural', female: 'ko-KR-SunHiNeural' },
  ja: { male: 'ja-JP-KeitaNeural', female: 'ja-JP-NanamiNeural' },
  fr: { male: 'fr-FR-HenriNeural', female: 'fr-FR-DeniseNeural' },
  id: { male: 'id-ID-ArdiNeural', female: 'id-ID-GadisNeural' },
  ms: { male: 'ms-MY-OsmanNeural', female: 'ms-MY-YasminNeural' }
};

app.get('/api/health', (req, res) => res.json({ ok: true }));

async function callGemini(parts, apiKeys = []) {
  const keys = (Array.isArray(apiKeys) ? apiKeys : [apiKeys])
    .flatMap(k => String(k || '').split(','))
    .map(k => k.trim())
    .filter(Boolean);
  if (keys.length === 0 && process.env.GEMINI_API_KEY) keys.push(process.env.GEMINI_API_KEY.trim());
  if (keys.length === 0) throw new Error('សូមបញ្ចូល Gemini API Key ជាមុនសិន!');

  let lastErr = 'មិនអាចភ្ជាប់ Gemini API បានទេ';
  for (const key of keys) {
    for (const model of VALID_MODELS) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts }],
            generationConfig: { temperature: 0.1 }
          })
        });
        const data = await res.json();
        if (!res.ok) {
          lastErr = data?.error?.message || `HTTP ${res.status}`;
          if (res.status === 429 || res.status === 403 || res.status === 400) break;
          continue;
        }
        const txt = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        if (txt.trim()) return txt.trim();
      } catch (e) {
        lastErr = e.message;
      }
    }
  }
  throw new Error(lastErr);
}

async function synthesizeMultiLangTTS(text, langCode, voiceType, outPath) {
  const clean = String(text || '').replace(/["'*#\[\]]/g, '').trim();
  if (!clean) return false;

  const code = String(langCode || 'km').toLowerCase().slice(0, 2);
  const voicePair = EDGE_VOICES[code] || EDGE_VOICES.en;
  const voice = voiceType === 'male' ? voicePair.male : voicePair.female;

  try {
    await execFileAsync('edge-tts', ['--voice', voice, '--text', clean, '--write-media', outPath], { timeout: 20000 });
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 200) return true;
  } catch (e) {}

  try {
    await execFileAsync('python3', ['-m', 'edge_tts', '--voice', voice, '--text', clean, '--write-media', outPath], { timeout: 20000 });
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 200) return true;
  } catch (e) {}

  try {
    const tl = code === 'zh' ? 'zh-CN' : code;
    const url = `https://translate.googleapis.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(clean.slice(0, 180))}&tl=${tl}&client=gtx`;
    const resp = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (resp.ok) {
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length > 200) {
        fs.writeFileSync(outPath, buf);
        return true;
      }
    }
  } catch (e) {}

  return false;
}

// បកប្រែឆ្លងឆ្លើយ ២ ផ្លូវអូតូ ១០០% (បរទេស -> ខ្មែរ | ខ្មែរ -> ភាសាបរទេសដែលគូសន្ទនានិយាយ)
app.post('/api/live-interpret', upload.single('audio'), async (req, res) => {
  const audioPath = req.file?.path;
  const outMp3 = audioPath ? audioPath + '_reply.mp3' : null;

  try {
    if (!audioPath) return res.json({ success: false, error: 'មិនមានសំឡេងទេ' });
    let apiKeys = [];
    try { apiKeys = JSON.parse(req.body.apiKeys || '[]'); } catch (e) {}

    const voiceType = req.body.voiceType || 'female';
    const partnerLangCode = (req.body.partnerLangCode || 'zh').trim();
    const partnerLangName = (req.body.partnerLangName || 'ភាសាចិន (Chinese)').trim();

    const audioBase64 = fs.readFileSync(audioPath).toString('base64');
    const mimeType = req.file.mimetype || 'audio/webm';

    const prompt = `អ្នកគឺជាអ្នកបកប្រែផ្ទាល់ ២ ផ្លូវដ៏ឆ្លាតវៃរវាង «ភាសាខ្មែរ (km)» និង «${partnerLangName} (${partnerLangCode})»។
សូមស្តាប់សំឡេងក្នុង Audio នេះយ៉ាងយកចិត្តទុកដាក់៖
1. បើមិនមានសំឡេងមនុស្សនិយាយច្បាស់ ឬមានតែសំឡេងរំខាន សូមឆ្លើយតែ JSON: {"empty": true}
2. បើអ្នកនិយាយជា **ភាសាខ្មែរ (km)**៖ សូមបកប្រែអត្ថន័យនោះទៅជា **${partnerLangName}** (targetLangCode: "${partnerLangCode}") ឱ្យបានធម្មជាតិបំផុត។
3. បើអ្នកនិយាយជា **ភាសាបរទេសណាមួយ** (ឧទាហរណ៍៖ ចិន zh, អង់គ្លេស en, ថៃ th, វៀតណាម vi, កូរ៉េ ko, ជប៉ុន ja...) ដែលមិនមែនជាភាសាខ្មែរ៖ សូមចាប់យកកូដភាសាពិតប្រាកដរបស់គេ (detectedCode) ហើយបកប្រែអត្ថន័យនោះទៅជា **ភាសាខ្មែរ (km)** (targetLangCode: "km") ឱ្យបានធម្មជាតិបំផុត។

ឆ្លើយតបតែ JSON សុទ្ធតាមទម្រង់នេះប៉ុណ្ណោះ៖
{
  "empty": false,
  "detectedCode": "km ឬ zh ឬ en ឬ th...",
  "detectedLang": "ឈ្មោះភាសាដែលស្តាប់ឮ",
  "targetLangCode": "km ឬ ${partnerLangCode}",
  "sourceText": "អត្ថបទដើមដែលស្តាប់ឮ",
  "translatedText": "អត្ថបទដែលបានបកប្រែរួច"
}`;

    const raw = await callGemini([{ text: prompt }, { inlineData: { mimeType, data: audioBase64 } }], apiKeys);
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) return res.json({ success: true, empty: true });

    const parsed = JSON.parse(match[0]);
    if (parsed.empty || !parsed.translatedText) return res.json({ success: true, empty: true });

    const detCode = String(parsed.detectedCode || '').toLowerCase().slice(0, 2);
    const isKhmerInput = detCode === 'km';
    const targetCode = isKhmerInput ? partnerLangCode : 'km';

    let audioBase64Reply = '';
    const ttsOk = await synthesizeMultiLangTTS(parsed.translatedText, targetCode, voiceType, outMp3);
    if (ttsOk && fs.existsSync(outMp3)) {
      audioBase64Reply = fs.readFileSync(outMp3).toString('base64');
    }

    res.json({
      success: true,
      empty: false,
      detectedCode: detCode,
      detectedLang: parsed.detectedLang,
      targetLangCode: targetCode,
      sourceText: parsed.sourceText,
      translatedText: parsed.translatedText,
      audioBase64: audioBase64Reply
    });
  } catch (err) {
    res.json({ success: false, error: err.message });
  } finally {
    if (audioPath && fs.existsSync(audioPath)) fs.unlinkSync(audioPath);
    if (outMp3 && fs.existsSync(outMp3)) fs.unlinkSync(outMp3);
  }
});

// បកប្រែវីដេអូអូតូ
app.post('/api/auto-dub', upload.single('video'), async (req, res) => {
  try {
    if (!req.file) return res.json({ success: false, error: 'សូមជ្រើសរើសវីដេអូជាមុនសិន!' });
    const jobId = 'vid_' + Date.now();
    let apiKeys = [];
    try { apiKeys = JSON.parse(req.body.apiKeys || '[]'); } catch (e) {}
    jobs[jobId] = { status: 'processing', progress: 10, step: 'កំពុងទាញយកសំឡេងពីវីដេអូ...' };
    res.json({ success: true, jobId });

    (async () => {
      const wDir = path.join(workRoot, jobId);
      fs.mkdirSync(wDir, { recursive: true });
      try {
        const srcMp3 = path.join(wDir, 'src.mp3');
        await execFileAsync('ffmpeg', ['-y', '-threads', '1', '-i', req.file.path, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', srcMp3]);
        jobs[jobId].progress = 40;
        jobs[jobId].step = 'AI កំពុងបកប្រែសំឡេងជាភាសាខ្មែរ...';
        const b64 = fs.readFileSync(srcMp3).toString('base64');
        const prompt = `បកប្រែសំឡេងក្នុងវីដេអូនេះទៅជាភាសាខ្មែរជាឃ្លាៗ JSON: [{"start":0.0,"end":2.5,"khmer":"អត្ថបទខ្មែរ"}]`;
        const raw = await callGemini([{ text: prompt }, { inlineData: { mimeType: 'audio/mp3', data: b64 } }], apiKeys);
        const m = raw.match(/\[[\s\S]*\]/);
        const cues = m ? JSON.parse(m[0]) : [];
        if (!cues.length) throw new Error('រកមិនឃើញសំឡេងនិយាយក្នុងវីដេអូទេ');

        jobs[jobId].progress = 70;
        jobs[jobId].step = 'កំពុងបញ្ចូលសំឡេងខ្មែរ...';
        const fullKhmer = cues.map(c => c.khmer).join('។ ');
        const dubMp3 = path.join(wDir, 'dub.mp3');
        await synthesizeMultiLangTTS(fullKhmer, 'km', 'female', dubMp3);

        const outName = `khmer_${Date.now()}.mp4`;
        const outPath = path.join(workRoot, outName);
        await execFileAsync('ffmpeg', ['-y', '-threads', '1', '-i', req.file.path, '-i', dubMp3, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-shortest', outPath]);

        jobs[jobId] = { status: 'done', progress: 100, step: 'បកប្រែវីដេអូរួចរាល់ 100%!', downloadUrl: `/downloads/${outName}` };
      } catch (e) {
        jobs[jobId] = { status: 'error', error: e.message };
      } finally {
        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        if (fs.existsSync(wDir)) fs.rmSync(wDir, { recursive: true, force: true });
      }
    })();
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

app.get('/api/status/:id', (req, res) => {
  res.json(jobs[req.params.id] || { status: 'error', error: 'រកមិនឃើញកិច្ចការទេ' });
});

app.get('*', (req, res) => res.sendFile(path.join(publicDir, 'index.html')));
app.listen(PORT, '0.0.0.0', () => console.log(`sovan translat Khmer running on ${PORT}`));
        
