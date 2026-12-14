const X_POST = /^https:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/[^/]+\/(?:status|article)\/\d+/i;
const STALE_MS = 3 * 60 * 1000;
const OPTION_KEYS = ['images', 'frontMatter', 'autoDownload', 'folder'];

const el = (id) => document.getElementById(id);
let options = { ...XMD.DEFAULT_OPTIONS };
let result = null;
let lastJob = null;

// Keep the elapsed-time counter moving while a job runs.
setInterval(() => {
  if (isRunning(lastJob)) showRunning(lastJob);
}, 1000);

init();

async function init() {
  const stored = await chrome.storage.local.get('options');
  options = { ...XMD.DEFAULT_OPTIONS, ...stored.options };
  bindOptions();

  const paramUrl = new URLSearchParams(location.search).get('url');
  if (paramUrl) {
    document.body.classList.add('page');
    el('url').value = paramUrl;
  } else {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.url && X_POST.test(tab.url)) el('url').value = tab.url;
  }

  const { job, result: last } = await chrome.storage.session.get(['job', 'result']);
  render(job, last);

  // Opened from the context menu: start right away.
  if (paramUrl && !isRunning(job)) convert();

  el('form').addEventListener('submit', (e) => {
    e.preventDefault();
    convert();
  });
  el('download').addEventListener('click', downloadNow);
  el('copy').addEventListener('click', copyNow);

  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area !== 'session' || !(changes.job || changes.result)) return;
    const s = await chrome.storage.session.get(['job', 'result']);
    render(s.job, s.result);
  });
}

function bindOptions() {
  for (const key of OPTION_KEYS) {
    const input = el(`opt-${key}`);
    if (input.type === 'checkbox') input.checked = !!options[key];
    else input.value = options[key];
    input.addEventListener('change', () => {
      options[key] = input.type === 'checkbox' ? input.checked : input.value.trim();
      chrome.storage.local.set({ options });
      if (result) showPreview();
    });
  }
}

async function convert() {
  const url = el('url').value.trim();
  if (!url) {
    setStatus('Paste a link to an X article or post.', 'error');
    el('url').focus();
    return;
  }
  // Clear the stale job first so the UI doesn't show an old error.
  await chrome.storage.session.set({ job: { state: 'running', url, startedAt: Date.now() } });
  chrome.runtime.sendMessage({ type: 'convert', url, options });
}

function isRunning(job) {
  return job?.state === 'running' && Date.now() - (job.startedAt || 0) < STALE_MS;
}

function render(job, last) {
  lastJob = job || null;
  result = last || null;
  el('convert').disabled = isRunning(job);

  const debug = job?.state === 'error' && job.debug;
  el('copy-debug').hidden = !debug;
  el('copy-debug').onclick = debug
    ? async () => {
        const text = JSON.stringify({ url: job.url, error: job.error, ...debug }, null, 2);
        await navigator.clipboard.writeText(text);
        el('copy-debug').textContent = 'Copied';
        setTimeout(() => (el('copy-debug').textContent = 'Copy details for troubleshooting'), 1500);
      }
    : null;

  if (isRunning(job)) {
    showRunning(job);
  } else if (job?.state === 'error') {
    setStatus(job.error, 'error');
  } else if (job?.state === 'done' && job.savedAs) {
    setStatus(`Saved to Downloads/${job.savedAs}`, 'ok');
  } else if (job?.state === 'done' && job.downloadError) {
    setStatus(`Converted, but saving failed: ${job.downloadError}`, 'error');
  } else if (job?.state === 'done') {
    setStatus('Converted.', 'ok');
  } else {
    setStatus('');
  }

  el('result').hidden = !result;
  if (result) showPreview();
}

function showRunning(job) {
  const secs = Math.round((Date.now() - (job.startedAt || Date.now())) / 1000);
  setStatus(`${job.step || 'Converting…'}${secs >= 3 ? ` (${secs}s)` : ''}`, 'busy');
}

function showPreview() {
  const md = XMD.buildMarkdown(result, options);
  el('preview').value = md;
  el('r-title').textContent = result.title;

  const words = (result.markdown.match(/[\p{L}\p{N}]+/gu) || []).length;
  const kind = result.kind === 'thread' ? `thread · ${result.postCount} posts` : result.kind;
  const who = result.author?.handle ? `@${result.author.handle}` : '';
  el('r-sub').textContent = [who, kind, `${words.toLocaleString()} words`].filter(Boolean).join(' · ');
}

async function downloadNow() {
  try {
    const name = await XMD.download(result, options);
    setStatus(`Saved to Downloads/${name}`, 'ok');
  } catch (e) {
    setStatus(`Saving failed: ${e.message || e}`, 'error');
  }
}

async function copyNow() {
  await navigator.clipboard.writeText(el('preview').value);
  const btn = el('copy');
  btn.textContent = 'Copied';
  setTimeout(() => (btn.textContent = 'Copy'), 1500);
}

function setStatus(text, kind = '') {
  const s = el('status');
  s.hidden = !text;
  s.textContent = text;
  s.className = `status ${kind}`;
}
