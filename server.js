'use strict';
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const crypto = require('crypto');

const execFileAsync = promisify(execFile);
const app = express();

const PORT = Number(process.env.PORT || 10000);
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const WORK_ROOT = path.join(ROOT, 'tmp_work');
const OUTPUT_DIR = path.join(ROOT, 'outputs');

for (const dir of [PUBLIC_DIR, WORK_ROOT, OUTPUT_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(express.static(PUBLIC_DIR));
app.use('/downloads', express.static(OUTPUT_DIR));

const MAX_FILE_MB = Number(process.env.MAX_FILE_MB || 500);
const MAX_FILES = Number(process.env.MAX_FILES || 20);
const CHUNK_SECONDS = Math.max(20, Math.min(60, Number(process.env.CHUNK_SECONDS || 45)));

const upload = multer({
  dest: WORK_ROOT,
  limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: MAX_FILES }
});

const jobs = new Map();
const VALID_MODELS = (process.env.GEMINI_MODELS || 'gemini-2.5-flash-lite,gemini-2.5-flash')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

function safeRemove(targetPath) {
  try {
    if (targetPath && fs.existsSync(targetPath)) {
      fs.rmSync(targetPath, { recursive: true, force: true });
    }
  } catch (_) {}
}

function cleanText(str) {
  return String(str || '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
}

function parseKeys(input) {
  let list = [];
  try {
    const parsed = typeof input === 'string' ? JSON.parse(input) : input;
    list = Array.isArray(parsed) ? parsed : [parsed];
  } catch (_) {
    list = String(input || '').split(',');
  }
  if (process.env.GEMINI_API_KEY) list.push(process.env.GEMINI_API_KEY);
  return [...new Set(list.map(k => String(k || '').trim()).filter(Boolean))];
}

function setJob(id, patch) {
  const prev = jobs.get(id);
  if (prev) jobs.set(id, { ...prev, ...patch, updatedAt: new Date().toISOString() });
}

async function runFfmpeg(args, timeout = 0) {
  return execFileAsync(process.env.FFMPEG_PATH || 'ffmpeg', args, {
    timeout,
    maxBuffer: 20 * 1024 * 1024
  });
}

async function getDuration(filePath) {
  const { stdout } = await execFileAsync(
    process.env.FFPROBE_PATH || 'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
    { timeout: 30000 }
  );
  const sec = Number(stdout.trim());
  if (!Number.isFinite(sec) || sec <= 0) throw new Error('មិនអាចអានប្រវែងវីដេអូបានទេ');
  return sec;
}

async function askGemini(parts, apiKeys) {
  const keys = parseKeys(apiKeys);
  if (!keys.length) throw new Error('សូមកំណត់ GEMINI_API_KEY ជាមុនសិន');
  let lastErr = 'មិនអាចភ្ជាប់ Gemini API បានទេ';

  for (const key of keys) {
    for (const model of VALID_MODELS) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts }],
            generationConfig: { temperature: 0.1, responseMimeType: 'application/json' }
          })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          lastErr = data?.error?.message || `HTTP ${res.status}`;
          if ([400, 403, 404, 429].includes(res.status)) break;
          continue;
        }
        const out = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('\n').trim();
        if (out) return out;
      } catch (err) {
        lastErr = err.message;
      }
    }
  }
  throw new Error(lastErr);
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, mode: 'clean-core', chunkSeconds: CHUNK_SECONDS });
});

app.get('/api/status/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ status: 'error', error: 'រកមិនឃើញកិច្ចការទេ' });
  res.json(job);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Clean Core Server running on port ${PORT}`);
});
'use strict';
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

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

function cleanLine(text) {
  return String(text || '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
}

function parseJsonArray(raw) {
  const cleaned = String(raw || '').replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start < 0 || end <= start) throw new Error('ទម្រង់ JSON array មិនត្រឹមត្រូវ');
  const arr = JSON.parse(cleaned.slice(start, end + 1));
  if (!Array.isArray(arr)) throw new Error('ទិន្នន័យមិនមែនជា array');
  return arr;
}

function formatSrtTime(sec) {
  const totalMs = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(totalMs / 3600000);
  const m = Math.floor((totalMs % 3600000) / 60000);
  const s = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function saveSrtFile(cues, srtPath) {
  const content = cues
    .map((c, idx) => `${idx + 1}\n${formatSrtTime(c.start)} --> ${formatSrtTime(c.end)}\n${c.text}\n`)
    .join('\n');
  fs.writeFileSync(srtPath, '\uFEFF' + content, 'utf8');
}

async function generateVoice(text, voiceType, outFile, langCode = 'km') {
  const safeText = cleanLine(text).replace(/["'*#\[\]]/g, '');
  if (!safeText) throw new Error('អត្ថបទសម្រាប់បង្កើតសំឡេងទទេ');

  const voiceGroup = EDGE_VOICES[String(langCode || 'km').toLowerCase()] || EDGE_VOICES.km;
  const voiceName = voiceGroup[voiceType === 'male' ? 'male' : 'female'] || voiceGroup.female;

  const candidates = [
    ['edge-tts', ['--voice', voiceName, '--text', safeText, '--write-media', outFile]],
    ['python3', ['-m', 'edge_tts', '--voice', voiceName, '--text', safeText, '--write-media', outFile]]
  ];

  for (const [bin, args] of candidates) {
    try {
      await execFileAsync(bin, args, { timeout: 60000 });
      if (fs.existsSync(outFile) && fs.statSync(outFile).size > 200) return outFile;
    } catch (_) {}
  }

  throw new Error('មិនអាចបង្កើតសំឡេង TTS បានទេ សូមពិនិត្យ edge-tts');
}

module.exports = {
  EDGE_VOICES,
  cleanLine,
  parseJsonArray,
  formatSrtTime,
  saveSrtFile,
  generateVoice
};
    'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function escapeFilterText(input) {
  return String(input || '')
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/%/g, '\\%');
}

function buildVideoFilterArgs(inputVideo, dubAudio, options, outputDir, jobId, index) {
  const outName = `sovan_khmer_${jobId}_${index}.mp4`;
  const outPath = path.join(outputDir, outName);
  const title = String(options?.title || '').replace(/\s+/g, ' ').trim().slice(0, 100);
  const logoPath = options?.logoPath && fs.existsSync(options.logoPath) ? options.logoPath : null;
  const duration = Math.max(1, Number(options?.duration || 1));

  const args = ['-y', '-i', inputVideo, '-i', dubAudio];
  const drawTitle = title
    ? `drawtext=text='${escapeFilterText(title)}':fontcolor=white:fontsize=34:borderw=3:bordercolor=black:x=(w-text_w)/2:y=35`
    : '';

  if (logoPath) {
    args.push('-i', logoPath);
    const baseNode = drawTitle ? `[0:v]${drawTitle}[base]` : `[0:v]null[base]`;
    args.push(
      '-filter_complex',
      `${baseNode};[2:v]scale=150:-1[logo];[base][logo]overlay=x=20:y='(H-h)*mod(t,300)/300'[vout]`,
      '-map', '[vout]',
      '-map', '1:a'
    );
  } else {
    if (drawTitle) args.push('-vf', drawTitle);
    args.push('-map', '0:v', '-map', '1:a');
  }

  args.push(
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '23',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-t', String(duration),
    '-movflags', '+faststart',
    outPath
  );

  return { args, outName, outPath };
}

function createSeriesJob(files, body, jobsMap, runnerFn) {
  const jobId = `sv_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const options = {
    voiceType: body?.voiceType === 'male' ? 'male' : 'female',
    title: body?.title || '',
    logoPath: body?.logoPath || null
  };

  jobsMap.set(jobId, {
    status: 'processing',
    progress: 1,
    step: 'កំពុងចាប់ផ្តើមដំណើរការស៊េរីវីដេអូ...',
    createdAt: new Date().toISOString()
  });

  setImmediate(() => runnerFn(jobId, files, options, body?.apiKeys));
  return jobId;
}

module.exports = {
  escapeFilterText,
  buildVideoFilterArgs,
  createSeriesJob
};
         
