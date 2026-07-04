// Shared controller/viewer for both the toolbar popup (default) and the
// detachable pop-out window (?mode=window). It never assumes recording state —
// it renders whatever the engine reports in chrome.storage.local, and polls
// chrome.storage.session for the live waveform/timer.

import { storeHandle, getHandle } from './idb.js';

const isWindow = new URLSearchParams(location.search).get('mode') === 'window';

const $ = (id) => document.getElementById(id);
const recordBtn    = $('recordBtn');
const nameInput    = $('nameInput');
const pauseBtn     = $('pauseBtn');
const autoPauseBtn = $('autoPauseBtn');
const muteBtn      = $('muteBtn');
const popoutBtn    = $('popoutBtn');
const dot          = $('dot');
const statusText   = $('statusText');
const recInfo      = $('recInfo');
const errorEl      = $('error');
const waveform     = $('waveform');

const bars = Array.from({ length: 10 }, () => {
  const b = document.createElement('div');
  b.className = 'wave-bar';
  waveform.appendChild(b);
  return b;
});

if (isWindow) {
  popoutBtn.style.display = 'none';
  document.body.classList.add('window-mode');
}

// Version comes from the manifest — single source of truth, no hardcoding here.
$('version').textContent = 'v' + chrome.runtime.getManifest().version;

let status = 'idle';
let autoPauseEnabled = false;
let muteEnabled = false;
let tabTitle = '';
let pollId = null;

init();

async function init() {
  const s = await chrome.storage.local.get(['status', 'tabTitle', 'autoPause', 'muted', 'error']);
  render(s);
  // Stay in sync with the engine and the other view.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.status || changes.error || changes.tabTitle || changes.autoPause || changes.muted) {
      chrome.storage.local.get(['status', 'tabTitle', 'autoPause', 'muted', 'error']).then(render);
    }
  });
}

// ── Rendering ────────────────────────────────────────────────────────────────

function render(s = {}) {
  status            = s.status || 'idle';
  autoPauseEnabled  = !!s.autoPause;
  muteEnabled       = !!s.muted;
  if (s.tabTitle != null) tabTitle = s.tabTitle;

  const active     = status === 'recording' || status === 'paused';
  const paused     = status === 'paused';
  const converting = status === 'converting';

  errorEl.style.display = (status === 'error' && s.error) ? 'block' : 'none';
  if (status === 'error' && s.error) errorEl.textContent = s.error;

  recordBtn.textContent = active ? 'Stop & Save' : (converting ? 'Converting…' : 'Start Recording');
  recordBtn.classList.toggle('recording', active);
  recordBtn.disabled = converting; // block starting a new recording mid-encode

  // The name is chosen before starting; hide the field while a session is live.
  nameInput.style.display = (active || converting) ? 'none' : 'block';

  pauseBtn.style.display     = active ? 'block' : 'none';
  autoPauseBtn.style.display = active ? 'block' : 'none';
  muteBtn.style.display      = active ? 'block' : 'none';
  pauseBtn.textContent       = paused ? 'Resume' : 'Pause';

  autoPauseBtn.textContent = 'Auto-pause: ' + (autoPauseEnabled ? 'On' : 'Off');
  autoPauseBtn.classList.toggle('active', autoPauseEnabled);

  muteBtn.textContent = 'Mute playback: ' + (muteEnabled ? 'On' : 'Off');
  muteBtn.classList.toggle('active', muteEnabled);

  if (status === 'recording')       { dot.className = 'dot pulse';  statusText.textContent = 'Recording…'; }
  else if (status === 'paused')     { dot.className = 'dot paused'; statusText.textContent = 'Paused'; }
  else if (status === 'converting') { dot.className = 'dot paused'; statusText.textContent = 'Converting to M4A…'; }
  else if (status === 'error')      { dot.className = 'dot error';  statusText.textContent = 'Error'; }
  else                              { dot.className = 'dot';        statusText.textContent = 'Ready'; }

  if (active) {
    waveform.classList.add('active');
    waveform.classList.toggle('paused', paused);
    recInfo.style.display = 'block';
    startPoll();
  } else {
    waveform.classList.remove('active', 'paused');
    bars.forEach(b => { b.style.height = '2px'; });
    recInfo.style.display = 'none';
    recInfo.textContent = '';
    stopPoll();
  }
}

function startPoll() {
  if (pollId) return;
  pollId = setInterval(async () => {
    const s = await chrome.storage.session.get(['waveform', 'elapsedMs']);
    if (s.waveform) {
      s.waveform.forEach((v, i) => {
        if (bars[i]) bars[i].style.height = Math.max(2, Math.round((v || 0) * 26)) + 'px';
      });
    }
    const head = tabTitle ? `Recording: ${tabTitle}` : 'Recording';
    recInfo.textContent = `${head}  ·  ${fmtTime(s.elapsedMs || 0)}`;
  }, 100);
}

function stopPoll() { clearInterval(pollId); pollId = null; }

// ── Commands ─────────────────────────────────────────────────────────────────

recordBtn.addEventListener('click', async () => {
  if (status === 'recording' || status === 'paused') {
    // Stopping never asks anything — the engine finalizes the WebM and the
    // .m4a copy is downloaded automatically under the name chosen at start.
    recordBtn.disabled = true;
    // Ensure we still hold write permission for the final commit (gesture present).
    await ensureWritePermission();
    await send('stop', { m4a: true });
    return;
  }

  // The name typed here prefills the save dialog. A regular FILE picker is used
  // (not a directory picker — Chrome blocks selecting the Downloads folder
  // itself, so a directory-based flow can't save there). The .m4a copy needs no
  // location: it is downloaded automatically to the browser's Downloads folder
  // under the same base name when the recording ends.
  const base = sanitizeName(nameInput.value) || `recording_${fileStamp()}`;

  let handle;
  try {
    handle = await window.showSaveFilePicker({
      suggestedName: `${base}.webm`,
      types: [{ description: 'WebM Audio', accept: { 'audio/webm': ['.webm'] } }]
    });
  } catch {
    return; // user cancelled the picker
  }

  // Ensure readwrite permission while we still have the user's click gesture.
  try {
    if (handle.queryPermission &&
        (await handle.queryPermission({ mode: 'readwrite' })) !== 'granted') {
      if (handle.requestPermission &&
          (await handle.requestPermission({ mode: 'readwrite' })) !== 'granted') {
        return showError('Write permission was denied.');
      }
    }
  } catch { /* some Chrome builds lack these on extension pages — proceed */ }

  const tab = await getTargetTab();
  if (!tab) return showError('Could not find a tab to record. Focus the tab first.');

  await storeHandle(handle);
  // The user may have renamed the file in the dialog — the .m4a follows the
  // FINAL name, so both files share a base name wherever they end up.
  const m4aName = (sanitizeName(handle.name) || base) + '.m4a';
  await send('start', { tabId: tab.id, tabTitle: tab.title || '', m4aName });
});

pauseBtn.addEventListener('click', async () => {
  if (status === 'paused') {
    // This click is a user gesture — use it to re-request write permission for
    // the long-lived file handle. Long pauses can cause the permission grant
    // to require activation again before createWritable succeeds in offscreen.
    await ensureWritePermission();
  }
  send(status === 'paused' ? 'resume' : 'pause');
});
autoPauseBtn.addEventListener('click', () => send('setAutoPause', { enabled: !autoPauseEnabled }));
muteBtn.addEventListener('click', () => send('setMute', { muted: !muteEnabled }));
popoutBtn.addEventListener('click', () => send('popOut'));

// In the popup, the active tab of the current window is the target. In the
// pop-out window (its own popup-type window), fall back to the last focused
// normal browser window's active tab.
async function getTargetTab() {
  if (!isWindow) {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab;
  }
  const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'], populate: true });
  return win?.tabs?.find(t => t.active);
}

function send(cmd, extra = {}) {
  return chrome.runtime.sendMessage({ cmd, ...extra }).catch(() => {});
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function showError(msg) {
  errorEl.textContent = msg;
  errorEl.style.display = 'block';
}

// Load the stored handle (if any) and use the current click's transient activation
// to call requestPermission(). This keeps the permission 'granted' so that the
// offscreen document's background createWritable calls (every ~10s) do not hit
// the "User activation is required" error after long idle/pauses. Only the .webm
// needs this — the .m4a goes through chrome.downloads, no file handle involved.
async function ensureWritePermission() {
  try {
    const handle = await getHandle();
    if (!handle || !handle.queryPermission) return;
    let perm = await handle.queryPermission({ mode: 'readwrite' });
    if (perm !== 'granted' && handle.requestPermission) {
      perm = await handle.requestPermission({ mode: 'readwrite' });
      if (perm !== 'granted') {
        showError('Write permission was not granted. The file may not save correctly.');
      }
    }
  } catch {
    // Non-fatal: the next write will surface a clear error if it fails.
  }
}

function fmtTime(ms) {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const p = (n) => String(n).padStart(2, '0');
  return `${p(h)}:${p(m)}:${p(s)}`;
}

function fileStamp() {
  return new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
}

// Make the typed name safe as a file basename: strip an extension the user may
// have typed, characters Windows/macOS forbid, and trailing dots/spaces.
function sanitizeName(raw) {
  return (raw || '')
    .replace(/\.(webm|m4a)$/i, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[. ]+$/, '')
    .trim();
}
