'use strict';
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const ffmpeg = require('ffmpeg-static');
const ffprobe = require('ffprobe-static');

let MsEdgeTTS = null;
let OUTPUT_FORMAT = null;
try {
  const edgeTts = require('msedge-tts');
  MsEdgeTTS = edgeTts.MsEdgeTTS;
  OUTPUT_FORMAT = edgeTts.OUTPUT_FORMAT;
} catch {
  // msedge-tts is optional until /api/tts is called
}

const execFileAsync = promisify(execFile);
const app = express(), PORT = Number(process.env.PORT || 10000);
const ROOT = __dirname, PUBLIC = path.join(ROOT, 'public'), WORK = path.join(ROOT, 'tmp_work'), OUT = path.join(ROOT, 'outputs');
for (const d of [PUBLIC, WORK, OUT]) fs.mkdirSync(d, { recursive: true });

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(PUBLIC));
app.use('/downloads', express.static(OUT));

const CHUNK = Math.max(20, Math.min(60, Number(process.env.CHUNK_SECONDS || 45)));
const KHMER_FONT_PATH = process.env.KHMER_FONT_PATH || '/usr/share/fonts/truetype/noto/NotoSansKhmer-Bold.ttf';
const KHMER_FONT_NAME = process.env.KHMER_FONT_NAME || 'Noto Sans Khmer';

const upload = multer({
  dest: WORK,
  limits: {
    fileSize: Number(process.env.MAX_FILE_MB || 500) * 1024 * 1024,
    files: Number(process.env.MAX_FILES || 20)
  }
});
const mediaUpload = multer({
  dest: WORK,
  limits: {
    fileSize: Number(process.env.MAX_FILE_MB || 500) * 1024 * 1024,
    files: 5
  }
});

const jobs = new Map();

function keysFrom(req) {
  let v = req.body?.apiKeys || req.headers['x-api-keys'] || [];
  if (typeof v === 'string') {
    try { v = JSON.parse(v); } catch { v = v.split(','); }
  }
  if (!Array.isArray(v)) v = [v];
  if (process.env.GEMINI_API_KEY) v.push(process.env.GEMINI_API_KEY);
  return [...new Set(v.map(x => String(x || '').trim()).filter(Boolean))];
}

async function run(bin, args, timeout = 120000) {
  return execFileAsync(bin, args, { timeout, maxBuffer: 20 * 1024 * 1024 });
}

async function duration(file) {
  const r = await run(
    ffprobe.path,
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file],
    30000
  );
  const val = Number(String(r.stdout || '').trim());
  if (!Number.isFinite(val) || val <= 0) {
    throw new Error('មិនអាចអានរយៈពេលវីដេអូបាន (Invalid duration)');
  }
  return val;
}


function parseGeminiArray(raw) {
  let cleaned = String(raw || '').replace(/^\uFEFF/, '').replace(/\`\`\`json/gi, '').replace(/\`\`\`/g, '').trim();
  const first = cleaned.indexOf('['), last = cleaned.lastIndexOf(']');
  if (first >= 0 && last > first) cleaned = cleaned.slice(first, last + 1);
  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed?.items)) return parsed.items;
    if (Array.isArray(parsed?.cues)) return parsed.cues;
    return [];
  } catch (error) {
    const recovered = [];
    let depth = 0, inString = false, escaped = false, start = -1;
    for (let i = 0; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{') { if (depth === 0) start = i; depth++; }
      else if (ch === '}') {
        depth--;
        if (depth === 0 && start >= 0) {
          const candidate = cleaned.slice(start, i + 1).replace(/,\s*([}\]])/g, '$1');
          try { recovered.push(JSON.parse(candidate)); } catch {}
          start = -1;
        }
      }
    }
    if (recovered.length) return recovered;
    throw new Error('Gemini បានផ្ញើ JSON មិនត្រឹមត្រូវ៖ ' + error.message);
  }
}

async function geminiAudio(mp3, keys, lang) {
  const b64 = fs.readFileSync(mp3).toString('base64');
  const prompt = 'Listen to this audio. Transcribe the spoken dialogue and translate it naturally into Khmer. Return ONLY valid JSON array. Each item: {"start":number,"end":number,"source":"original words","km":"complete Khmer translation"}. Times are seconds relative to this audio clip. Preserve all Khmer Unicode vowel marks and subscripts. Source language: ' + lang + '. If no speech, return [].';
  const models = (process.env.GEMINI_MODELS || 'gemini-3.5-flash-lite,gemini-2.5-flash')
  .split(',')
  .map(x => x.trim())
  .filter(Boolean);
  
  let lastError;
  for (const model of models) {
    for (const key of keys) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const response = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(key), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: 'audio/mpeg', data: b64 } }] }],
              generationConfig: { temperature: 0.1, responseMimeType: 'application/json' }
            })
          });
          const data = await response.json();
          if (!response.ok) {
            const e = new Error(data?.error?.message || 'Gemini HTTP ' + response.status);
            e.status = response.status;
            throw e;
          }
          const raw = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '[]';
          const arr = parseGeminiArray(raw);
          return arr;
        } catch (e) {
          lastError = e;
          const transient = [408, 429, 500, 502, 503, 504].includes(e.status) || /high demand|overload|temporarily unavailable|timeout|fetch failed/i.test(e.message);
          if (transient && attempt < 2) {
            await new Promise(resolve => setTimeout(resolve, 1000 * Math.pow(2, attempt)));
            continue;
          }
          break;
        }
      }
    }
  }
  throw lastError || new Error('Gemini model មិនអាចដំណើរការបាន');
}


async function geminiScreenText(frames, keys, lang) {
  if (!frames.length) return [];
  const parts = [{
    text: 'Read visible on-screen text in these sampled video frames. Translate readable non-Khmer captions, dialogue, and titles into natural Khmer. Do not transcribe spoken audio. Each image is preceded by FRAME_TIMESTAMP_SECONDS. Return ONLY a JSON array of {"start":number,"end":number,"source":"original text","km":"Khmer translation"}. Use the timestamp for each frame; end should be about 2 seconds later. Times are relative to this video clip. Source language: ' + lang + '.'
  }];
  for (const frame of frames) {
    parts.push({ text: 'FRAME_TIMESTAMP_SECONDS=' + frame.time.toFixed(2) });
    parts.push({ inline_data: { mime_type: 'image/jpeg', data: fs.readFileSync(frame.path).toString('base64') } });
  }
  const models = (process.env.GEMINI_VISION_MODELS || 'gemini-2.5-flash,gemini-2.0-flash')
    .split(',').map(x => x.trim()).filter(Boolean);
  let lastError;
  for (const model of models) {
    for (const key of keys) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const response = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(key), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ contents: [{ parts }], generationConfig: { temperature: 0.1, responseMimeType: 'application/json' } })
          });
          const data = await response.json();
          if (!response.ok) {
            const e = new Error(data?.error?.message || 'Gemini Vision HTTP ' + response.status);
            e.status = response.status;
            throw e;
          }
          const raw = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '[]';
          return parseGeminiArray(raw).map(c => ({
            start: Math.max(0, Number(c.start) || 0),
            end: Math.max((Number(c.start) || 0) + 0.5, Number(c.end) || (Number(c.start) || 0) + 2),
            source: String(c.source || ''),
            km: String(c.km || '').trim()
          })).filter(c => c.km);
        } catch (e) {
          lastError = e;
          const transient = [408, 429, 500, 502, 503, 504].includes(e.status) || /high demand|overload|temporarily unavailable|timeout|fetch failed/i.test(e.message);
          if (transient && attempt < 2) {
            await new Promise(resolve => setTimeout(resolve, 1000 * Math.pow(2, attempt)));
            continue;
          }
          break;
        }
      }
    }
  }
  throw lastError || new Error('Gemini Vision មិនអាចស្គាល់អក្សរលើវីដេអូបាន');
}

function srtTime(n) {
  const ms = Math.max(0, Math.round(n * 1000)), h = Math.floor(ms / 3600000), m = Math.floor(ms % 3600000 / 60000), s = Math.floor(ms % 60000 / 1000), x = ms % 1000;
  return [h, m, s].map(v => String(v).padStart(2, '0')).join(':') + ',' + String(x).padStart(3, '0');
}

function saveSrt(cues, file) {
  fs.writeFileSync(file, '\uFEFF' + cues.map((c, i) => (i + 1) + '\n' + srtTime(c.start) + ' --> ' + srtTime(c.end) + '\n' + c.text + '\n').join('\n'), 'utf8');
}

function escapeFilterPath(p) {
  return String(p).replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

function escapeDrawtext(t) {
  return String(t || '')
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/\r?\n/g, ' ')
    .trim();
}

async function burnSubtitlesToMp4(inputMp4, srtFile, outputMp4, options = {}) {
  const fontName = options.fontName || KHMER_FONT_NAME;
  const titleText = escapeDrawtext(options.title || '');
  const enableBlur = options.enableBlur !== false;
  const blurYRatio = Math.max(0.5, Math.min(0.92, Number(options.blurYRatio ?? 0.78)));
  const blurHRatio = Math.max(0.06, Math.min(0.35, Number(options.blurHRatio ?? 0.16)));
  const blurSigma = Math.max(4, Math.min(40, Number(options.blurSigma ?? 18)));

  const subPath = escapeFilterPath(srtFile);
  const fontPath = escapeFilterPath(KHMER_FONT_PATH);
  const style = `FontName=${fontName},FontSize=20,PrimaryColour=&H0000FFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=2,Shadow=1,Alignment=2,MarginV=30`;

  const chain = [];
  if (enableBlur) {
    chain.push(
      `[0:v]crop=iw:ih*${blurHRatio}:0:ih*${blurYRatio},gblur=sigma=${blurSigma}[blurbar]`,
      `[0:v][blurbar]overlay=0:H*${blurYRatio}[v_blur]`
    );
  } else {
    chain.push(`[0:v]null[v_blur]`);
  }

  if (titleText) {
    const fontArg = fs.existsSync(KHMER_FONT_PATH) ? `fontfile='${fontPath}':` : `font='${fontName}':`;
    chain.push(
      `[v_blur]drawbox=x=0:y=0:w=iw:h=56:color=black@0.75:t=fill,` +
      `drawtext=${fontArg}text='${titleText}':fontcolor=white:fontsize=24:x=(w-text_w)/2:y=14[v_titled]`
    );
  } else {
    chain.push(`[v_blur]null[v_titled]`);
  }

  chain.push(`[v_titled]subtitles='${subPath}':force_style='${style}'[vout]`);

  await run(
    ffmpeg,
    [
      '-y',
      '-i', inputMp4,
      '-filter_complex', chain.join(';'),
      '-map', '[vout]',
      '-map', '0:a?',
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '23',
      '-c:a', 'copy',
      '-movflags', '+faststart',
      outputMp4
    ],
    300000
  );
}


function parseSrtCues(text) {
  return String(text || '').replace(/^\uFEFF/, '').trim().split(/\r?\n\r?\n+/).map(block => {
    const lines = block.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
    const time = lines.find(x => x.includes('-->'));
    if (!time) return null;
    const [a,b] = time.split('-->').map(x => x.trim());
    const sec = value => {
      const m = value.match(/(\d+):(\d+):(\d+)[,.](\d+)/);
      return m ? +m[1]*3600 + +m[2]*60 + +m[3] + +m[4]/1000 : NaN;
    };
    const start = sec(a), end = sec(b);
    const cue = lines.slice(lines.indexOf(time)+1).join(' ').trim();
    return Number.isFinite(start) && Number.isFinite(end) && cue ? { start, end, text: cue } : null;
  }).filter(Boolean);
}
async function buildTimedKhmerVoice(srtPath, outMp3, gender='female') {
  const cues=parseSrtCues(fs.readFileSync(srtPath,'utf8'));
  if (!cues.length) throw new Error('មិនមានអត្ថបទខ្មែរសម្រាប់បង្កើតសំឡេង');
  const dir=path.join(path.dirname(outMp3),'tts_parts');
  fs.mkdirSync(dir,{recursive:true});
  const inputs=[], filters=[];
  for (let i=0;i<cues.length;i++) {
    const cue=cues[i], file=path.join(dir,'voice_'+i+'.mp3');
    await synthKhmerVoice(cue.text,file,gender);
    inputs.push(file);
    filters.push('['+(i+1)+':a]adelay='+Math.max(0,Math.round(cue.start*1000))+':all=1,volume=1[a'+i+']');
  }
  filters.push(inputs.map((_,i)=>'[a'+i+']').join('')+'amix=inputs='+inputs.length+':duration=longest:normalize=0[aout]');
  const args=['-y'];
  for (const file of inputs) args.push('-i',file);
  args.push('-filter_complex',filters.join(';'),'-map','[aout]','-c:a','aac','-b:a','128k','-ar','48000',outMp3);
  await run(ffmpeg,args,600000);
  fs.rmSync(dir,{recursive:true,force:true});
  return outMp3;
}

async function synthKhmerVoice(text, outMp3, gender = 'female') {
  if (!MsEdgeTTS || !OUTPUT_FORMAT) {
    throw new Error('សូមដំឡើង msedge-tts ជាមុនសិន (npm i msedge-tts)');
  }
  const clean = String(text || '').trim();
  if (!clean) throw new Error('គ្មានអត្ថបទសម្រាប់បញ្ចូលសំឡេង');
  const voice = gender === 'male' ? 'km-KH-PisethNeural' : 'km-KH-SreymomNeural';
  const tts = new MsEdgeTTS();
  await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
  const tmpDir = path.dirname(outMp3);
  const { audioFilePath } = await tts.toFile(tmpDir, clean);
  if (audioFilePath && audioFilePath !== outMp3) {
    fs.renameSync(audioFilePath, outMp3);
  }
  return outMp3;
}

app.get('/api/health', (_q, res) =>
  res.json({
    ok: true,
    service: 'Sovan Translate Khmer',
    chunkSeconds: CHUNK,
    features: {
      multiUpload: true,
      chunking: true,
      chunkMp4Downloads: true,
      geminiAudioToKhmer: true,
      srtExport: true,
      ocrBlur: true,
      burnedInKhmerSubtitles: true,
      ttsDubbing: true,
      lipSync: false,
      offlineAi: false
    }
  })
);

app.get('/api/status/:id', (q, res) => {
  const j = jobs.get(q.params.id);
  if (!j) return res.status(404).json({ error: 'រកមិនឃើញការងារ' });
  res.json(j);
});

app.post('/api/burn-srt', mediaUpload.fields([{ name: 'video', maxCount: 1 }, { name: 'srt', maxCount: 1 }, { name: 'voiceSrt', maxCount: 1 }]), async (req, res) => {
  const videoFile = req.files?.video?.[0];
  const srtFile = req.files?.srt?.[0];
  const voiceSrtFile = req.files?.voiceSrt?.[0];
  if (!videoFile || !srtFile) {
    for (const group of Object.values(req.files || {})) {
      for (const f of group) fs.rmSync(f.path, { force: true });
    }
    return res.status(400).json({ error: 'សូមបញ្ចូលទាំងឯកសារ video និង srt' });
  }
  const jobId = 'burn_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex');
  const outDir = path.join(OUT, jobId);
  fs.mkdirSync(outDir, { recursive: true });
  const baseName = path.parse(videoFile.originalname).name.replace(/[^\p{L}\p{N}_-]/gu, '_');
  const outName = 'khmer_' + baseName + '.mp4';
  const outPath = path.join(outDir, outName);
  try {
    await burnSubtitlesToMp4(videoFile.path, srtFile.path, outPath, {
      fontName: String(req.body?.fontName || KHMER_FONT_NAME),
      title: String(req.body?.title || baseName.replace(/_/g, ' ')),
      enableBlur: req.body?.enableBlur !== 'false' && req.body?.enableBlur !== false,
      blurYRatio: req.body?.blurYRatio,
      blurHRatio: req.body?.blurHRatio,
      blurSigma: req.body?.blurSigma
    });
    const voiceSourcePath = voiceSrtFile?.path || srtFile.path;
    const speechCues = parseSrtCues(fs.readFileSync(voiceSourcePath, 'utf8'));
    let dubbed = false;
    if (speechCues.length) {
      const voicePath = path.join(outDir, 'khmer_voice.aac');
      await buildTimedKhmerVoice(voiceSourcePath, voicePath, req.body?.voiceGender === 'male' ? 'male' : 'female');
      const dubbedPath = path.join(outDir, 'dubbed_' + outName);
      await run(ffmpeg, ['-y','-i',outPath,'-i',voicePath,'-map','0:v:0','-map','1:a:0','-c:v','copy','-c:a','aac','-b:a','128k','-movflags','+faststart',dubbedPath], 600000);
      fs.renameSync(dubbedPath,outPath);
      dubbed = true;
    }
    res.json({ ok: true, id: jobId, fileName: outName, url: '/downloads/' + jobId + '/' + outName, dubbed, speechCues: speechCues.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  } finally {
    fs.rmSync(videoFile.path, { force: true });
    fs.rmSync(srtFile.path, { force: true });
    if (voiceSrtFile?.path) fs.rmSync(voiceSrtFile.path, { force: true });
  }
});

app.post('/api/tts', async (req, res) => {
  const text = String(req.body?.text || '').trim();
  const gender = req.body?.gender === 'male' ? 'male' : 'female';
  if (!text) return res.status(400).json({ error: 'សូមបញ្ចូលអត្ថបទភាសាខ្មែរ' });
  const jobId = 'tts_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex');
  const outDir = path.join(OUT, jobId);
  fs.mkdirSync(outDir, { recursive: true });
  const outMp3 = path.join(outDir, 'khmer_voice.mp3');
  try {
    await synthKhmerVoice(text, outMp3, gender);
    res.json({ ok: true, id: jobId, gender, url: '/downloads/' + jobId + '/khmer_voice.mp3' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/video/process', upload.array('videos', Number(process.env.MAX_FILES || 20)), async (req, res) => {
  if (!req.files?.length) return res.status(400).json({ error: 'សូមជ្រើសរើសវីដេអូ' });
  const apiKeys = keysFrom(req);
  if (!apiKeys.length) {
    req.files.forEach(f => fs.rmSync(f.path, { force: true }));
    return res.status(400).json({ error: 'សូមបញ្ចូល Gemini API Key ឬកំណត់ GEMINI_API_KEY នៅ Render' });
  }
  const id = 'sv_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex'), dir = path.join(OUT, id);
  fs.mkdirSync(dir, { recursive: true });
  jobs.set(id, { id, status: 'processing', progress: 0, step: 'ទទួលបានឯកសារវីដេអូ', files: req.files.length, createdAt: new Date().toISOString() });
  res.status(202).json({ id, status: 'processing', statusUrl: '/api/status/' + id });
  (async () => {
    try {
      let done = 0, total = 0, chunkFiles = [], subtitleFiles = [];
      const lang = String(req.body.sourceLang || 'auto');
      for (const file of req.files) {
        const d = await duration(file.path);
        total += Math.ceil(d / CHUNK);
      }
      let n = 0;
      for (let fi = 0; fi < req.files.length; fi++) {
        const file = req.files[fi], d = await duration(file.path), name = path.parse(file.originalname).name.replace(/[^\p{L}\p{N}_-]/gu, '_'), fileCues = [], screenCues = [];
        for (let start = 0; start < d; start += CHUNK) {
          n++;
          const len = Math.min(CHUNK, d - start), mp3 = path.join(WORK, id + '_' + n + '.mp3');
          const chunkDir = path.join(dir, 'chunks');
          fs.mkdirSync(chunkDir, { recursive: true });
          const chunkName = 'part_' + String(n).padStart(3, '0') + '.mp4';
          const chunkPath = path.join(chunkDir, chunkName);
          jobs.set(id, { ...jobs.get(id), progress: Math.round(done / total * 100), step: 'កំពុងកាត់ និងបកប្រែកង់ ' + n + '/' + total });
          await run(ffmpeg, ['-y', '-ss', String(start), '-i', file.path, '-t', String(len), '-map', '0:v:0?', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', chunkPath], 300000);
          chunkFiles.push({ name: chunkName, file: file.originalname, part: n, start, end: start + len, url: '/downloads/' + id + '/chunks/' + chunkName });
          try {
            await run(ffmpeg, ['-y', '-ss', String(start), '-i', file.path, '-t', String(len), '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', mp3], 120000);
            const cues = await geminiAudio(mp3, apiKeys, lang);
            for (const c of cues) {
              const st = Math.max(0, Number(c.start) || 0), en = Math.max(st + 0.2, Number(c.end) || st + 2);
              if (c.km) fileCues.push({ start: start + st, end: start + en, text: String(c.km).trim() });
            }
          } finally {
            fs.rmSync(mp3, { force: true });
          }

          // OCR and translate visible text separately from spoken dialogue.
          const frameDir = path.join(WORK, id + '_frames_' + n);
          fs.mkdirSync(frameDir, { recursive: true });
          try {
            await run(ffmpeg, ['-y', '-ss', String(start), '-i', file.path, '-t', String(len), '-vf', 'fps=0.5,scale=960:-1', '-q:v', '4', path.join(frameDir, 'frame_%04d.jpg')], 120000);
            const names = fs.readdirSync(frameDir).filter(x => /^frame_\d+\.jpg$/i.test(x)).sort();
            const frames = names.map((fileName, index) => ({ path: path.join(frameDir, fileName), time: Math.min(Math.max(0, len - 0.1), index * 2) }));
            for (let fi2 = 0; fi2 < frames.length; fi2 += 8) {
              const visualCues = await geminiScreenText(frames.slice(fi2, fi2 + 8), apiKeys, lang);
              for (const c of visualCues) {
                const st = Math.max(0, Math.min(len, Number(c.start) || 0));
                const en = Math.max(st + 0.5, Math.min(len, Number(c.end) || st + 2));
                if (c.km) screenCues.push({ start: start + st, end: start + en, text: String(c.km).trim() });
              }
            }
          } finally {
            fs.rmSync(frameDir, { recursive: true, force: true });
          }
          done++;
          jobs.set(id, { ...jobs.get(id), progress: Math.round(done / total * 100), step: 'បានបកប្រែ ' + done + '/' + total + ' កង់' });
        }
        fileCues.sort((a, b) => a.start - b.start);
        screenCues.sort((a, b) => a.start - b.start);
        const speechName = name + '_speech_khmer.srt';
        const screenName = name + '_screen_khmer.srt';
        const srtName = name + '_khmer.srt';
        const speechPath = path.join(dir, speechName);
        const screenPath = path.join(dir, screenName);
        const srtPath = path.join(dir, srtName);
        saveSrt(fileCues, speechPath);
        saveSrt(screenCues, screenPath);
        saveSrt([...fileCues, ...screenCues].sort((a, b) => a.start - b.start), srtPath);
        subtitleFiles.push({
          file: file.originalname,
          url: '/downloads/' + id + '/' + srtName,
          speechUrl: '/downloads/' + id + '/' + speechName,
          screenUrl: '/downloads/' + id + '/' + screenName,
          cues: fileCues.length + screenCues.length,
          speechCues: fileCues.length,
          screenCues: screenCues.length
        });
      }
      jobs.set(id, {
        ...jobs.get(id),
        status: 'completed',
        progress: 100,
        step: 'បញ្ចប់ការកាត់វីដេអូ និងបង្កើត Subtitle SRT',
        cues: subtitleFiles.reduce((sum, x) => sum + x.cues, 0),
        subtitleFiles,
        chunks: chunkFiles,
        note: 'បានកាត់ MP4 ជាកង់ៗ បង្កើត Khmer SRT និងបើកមុខងារដុតចំណងជើង/ព្រិល/SRT និង TTS រួចរាល់។'
      });
      for (const f of req.files) fs.rmSync(f.path, { force: true });
    } catch (e) {
      jobs.set(id, { ...jobs.get(id), status: 'failed', error: e.message, step: 'ការងារបរាជ័យ' });
      for (const f of req.files) fs.rmSync(f.path, { force: true });
    }
  })();
});

app.listen(PORT, '0.0.0.0', () => console.log('Sovan Translate Khmer API listening on ' + PORT));
                                                                                         
