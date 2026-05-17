const express = require('express');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const FFMPEG = process.env.FFMPEG_BIN || require('ffmpeg-static');
const COOKIES = ['--cookies-from-browser', 'chrome'];
const FFMPEG_ARGS = ['--ffmpeg-location', FFMPEG];
const JS_ARGS = ['--js-runtimes', 'node', '--remote-components', 'ejs:npm'];

function findYtDlp() {
  if (process.env.YTDLP_PATH && fs.existsSync(process.env.YTDLP_PATH)) {
    return process.env.YTDLP_PATH;
  }
  const { execSync } = require('child_process');
  const candidates = [
    '/Users/' + os.userInfo().username + '/Library/Python/3.14/bin/yt-dlp',
    '/Users/' + os.userInfo().username + '/Library/Python/3.13/bin/yt-dlp',
    '/Users/' + os.userInfo().username + '/Library/Python/3.12/bin/yt-dlp',
    '/Users/' + os.userInfo().username + '/Library/Python/3.11/bin/yt-dlp',
    '/Users/' + os.userInfo().username + '/Library/Python/3.10/bin/yt-dlp',
    '/opt/homebrew/bin/yt-dlp',
    '/usr/local/bin/yt-dlp',
    '/usr/bin/yt-dlp',
  ];
  try {
    const found = execSync('which yt-dlp 2>/dev/null').toString().trim();
    if (found) return found;
  } catch {}
  return candidates.find(p => fs.existsSync(p)) || 'yt-dlp';
}

const YT_DLP = findYtDlp();
console.log('Using yt-dlp:', YT_DLP);
console.log('Using ffmpeg:', FFMPEG);

// ─── Jobs store ───────────────────────────────────────────────────────────────
// jobId -> { status, progress, phase, filePath, error, clients }
const jobs = new Map();

function notifyClients(jobId, update) {
  const job = jobs.get(jobId);
  if (!job) return;
  Object.assign(job, update);
  const msg = `data: ${JSON.stringify(update)}\n\n`;
  for (const client of [...job.clients]) {
    client.write(msg);
    if (update.status === 'ready' || update.status === 'error') {
      client.end();
    }
  }
}

function getSource(url) {
  try {
    const hostname = new URL(url).hostname.replace('www.', '');
    if (hostname.includes('youtube') || hostname.includes('youtu.be')) return 'YouTube';
    if (hostname.includes('instagram')) return 'Instagram';
    if (hostname.includes('twitter') || hostname.includes('x.com')) return 'Twitter';
    if (hostname.includes('tiktok')) return 'TikTok';
    const name = hostname.split('.')[0];
    return name.charAt(0).toUpperCase() + name.slice(1);
  } catch { return 'Video'; }
}

function getDateStr() {
  const d = new Date();
  const day   = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const year  = d.getFullYear();
  return `${day}-${month}-${year}`; // Australian format DD-MM-YYYY
}

function parseTimeSecs(str) {
  const p = str.split(':');
  return parseFloat(p[0]) * 3600 + parseFloat(p[1]) * 60 + parseFloat(p[2]);
}

// Sanitize a filename so macOS save dialogs accept it.
// Keeps the "Source_DD-MM-YYYY_" prefix intact and limits the title to 30 chars.
// Korean chars are 3 bytes each, so 30 chars = up to 90 bytes — well within limits.
function sanitizeFilename(filename) {
  const ext  = path.extname(filename);
  let   base = path.basename(filename, ext)
    .replace(/[/\\:*?"<>|]/g, '-')   // swap chars invalid on macOS
    .replace(/-{2,}/g, '-')          // collapse runs of dashes
    .trim();

  // Isolate prefix ("Source_DD-MM-YYYY_") from the title portion
  const prefixMatch = base.match(/^([^_]+_\d{2}-\d{2}-\d{4}_)/);
  if (prefixMatch) {
    const prefix = prefixMatch[1];
    let   title  = base.slice(prefix.length);
    if (title.length > 30) title = title.slice(0, 30).trim();
    base = prefix + title;
  } else {
    // Fallback for unexpected formats
    if (base.length > 50) base = base.slice(0, 50).trim();
  }

  return base + ext;
}

// ─── Formats ──────────────────────────────────────────────────────────────────
app.post('/api/formats', (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: 'URL is required' });

  const args = [...COOKIES, ...FFMPEG_ARGS, ...JS_ARGS, '--dump-json', '--no-playlist', url];
  const proc = spawn(YT_DLP, args);

  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', d => stdout += d);
  proc.stderr.on('data', d => stderr += d);

  proc.on('close', code => {
    if (code !== 0) {
      return res.status(500).json({ error: stderr.trim() || 'Failed to fetch video info' });
    }
    try {
      const info = JSON.parse(stdout);
      const heightSet = new Set();
      for (const f of (info.formats || [])) {
        if (f.vcodec && f.vcodec !== 'none' && f.height) heightSet.add(f.height);
      }
      const qualities = Array.from(heightSet)
        .sort((a, b) => b - a)
        .map(h => ({ height: h, label: `${h}p` }));
      res.json({ title: info.title, thumbnail: info.thumbnail, duration: info.duration, uploader: info.uploader, qualities });
    } catch {
      res.status(500).json({ error: 'Failed to parse video info' });
    }
  });
});

// ─── Start download job ───────────────────────────────────────────────────────
app.post('/api/start-download', (req, res) => {
  const { url, height, audio_only } = req.body;
  if (!url) return res.status(400).json({ error: 'URL is required' });

  const jobId = Date.now().toString(36) + Math.random().toString(36).slice(2);
  jobs.set(jobId, { status: 'downloading', progress: 0, phase: 'Starting…', filePath: null, error: null, clients: [] });

  res.json({ jobId });
  runDownload(jobId, url, height, audio_only);
});

// ─── SSE progress stream ──────────────────────────────────────────────────────
app.get('/api/progress/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).end();

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  // Send current state immediately
  res.write(`data: ${JSON.stringify({ status: job.status, progress: job.progress, phase: job.phase })}\n\n`);

  if (job.status === 'ready' || job.status === 'error') { res.end(); return; }

  job.clients.push(res);
  req.on('close', () => {
    const j = jobs.get(req.params.jobId);
    if (j) j.clients = j.clients.filter(c => c !== res);
  });
});

// ─── Serve completed file ─────────────────────────────────────────────────────
app.get('/api/file/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (job.status !== 'ready') return res.status(400).json({ error: 'File not ready' });

  const { filePath } = job;
  if (!filePath || !fs.existsSync(filePath)) {
    jobs.delete(req.params.jobId);
    return res.status(404).json({ error: 'File not found' });
  }

  jobs.delete(req.params.jobId);

  // Use stored clean filename (set before any temp conversion suffix was added)
  const filename = job.filename || path.basename(filePath);
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.setHeader('Content-Type', 'application/octet-stream');

  const stream = fs.createReadStream(filePath);
  stream.pipe(res);
  stream.on('close', () => fs.unlink(filePath, () => {}));
});

// ─── Download runner ──────────────────────────────────────────────────────────
function runDownload(jobId, url, height, audio_only) {
  const tmpDir = os.tmpdir();
  const source = getSource(url);
  const date = getDateStr();
  const outputTemplate = path.join(tmpDir, `${source}_${date}_%(title)s.%(ext)s`);

  let args;
  if (audio_only) {
    args = [
      ...COOKIES, ...FFMPEG_ARGS, ...JS_ARGS,
      '--no-playlist',
      '-f', 'bestaudio/best',
      '-x', '--audio-format', 'mp3',
      '-o', outputTemplate,
      '--print', 'after_move:filepath',
      url,
    ];
  } else {
    const formatArg = height
      ? `bestvideo[height<=${height}]+bestaudio/best[height<=${height}]`
      : 'bestvideo+bestaudio/best';
    args = [
      ...COOKIES, ...FFMPEG_ARGS, ...JS_ARGS,
      '--no-playlist',
      '-f', formatArg,
      '-S', 'vcodec:h264,acodec:aac',
      '--merge-output-format', 'mp4',
      '-o', outputTemplate,
      '--print', 'after_move:filepath',
      url,
    ];
  }

  const proc = spawn(YT_DLP, args);
  let stderr = '';
  let filePath = '';

  proc.stdout.on('data', d => { filePath += d.toString(); });
  proc.stderr.on('data', d => {
    const text = d.toString();
    stderr += text;
    for (const line of text.split('\n')) {
      // Progress: [download]  45.2% of 50.00MiB at 2.00MiB/s ETA 00:15
      const dlMatch = line.match(/\[download\]\s+(\d+\.?\d*)%\s+of\s+([\S]+)\s+at\s+([\S]+)/);
      if (dlMatch) {
        notifyClients(jobId, {
          status: 'downloading',
          progress: Math.round(parseFloat(dlMatch[1])),
          phase: `Downloading  ${dlMatch[2]} at ${dlMatch[3]}`,
        });
      } else if (line.includes('[Merger]') || line.includes('Merging formats')) {
        notifyClients(jobId, { status: 'downloading', progress: 100, phase: 'Merging streams…' });
      }
    }
  });

  proc.on('close', code => {
    filePath = filePath.trim();
    if (code !== 0 || !filePath || !fs.existsSync(filePath)) {
      notifyClients(jobId, { status: 'error', error: stderr.trim() || 'Download failed' });
      return;
    }

    // Capture and sanitize the filename BEFORE any temp conversion suffix is added
    const cleanFilename = sanitizeFilename(path.basename(filePath));

    if (audio_only) {
      const job = jobs.get(jobId);
      job.filePath = filePath;
      job.filename = cleanFilename;
      notifyClients(jobId, { status: 'ready', progress: 100, phase: 'Done!', filename: cleanFilename });
      scheduleCleanup(jobId, filePath);
      return;
    }

    // Probe codecs — only re-encode what actually needs fixing for QuickTime
    probeCodecs(filePath, (vcodec, acodec) => {
      const needsVideo = !vcodec.includes('h264');
      const needsAudio = !acodec.includes('aac');

      if (!needsVideo && !needsAudio) {
        // Already h264 + aac — serve directly, no conversion needed
        const job = jobs.get(jobId);
        job.filePath = filePath;
        job.filename = cleanFilename;
        notifyClients(jobId, { status: 'ready', progress: 100, phase: 'Done!', filename: cleanFilename });
        scheduleCleanup(jobId, filePath);
        return;
      }

      notifyClients(jobId, { status: 'downloading', progress: 0, phase: 'Converting for compatibility…' });

      const ext = path.extname(filePath);
      const convertedPath = path.join(os.tmpdir(), `vd_${jobId}${ext}`);

      // Only re-encode the streams that need it; copy the rest (much faster)
      const videoArgs = needsVideo
        ? ['-c:v', 'libx264', '-profile:v', 'high', '-level', '4.0', '-pix_fmt', 'yuv420p']
        : ['-c:v', 'copy'];
      const audioArgs = needsAudio ? ['-c:a', 'aac'] : ['-c:a', 'copy'];

      const ffProc = spawn(FFMPEG, [
        '-i', filePath,
        ...videoArgs,
        ...audioArgs,
        '-movflags', '+faststart',
        '-y', convertedPath,
      ]);

      let ffDuration = 0;
      ffProc.stderr.on('data', d => {
        const text = d.toString();
        const durMatch = text.match(/Duration:\s*(\d+:\d+:\d+\.?\d*)/);
        if (durMatch && !ffDuration) ffDuration = parseTimeSecs(durMatch[1]);
        const timeMatch = text.match(/time=(\d+:\d+:\d+\.?\d*)/);
        if (timeMatch && ffDuration > 0) {
          const pct = Math.min(99, Math.round((parseTimeSecs(timeMatch[1]) / ffDuration) * 100));
          notifyClients(jobId, { status: 'downloading', progress: pct, phase: 'Converting for compatibility…' });
        }
      });

      ffProc.on('close', ffCode => {
        fs.unlink(filePath, () => {});
        if (ffCode !== 0 || !fs.existsSync(convertedPath)) {
          notifyClients(jobId, { status: 'error', error: 'Conversion failed' });
          return;
        }
        const job = jobs.get(jobId);
        job.filePath = convertedPath;
        job.filename = cleanFilename;
        notifyClients(jobId, { status: 'ready', progress: 100, phase: 'Done!', filename: cleanFilename });
        scheduleCleanup(jobId, convertedPath);
      });
    });
  });
}

// Run ffmpeg -i to read codec info from a file (ffmpeg writes it to stderr)
function probeCodecs(filePath, callback) {
  const proc = spawn(FFMPEG, ['-i', filePath]);
  let info = '';
  proc.stderr.on('data', d => { info += d.toString(); });
  proc.on('close', () => {
    const vMatch = info.match(/Video:\s*(\w+)/);
    const aMatch = info.match(/Audio:\s*(\w+)/);
    callback(
      vMatch ? vMatch[1].toLowerCase() : '',
      aMatch ? aMatch[1].toLowerCase() : ''
    );
  });
}

function scheduleCleanup(jobId, filePath) {
  setTimeout(() => {
    const j = jobs.get(jobId);
    if (j) { fs.unlink(j.filePath || filePath, () => {}); jobs.delete(jobId); }
  }, 10 * 60 * 1000); // clean up after 10 min if never fetched
}

const PORT = 3000;
const server = app.listen(PORT, () => {
  console.log(`Video Downloader running at http://localhost:${PORT}`);
});

module.exports = server;
