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
const workRoot = path.join(__dirname, 'work_files');
if (!fs.existsSync(publicDir)) fs.mkdirSync(publicDir, { recursive: true });
if (!fs.existsSync(workRoot)) fs.mkdirSync(workRoot, { recursive: true });

app.use(express.static(publicDir));

const upload = multer({
  dest: workRoot,
  limits: { fileSize: 2048 * 1024 * 1024 }
});

const jobs = {};
const FAST_MODELS = ['gemini-3.1-flash-lite', 'gemini-2.5-flash', 'gemini-3.8-flash', 'gemini-3.5-flash'];
const VIDEO_MODELS = ['gemini-2.5-flash', 'gemini-3.8-flash', 'gemini-3.1-flash-lite', 'gemini-3.5-flash'];

const TTS_VOICE_MAP = {
  km: { male: 'km-KH-PisethNeural', female: 'km-KH-SreymomNeural' },
  zh: { male: 'zh-CN-YunxiNeural', female: 'zh-CN-XiaoxiaoNeural' },
  en: { male: 'en-US-GuyNeural', female: 'en-US-JennyNeural' },
  th: { male: 'th-TH-NiwatNeural', female: 'th-TH-PremwadeeNeural' },
  vi: { male: 'vi-VN-NamMinhNeural', female: 'vi-VN-HoaiMyNeural' },
  ko: { male: 'ko-KR-InJoonNeural', female: 'ko-KR-SunHiNeural' },
  ja: { male: 'ja-JP-KeitaNeural', female: 'ja-JP-NanamiNeural' },
  fr: { male: 'fr-FR-HenriNeural', female: 'fr-FR-DeniseNeural' },
  id: { male: 'id-ID-ArdiNeural', female: 'id-ID-GadisNeural' },
  ms: { male: 'ms-MY-OsmanNeural', female: 'ms-MY-YasminNeural' },
  ru: { male: 'ru-RU-DmitryNeural', female: 'ru-RU-SvetlanaNeural' },
  es: { male: 'es-ES-AlvaroNeural', female: 'es-ES-ElviraNeural' },
  ar: { male: 'ar-SA-HamedNeural', female: 'ar-SA-ZariyahNeural' }
};

app.get('/api/health', (req, res) => res.status(200).json({ ok: true, app: 'sovan translat Khmer' }));

app.get('/api/download/:filename', (req, res) => {
  const safeName = path.basename(req.params.filename);
  const filePath = path.join(workRoot, safeName);
  if (!fs.existsSync(filePath)) return res.status(404).send('រកមិនឃើញឯកសារវីដេអូទេ!');
  res.download(filePath, safeName);
});

async function callGeminiWithFallback(parts, apiKeys = [], modelList = FAST_MODELS) {
  const validKeys = (Array.isArray(apiKeys) ? apiKeys : [apiKeys])
    .flatMap(k => String(k || '').split(','))
    .map(k => k.trim())
    .filter(Boolean);
  if (validKeys.length === 0 && process.env.GEMINI_API_KEY) validKeys.push(process.env.GEMINI_API_KEY.trim());
  if (validKeys.length === 0) throw new Error('សូមបញ្ចូល Gemini API Key ជាមុនសិន!');

  let lastError = 'បរាជ័យក្នុងការភ្ជាប់ទៅ Gemini API';
  for (let kIdx = 0; kIdx < validKeys.length; kIdx++) {
    const key = validKeys[kIdx];
    for (const model of modelList) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts }],
            generationConfig: { temperature: 0.1, maxOutputTokens: 4096 }
          })
        });
        const data = await res.json();
        if (!res.ok) {
          lastError = `Key #${kIdx + 1}: ` + (data?.error?.message || `HTTP ${res.status}`);
          if (res.status === 429 || res.status === 403 || res.status === 400) break;
          continue;
        }
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        if (text.trim()) return text.trim();
      } catch (err) {
        lastError = err.message;
      }
    }
  }
  throw new Error(lastError);
}

async function getAudioDurationSec(filePath) {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filePath
    ], { timeout: 10000 });
    const val = parseFloat(stdout.trim());
    return isNaN(val) ? 0 : val;
  } catch (e) {
    return 0;
  }
}

async function synthesizeMultiLangTTS(text, langCode, voiceType, outPath, rateStr = '+14%') {
  const cleanText = text.replace(/\[.*?\]/g, '').replace(/["'*#]/g, '').trim();
  if (!cleanText) return false;
  const code = (langCode || 'km').toLowerCase().slice(0, 2);
  const voiceObj = TTS_VOICE_MAP[code] || TTS_VOICE_MAP.en;
  const voice = voiceType === 'male' ? voiceObj.male : voiceObj.female;

  try {
    await execFileAsync('edge-tts', ['--voice', voice, '--rate=' + rateStr, '--text', cleanText, '--write-media', outPath], { timeout: 20000 });
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 200) return true;
  } catch (e) {}

  try {
    await execFileAsync('python3', ['-m', 'edge_tts', '--voice', voice, '--rate=' + rateStr, '--text', cleanText, '--write-media', outPath], { timeout: 20000 });
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 200) return true;
  } catch (e) {}

  try {
    const encoded = encodeURIComponent(cleanText.slice(0, 160));
    const resp = await fetch(`https://translate.googleapis.com/translate_tts?ie=UTF-8&q=${encoded}&tl=${code}&client=gtx`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (resp.ok) {
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length > 200) { fs.writeFileSync(outPath, buf); return true; }
    }
  } catch (e) {}
  return false;
}

async function mergeAudioClipsLowRam(workDir, ttsClips, origAudioPath) {
  const BATCH_SIZE = 12;
  let currentMerged = origAudioPath;
  for (let i = 0; i < ttsClips.length; i += BATCH_SIZE) {
    const batch = ttsClips.slice(i, i + BATCH_SIZE);
    const nextMerged = path.join(workDir, `merged_${i}.mp3`);
    const args = ['-y', '-threads', '1', '-i', currentMerged];
    batch.forEach(c => args.push('-i', c.path));
    let filter = i === 0 ? `[0:a]aresample=24000,volume=0.01[base];` : `[0:a]aresample=24000,volume=1.0[base];`;
    const labels = ['[base]'];
    batch.forEach((c, idx) => {
      const lbl = `[a${idx}]`;
      const tempoFilter = c.tempo > 1.02 ? `atempo=${c.tempo.toFixed(2)},` : '';
      filter += `[${idx + 1}:a]aresample=24000,${tempoFilter}adelay=${c.startMs}|${c.startMs},volume=2.9${lbl};`;
      labels.push(lbl);
    });
    filter += `${labels.join('')}amix=inputs=${labels.length}:duration=first:dropout_transition=0:normalize=0[aout]`;
    args.push('-filter_complex', filter, '-map', '[aout]', '-ac', '1', '-ar', '24000', '-b:a', '96k', nextMerged);
    await execFileAsync('ffmpeg', args, { timeout: 180000 });
    if (currentMerged !== origAudioPath && fs.existsSync(currentMerged)) fs.unlinkSync(currentMerged);
    batch.forEach(c => { if (fs.existsSync(c.path)) fs.unlinkSync(c.path); });
    currentMerged = nextMerged;
  }
  return currentMerged;
}

function parseSrtTimeToSec(tStr) {
  const m = tStr.match(/(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/);
  if (m) return (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4]) / 1000;
  const mShort = tStr.match(/(\d{1,2}):(\d{2})[,.](\d{3})/);
  return mShort ? (+mShort[1]) * 60 + (+mShort[2]) + (+mShort[3]) / 1000 : 0;
           }
  app.post('/api/auto-dub', upload.single('video'), async (req, res) => {
  try {
    if (!req.file) return res.json({ success: false, error: 'សូមជ្រើសរើសវីដេអូជាមុនសិន!' });
    const jobId = 'dub_' + Date.now();
    let parsedKeys = [];
    try { parsedKeys = req.body.apiKeys ? JSON.parse(req.body.apiKeys) : []; } catch (e) {}
    const sourceLang = req.body.sourceLang || 'គ្រប់ភាសា (Auto)';
    jobs[jobId] = { status: 'processing', progress: 10, step: 'កំពុងរៀបចំវីដេអូ និងសំឡេង...', downloadUrl: '', error: '' };
    res.json({ success: true, jobId });
    runAutoVideoDub(jobId, req.file.path, parsedKeys, sourceLang);
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

app.get('/api/status/:id', (req, res) => {
  const job = jobs[req.params.id];
  if (!job) return res.json({ status: 'error', error: 'រកមិនឃើញកិច្ចការនេះទេ' });
  res.json(job);
});

async function runAutoVideoDub(jobId, inputPath, apiKeys, sourceLang = 'គ្រប់ភាសា (Auto)') {
  const workDir = path.join(workRoot, jobId);
  fs.mkdirSync(workDir, { recursive: true });
  try {
    jobs[jobId].progress = 18;
    jobs[jobId].step = 'កំពុងទាញយកសំឡេង និងពិនិត្យចលនាបបូរមាត់...';
    const audioPath = path.join(workDir, 'source.mp3');
    await execFileAsync('ffmpeg', ['-y', '-threads', '1', '-i', inputPath, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', audioPath], { timeout: 300000 });

    const CHUNK_SEC = 45;
    const proxyVideo = path.join(workDir, 'proxy.mp4');
    await execFileAsync('ffmpeg', [
      '-y', '-threads', '1', '-i', inputPath,
      '-vf', 'scale=320:-2,fps=6',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '34',
      '-c:a', 'aac', '-ac', '1', '-ar', '16000', '-b:a', '32k',
      proxyVideo
    ], { timeout: 300000 });

    const chunkPattern = path.join(workDir, 'vchunk_%03d.mp4');
    await execFileAsync('ffmpeg', ['-y', '-threads', '1', '-i', proxyVideo, '-f', 'segment', '-segment_time', String(CHUNK_SEC), '-reset_timestamps', '1', '-c', 'copy', chunkPattern], { timeout: 180000 });
    if (fs.existsSync(proxyVideo)) fs.unlinkSync(proxyVideo);

    const chunkFiles = fs.readdirSync(workDir).filter(f => f.startsWith('vchunk_') && f.endsWith('.mp4')).sort().map(f => path.join(workDir, f));
    let combinedBlocks = [];
    let globalIndex = 1;

    for (let cIdx = 0; cIdx < chunkFiles.length; cIdx++) {
      jobs[jobId].progress = 28 + Math.round(((cIdx + 1) / chunkFiles.length) * 32);
      jobs[jobId].step = `AI កំពុងមើលបបូរមាត់ និងបកប្រែវគ្គទី ${cIdx + 1}/${chunkFiles.length}...`;
      const chunkBase64 = fs.readFileSync(chunkFiles[cIdx]).toString('base64');
      const offsetSec = cIdx * CHUNK_SEC;

      const langNote = sourceLang.includes('Auto')
        ? 'ស្តាប់គ្រប់ភាសាបរទេសទាំងអស់ក្នុងវីដេអូ (ចិន អង់គ្លេស ថៃ វៀតណាម កូរ៉េ ជប៉ុន បារាំង ឥណ្ឌូនេស៊ី...)'
        : `ស្តាប់សំឡេងនិយាយជា ${sourceLang} ក្នុងវីដេអូ`;

      const prompt = `មើលរូបភាពបបូរមាត់តួអង្គ និង${langNote}ឱ្យបានច្បាស់បំផុត។
ភារកិច្ច៖ បង្កើតទម្រង់ SRT សម្រាប់បញ្ចូលសំឡេងភាសាខ្មែរ (Lip-Sync Dubbing) ដោយគោរពតាមច្បាប់ដាច់ខាតខាងក្រោម៖
១. ម៉ោងចាប់ផ្តើម (Start) ត្រូវតែចំវិនាទីដែលតួអង្គចាប់ផ្តើមហើបមាត់និយាយ ហើយម៉ោងបញ្ចប់ (End) ត្រូវតែចំវិនាទីដែលតួអង្គបិទមាត់ឈប់និយាយ។
២. បកប្រែគ្រប់ភាសាដែលតួអង្គនិយាយទៅជាភាសាខ្មែរនិយាយខ្លី ក្បោះក្បាយ ឱ្យមានចំនួនព្យាង្គប្រហាក់ប្រហែលនឹងចំនួនពាក្យដើម ដើម្បីឱ្យនិយាយទាន់បបូរមាត់តួអង្គ និងត្រូវតាមកាយវិការ។
៣. សម្គាល់ភេទអ្នកនិយាយនៅខាងមុខឃ្លានីមួយៗដោយប្រើ [M] សម្រាប់តួប្រុស ឬ [F] សម្រាប់តួស្រី/ក្មេង។
៤. ផ្តល់តែទម្រង់ SRT សុទ្ធប៉ុណ្ណោះ កុំសរសេរពាក្យពន្យល់ផ្សេងទៀត។`;

      const rawText = await callGeminiWithFallback([{ text: prompt }, { inlineData: { mimeType: 'video/mp4', data: chunkBase64 } }], apiKeys, VIDEO_MODELS);
      const cleanText = rawText.replace(/```srt|```/g, '').trim();
      const blocks = cleanText.split(/\n\s*\n/).filter(Boolean);

      for (const blk of blocks) {
        const lines = blk.split('\n');
        if (lines.length < 3) continue;
        const times = lines[1].split('-->');
        if (times.length !== 2) continue;
        const startSec = parseSrtTimeToSec(times[0]) + offsetSec;
        const endSec = parseSrtTimeToSec(times[1]) + offsetSec;
        const dialogue = lines.slice(2).join(' ').trim();
        if (!dialogue) continue;
        combinedBlocks.push({ idx: globalIndex++, startSec, endSec, dialogue });
      }
      if (fs.existsSync(chunkFiles[cIdx])) fs.unlinkSync(chunkFiles[cIdx]);
    }

    if (combinedBlocks.length === 0) throw new Error('រកមិនឃើញសំឡេងនិយាយនៅក្នុងវីដេអូទេ!');

    jobs[jobId].progress = 64;
    jobs[jobId].step = `កំពុងបង្កើតសំឡេងខ្មែរឱ្យត្រូវបបូរមាត់ (${combinedBlocks.length} ឃ្លា)...`;
    const ttsClips = [];
    for (let i = 0; i < combinedBlocks.length; i++) {
      const b = combinedBlocks[i];
      if (i % 8 === 0) jobs[jobId].progress = 64 + Math.round((i / combinedBlocks.length) * 20);
      const isMale = b.dialogue.includes('[M]');
      const clipPath = path.join(workDir, `tts_${i}.mp3`);
      const ok = await synthesizeMultiLangTTS(b.dialogue, 'km', isMale ? 'male' : 'female', clipPath, '+16%');
      if (ok) {
        const ttsDur = await getAudioDurationSec(clipPath);
        const nextStart = i + 1 < combinedBlocks.length ? combinedBlocks[i + 1].startSec : b.endSec + 0.3;
        const mouthDur = Math.max(0.45, b.endSec - b.startSec);
        const maxAllowed = Math.max(0.45, Math.min(mouthDur + 0.12, nextStart - b.startSec - 0.03));
        let tempo = 1.0;
        if (ttsDur > maxAllowed && maxAllowed > 0) {
          tempo = Math.min(1.65, Math.max(1.0, ttsDur / maxAllowed));
        }
        ttsClips.push({ path: clipPath, startMs: Math.round(b.startSec * 1000), tempo });
      }
    }
    if (ttsClips.length === 0) throw new Error('មិនអាចបង្កើតសំឡេងខ្មែរបានទេ!');

    jobs[jobId].progress = 86;
    jobs[jobId].step = 'កំពុងផ្គុំសំឡេងឱ្យស៊ីចង្វាក់នឹងកាយវិការ...';
    const finalAudioPath = await mergeAudioClipsLowRam(workDir, ttsClips, audioPath);

    jobs[jobId].progress = 94;
    jobs[jobId].step = 'កំពុងភ្ជាប់សំឡេងខ្មែរចូលវីដេអូ...';
    const outFileName = `sovan_khmer_${Date.now()}.mp4`;
    const outFullPath = path.join(workRoot, outFileName);

    await execFileAsync('ffmpeg', [
      '-y', '-threads', '1',
      '-i', inputPath, '-i', finalAudioPath,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k',
      '-shortest', '-movflags', '+faststart', outFullPath
    ], { timeout: 180000 });

    jobs[jobId].progress = 100;
    jobs[jobId].status = 'done';
    jobs[jobId].step = `រួចរាល់ 100% (${ttsClips.length} ឃ្លា)!`;
    jobs[jobId].downloadUrl = `/api/download/${outFileName}`;
  } catch (err) {
    jobs[jobId].status = 'error';
    jobs[jobId].error = err.message;
  } finally {
    if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath);
    if (fs.existsSync(workDir)) fs.rmSync(workDir, { recursive: true, force: true });
  }
}

app.post('/api/live-interpret', upload.single('audio'), async (req, res) => {
  const workDir = path.join(workRoot, 'live_' + Date.now());
  try {
    if (!req.file) return res.json({ success: false, error: 'មិនទទួលបានសំឡេង!' });
    fs.mkdirSync(workDir, { recursive: true });

    let parsedKeys = [];
    try { parsedKeys = req.body.apiKeys ? JSON.parse(req.body.apiKeys) : []; } catch (e) {}
    const voiceType = req.body.voiceType || 'female';
    const lastPartnerCode = (req.body.lastPartnerCode || 'en').toLowerCase().slice(0, 2);
    const twoWayMode = req.body.twoWayMode === 'true';

    const fastMp3 = path.join(workDir, 'fast.mp3');
    await execFileAsync('ffmpeg', [
      '-y', '-threads', '1', '-i', req.file.path,
      '-af', 'highpass=f=120,lowpass=f=7000,volume=1.6',
      '-ac', '1', '-ar', '16000', '-b:a', '24k', fastMp3
    ], { timeout: 25000 });

    const audioBase64 = fs.readFileSync(fastMp3).toString('base64');

    const prompt = twoWayMode
      ? `ស្តាប់សំឡេងនិយាយក្នុងឯកសារនេះដោយស្វ័យប្រវត្តិ (Auto Language Detection)៖
១. ស្គាល់ភាសាដែលអ្នកនិយាយកំពុងនិយាយ ("detectedCode"៖ km=ខ្មែរ, zh=ចិន, en=អង់គ្លេស, th=ថៃ, vi=វៀតណាម, ko=កូរ៉េ, ja=ជប៉ុន, fr=បារាំង, id=ឥណ្ឌូនេស៊ី, ms=ម៉ាឡេស៊ី, ru=រុស្ស៊ី, es=អេស្ប៉ាញ, ar=អារ៉ាប់)។
២. ប្រសិនបើអ្នកនិយាយនិយាយជា "ភាសាបរទេសណាមួយ (មិនមែនខ្មែរ)"៖ សូមបកប្រែទៅជា "ភាសាខ្មែរ" ហើយកំណត់ "targetLangCode":"km"។
៣. ប្រសិនបើអ្នកនិយាយនិយាយជា "ភាសាខ្មែរ (km)"៖ សូមបកប្រែតបទៅជាភាសាគូសន្ទនាកូដ "${lastPartnerCode}" ហើយកំណត់ "targetLangCode":"${lastPartnerCode}"។
ឆ្លើយតបជា JSON សុទ្ធខ្លីបំផុត៖ {"detectedCode":"កូដភាសាដើម","detectedLang":"ឈ្មោះភាសាដើមជាខ្មែរ","targetLangCode":"កូដភាសាបកប្រែ","sourceText":"អត្ថបទដើម","translatedText":"អត្ថបទបកប្រែ"}។ បើគ្មានសំឡេងនិយាយ សូមដាក់ "translatedText":""។`
      : `ស្តាប់សំឡេងនិយាយគ្រប់ភាសាបរទេសទាំងអស់ដោយស្វ័យប្រវត្តិ (ចិន អង់គ្លេស ថៃ វៀតណាម កូរ៉េ ជប៉ុន បារាំង ឥណ្ឌូនេស៊ី...) រួចបកប្រែចំៗន័យទៅជាភាសាខ្មែរធម្មជាតិ ខ្លី រហ័ស។
ឆ្លើយតបជា JSON សុទ្ធ៖ {"detectedCode":"កូដភាសាដើម","detectedLang":"ឈ្មោះភាសាដែលស្តាប់ឮជាខ្មែរ","targetLangCode":"km","sourceText":"អត្ថបទដើម","translatedText":"អត្ថបទបកប្រែខ្មែរ"}។ បើគ្មានសំឡេងនិយាយ សូមដាក់ "translatedText":""។`;

    const rawText = await callGeminiWithFallback(
      [{ text: prompt }, { inlineData: { mimeType: 'audio/mp3', data: audioBase64 } }],
      parsedKeys,
      FAST_MODELS
    );

    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return res.json({ success: true, empty: true });
    const parsed = JSON.parse(jsonMatch[0]);

    if (!parsed.translatedText || !parsed.translatedText.trim()) {
      return res.json({ success: true, empty: true });
    }

    const outCode = (parsed.targetLangCode || 'km').toLowerCase().slice(0, 2);
    const outMp3 = path.join(workDir, 'reply.mp3');
    const ttsOk = await synthesizeMultiLangTTS(parsed.translatedText, outCode, voiceType, outMp3, '+14%');
    const audioReplyBase64 = ttsOk ? fs.readFileSync(outMp3).toString('base64') : '';

    res.json({
      success: true,
      empty: false,
      detectedCode: (parsed.detectedCode || '').toLowerCase().slice(0, 2),
      detectedLang: parsed.detectedLang || '',
      targetLangCode: outCode,
      sourceText: parsed.sourceText || '',
      translatedText: parsed.translatedText.trim(),
      audioBase64: audioReplyBase64
    });
  } catch (err) {
    res.json({ success: false, error: err.message });
  } finally {
    if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    if (fs.existsSync(workDir)) fs.rmSync(workDir, { recursive: true, force: true });
  }
});

app.get('/', (req, res) => res.sendFile(path.join(publicDir, 'index.html')));
app.listen(PORT, '0.0.0.0', () => console.log(`sovan translat Khmer running on port ${PORT}`));
      
