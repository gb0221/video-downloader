const { app, BrowserWindow, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

let mainWindow;
let serverInstance;
let tmpWrapperDir;

// Create a temp "node" script that runs Electron in Node mode.
// yt-dlp calls `node <script>` for JS challenge solving — this tricks it
// into using the Electron binary (which IS Node.js) instead.
function setupNodeWrapper() {
  tmpWrapperDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vd-node-'));
  const wrapperPath = path.join(tmpWrapperDir, 'node');
  fs.writeFileSync(
    wrapperPath,
    `#!/bin/bash\nELECTRON_RUN_AS_NODE=1 "${process.execPath}" "$@"\n`
  );
  fs.chmodSync(wrapperPath, '755');
  process.env.PATH = tmpWrapperDir + ':' + (process.env.PATH || '');
}

// Resolve paths inside app.asar.unpacked when packaged, or __dirname in dev.
function getUnpackedPath(...parts) {
  if (app.isPackaged) {
    const unpacked = app.getAppPath().replace('app.asar', 'app.asar.unpacked');
    return path.join(unpacked, ...parts);
  }
  return path.join(__dirname, ...parts);
}

function startServer() {
  const ytDlpPath = getUnpackedPath('bin', 'yt-dlp');
  if (!fs.existsSync(ytDlpPath)) {
    dialog.showErrorBox(
      'yt-dlp not found',
      `Bundled yt-dlp binary missing at:\n${ytDlpPath}`
    );
    app.quit();
    return;
  }

  // Tell server.js which yt-dlp binary to use
  process.env.YTDLP_PATH = ytDlpPath;

  // Tell ffmpeg-static to use the unpacked binary instead of the asar path
  const ffmpegPath = getUnpackedPath('node_modules', 'ffmpeg-static', 'ffmpeg');
  if (fs.existsSync(ffmpegPath)) {
    process.env.FFMPEG_BIN = ffmpegPath;
  }

  try {
    serverInstance = require('./server');
  } catch (err) {
    dialog.showErrorBox('Server failed to start', err.message);
    app.quit();
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 780,
    height: 720,
    minWidth: 600,
    minHeight: 500,
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#0f0f0f',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.loadURL('http://localhost:3000');
  mainWindow.on('closed', () => { mainWindow = null; });
}

app.whenReady().then(() => {
  setupNodeWrapper();
  startServer();
  setTimeout(createWindow, 400);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (!mainWindow) createWindow();
});

app.on('before-quit', () => {
  if (serverInstance && serverInstance.close) serverInstance.close();
  // Clean up the temp node wrapper directory
  if (tmpWrapperDir) {
    try { fs.rmSync(tmpWrapperDir, { recursive: true }); } catch {}
  }
});
