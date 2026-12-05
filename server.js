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
const VALID_MODELS = ['gemini-2.5-flash', 'gemini-3.8-flash', 'gemini-3.1-flash-lite', 'gemini-3.5-flash'];

app.get('/api/health', (req, res) => res.status(200).json({ ok: true, app: 'sovan translat Khmer' }));

app.get('/api/download/:filename', (req, res) => {
  const safeName = path.basename(req.params.filename);
  const filePath = path.join(workRoot, safeName);
  if (!fs.existsSync(filePath)) return res.status(404).send('រកមិនឃើញឯកសារវីដេអូទេ!');
  res.download(filePath, safeName);
});

async function callGeminiWithFallback(parts, apiKeys = []) {
  const validKeys = (Array.isArray(apiKeys) ? apiKeys : [apiKeys])
    .flatMap(k => String(k || '').split(','))
    .map(k => k.trim())
    .filter(Boolean);
  if (validKeys.length === 0 && process.env.GEMINI_API_KEY) validKeys.push(process.env.GEMINI_API_KEY.trim());
  if (validKeys.length === 0) throw new Error('សូមបញ្ចូល Gemini API Key ជាមុនសិន!');

  let lastError = 'បរាជ័យក្នុងការភ្ជាប់ទៅ Gemini API';
  for (let kIdx = 0; kIdx < validKeys.length; kIdx++) {
    const key = validKeys[kIdx];
    for (const model of VALID_MODELS) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts }],
            generationConfig: { temperature: 0.15 }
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

async function synthesizeKhmerTTS(text, voiceType, outPath, rateStr = '+5%') {
  const cleanText = text.replace(/\[.*?\]/g, '').replace(/["'*#]/g, '').trim();
  if (!cleanText) return false;
  const voice = voiceType === 'male' ? 'km-KH-PisethNeural' : 'km-KH-SreymomNeural';

  try {
    await execFileAsync('edge-tts', ['--voice', voice, '--rate=' + rateStr, '--text', cleanText, '--write-media', outPath], { timeout: 25000 });
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 200) return true;
  } catch (e) {}

  try {
    await execFileAsync('python3', ['-m', 'edge_tts', '--voice', voice, '--rate=' + rateStr, '--text', cleanText, '--write-media', outPath], { timeout: 25000 });
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 200) return true;
  } catch (e) {}

  try {
    const encoded = encodeURIComponent(cleanText.slice(0, 160));
    const resp = await fetch(`https://translate.googleapis.com/translate_tts?ie=UTF-8&q=${encoded}&tl=km&client=gtx`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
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
    let filter = i === 0 ? `[0:a]aresample=24000,volume=0.04[base];` : `[0:a]aresample=24000,volume=1.0[base];`;
    const labels = ['[base]'];
    batch.forEach((c, idx) => {
      const lbl = `[a${idx}]`;
      filter += `[${idx + 1}:a]aresample=24000,adelay=${c.startMs}|${c.startMs},volume=2.6${lbl};`;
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
  return m ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4]) / 1000 : 0;
}

// ================= មុខងារទី ១៖ បកប្រែវីដេអូជាសំឡេងខ្មែរស្វ័យប្រវត្តិ =================
app.post('/api/auto-dub', upload.single('video'), async (req, res) => {
  try {
    if (!req.file) return res.json({ success: false, error: 'សូមជ្រើសរើសវីដេអូជាមុនសិន!' });
    const jobId = 'dub_' + Date.now();
    let parsedKeys = [];
    try { parsedKeys = req.body.apiKeys ? JSON.parse(req.body.apiKeys) : []; } catch (e) {}
    jobs[jobId] = { status: 'processing', progress: 10, step: 'កំពុងទាញយកសំឡេងពីវីដេអូ...', downloadUrl: '', error: '' };
    res.json({ success: true, jobId });
    runAutoVideoDub(jobId, req.file.path, parsedKeys);
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

app.get('/api/status/:id', (req, res) => {
  const job = jobs[req.params.id];
  if (!job) return res.json({ status: 'error', error: 'រកមិនឃើញកិច្ចការនេះទេ' });
  res.json(job);
});

async function runAutoVideoDub(jobId, inputPath, apiKeys) {
  const workDir = path.join(workRoot, jobId);
  fs.mkdirSync(workDir, { recursive: true });
  try {
    jobs[jobId].progress = 20;
    jobs[jobId].step = 'កំពុងបំបែកសំឡេងចេញពីវីដេអូ...';
    const audioPath = path.join(workDir, 'source.mp3');
    await execFileAsync('ffmpeg', ['-y', '-threads', '1', '-i', inputPath, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', audioPath], { timeout: 300000 });

    const chunkPattern = path.join(workDir, 'chunk_%03d.mp3');
    await execFileAsync('ffmpeg', ['-y', '-threads', '1', '-i', audioPath, '-f', 'segment', '-segment_time', '480', '-c', 'copy', chunkPattern], { timeout: 180000 });

    const chunkFiles = fs.readdirSync(workDir).filter(f => f.startsWith('chunk_') && f.endsWith('.mp3')).sort().map(f => path.join(workDir, f));
    let combinedBlocks = [];
    let globalIndex = 1;

    for (let cIdx = 0; cIdx < chunkFiles.length; cIdx++) {
      jobs[jobId].progress = 28 + Math.round(((cIdx + 1) / chunkFiles.length) * 30);
      jobs[jobId].step = 'AI កំពុងស្តាប់ និងបកប្រែសំឡេងជាភាសាខ្មែរ...';
      const chunkBase64 = fs.readFileSync(chunkFiles[cIdx]).toString('base64');
      const offsetSec = cIdx * 480;

      const prompt = `ស្តាប់សំឡេងក្នុងឯកសារនេះ រួចបកប្រែការសន្ទនាទាំងអស់ទៅជាភាសាខ្មែរនិយាយធម្មជាតិ រស់រវើក និងត្រឹមត្រូវតាមអក្ខរាវិរុទ្ធក្នុងទម្រង់ SRT។
សម្គាល់ភេទអ្នកនិយាយនៅខាងមុខអត្ថបទនីមួយៗដោយប្រើ [F] សម្រាប់ស្រី/ក្មេង ឬ [M] សម្រាប់ប្រុស។
ផ្តល់តែទម្រង់ SRT សុទ្ធប៉ុណ្ណោះ កុំសរសេរពាក្យពន្យល់ផ្សេងទៀត។`;

      const rawText = await callGeminiWithFallback([{ text: prompt }, { inlineData: { mimeType: 'audio/mp3', data: chunkBase64 } }], apiKeys);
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

    jobs[jobId].progress = 62;
    jobs[jobId].step = `កំពុងបង្កើតសំឡេងនិយាយខ្មែរ (${combinedBlocks.length} ឃ្លា)...`;
    const ttsClips = [];
    for (let i = 0; i < combinedBlocks.length; i++) {
      const b = combinedBlocks[i];
      if (i % 10 === 0) jobs[jobId].progress = 62 + Math.round((i / combinedBlocks.length) * 20);
      const isMale = b.dialogue.includes('[M]');
      const clipPath = path.join(workDir, `tts_${i}.mp3`);
      const ok = await synthesizeKhmerTTS(b.dialogue, isMale ? 'male' : 'female', clipPath, '+6%');
      if (ok) ttsClips.push({ path: clipPath, startMs: Math.round(b.startSec * 1000) });
    }
    if (ttsClips.length === 0) throw new Error('មិនអាចបង្កើតសំឡេងខ្មែរបានទេ!');

    jobs[jobId].progress = 85;
    jobs[jobId].step = 'កំពុងផ្គុំសំឡេងខ្មែរ...';
    const finalAudioPath = await mergeAudioClipsLowRam(workDir, ttsClips, audioPath);

    jobs[jobId].progress = 93;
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

// ================= មុខងារទី ២៖ ស្តាប់សំឡេងចិន/អង់គ្លេស បកប្រែចំៗជាខ្មែរ =================
app.post('/api/live-interpret', upload.single('audio'), async (req, res) => {
  const workDir = path.join(workRoot, 'live_' + Date.now());
  try {
    if (!req.file) return res.json({ success: false, error: 'មិនទទួលបានសំឡេង!' });
    fs.mkdirSync(workDir, { recursive: true });

    let parsedKeys = [];
    try { parsedKeys = req.body.apiKeys ? JSON.parse(req.body.apiKeys) : []; } catch (e) {}
    const voiceType = req.body.voiceType || 'female';

    // ពង្រីកកម្រិតសំឡេងដែលថតពីចម្ងាយ (loudnorm + highpass កាត់សំឡេងរំខាន) ដើម្បីឱ្យ AI ស្តាប់ច្បាស់
    const enhancedMp3 = path.join(workDir, 'enhanced.mp3');
    await execFileAsync('ffmpeg', [
      '-y', '-threads', '1', '-i', req.file.path,
      '-af', 'highpass=f=120,lowpass=f=7500,loudnorm=I=-14:TP=-1.5:LRA=11',
      '-ac', '1', '-ar', '16000', '-b:a', '48k', enhancedMp3
    ], { timeout: 60000 });

    const audioBase64 = fs.readFileSync(enhancedMp3).toString('base64');

    const prompt = `អ្នកគឺជាអ្នកបកប្រែផ្ទាល់មាត់ (Live Interpreter) កម្រិតអាជីព។
សូមស្តាប់សំឡេងនិយាយជាភាសាចិន (Mandarin/Cantonese) ឬភាសាអង់គ្លេសក្នុងឯកសារសំឡេងនេះ ទោះជាសំឡេងតិច ឬនៅឆ្ងាយបន្តិចក៏ដោយ រួចបកប្រែចំៗន័យពិតប្រាកដទៅជាភាសាខ្មែរធម្មជាតិ ត្រឹមត្រូវ មិនឱ្យខុសន័យដើមឡើយ។

ឆ្លើយតបជា JSON សុទ្ធតាមទម្រង់ខាងក្រោម៖
{
  "detectedLang": "ភាសាចិន ឬ ភាសាអង់គ្លេស",
  "sourceText": "អត្ថបទដើមដែលស្តាប់ឮ",
  "khmerText": "អត្ថបទបកប្រែជាភាសាខ្មែរច្បាស់លាស់"
}
ប្រសិនបើគ្មានសំឡេងមនុស្សនិយាយទេ សូមដាក់ "khmerText": ""។`;

    const rawText = await callGeminiWithFallback(
      [{ text: prompt }, { inlineData: { mimeType: 'audio/mp3', data: audioBase64 } }],
      parsedKeys
    );

    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error('មិនអាចបកប្រែសំឡេងបានទេ');
    const parsed = JSON.parse(jsonMatch[0]);

    if (!parsed.khmerText || !parsed.khmerText.trim()) {
      return res.json({ success: true, empty: true });
    }

    const outMp3 = path.join(workDir, 'reply.mp3');
    const ttsOk = await synthesizeKhmerTTS(parsed.khmerText, voiceType, outMp3, '+2%');
    const audioReplyBase64 = ttsOk ? fs.readFileSync(outMp3).toString('base64') : '';

    res.json({
      success: true,
      empty: false,
      detectedLang: parsed.detectedLang || '',
      sourceText: parsed.sourceText || '',
      khmerText: parsed.khmerText.trim(),
      audioBase64: audioReplyBase64
    });
  } catch (err) {
    res.json({ success: false, error: err.message });
  } finally {
    if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    if (fs.existsSync(workDir)) fs.rmSync(workDir, { recursive: true, force: true });
  }
}

app.get('/', (req, res) => res.sendFile(path.join(publicDir, 'index.html')));
app.listen(PORT, '0.0.0.0', () => console.log(`sovan translat Khmer running on port ${PORT}`));
    
