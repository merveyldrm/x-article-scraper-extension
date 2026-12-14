// Service worker: opens the X link in a tab, injects the extractor, and stores
// the result in chrome.storage.session so the popup can show it even if it was
// closed while the conversion was running.

importScripts('format.js');

const X_HOST = /^(?:www\.|mobile\.)?(?:x|twitter)\.com$/i;
const LOAD_TIMEOUT_MS = 15000;
const JOB_DEADLINE_MS = 120000;

let running = false;
let currentJob = null;

// ---------------------------------------------------------------- messages

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'convert') return;
  startJob(msg.url, msg.options || {});
  sendResponse({ accepted: true });
});

// ---------------------------------------------------------------- context menu

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    const patterns = [
      'https://x.com/*/status/*',
      'https://x.com/*/article/*',
      'https://twitter.com/*/status/*',
      'https://twitter.com/*/article/*',
    ];
    chrome.contextMenus.create({
      id: 'xmd-link',
      title: 'Convert linked X post/article to Markdown',
      contexts: ['link'],
      targetUrlPatterns: patterns,
    });
    chrome.contextMenus.create({
      id: 'xmd-page',
      title: 'Convert this X post/article to Markdown',
      contexts: ['page'],
      documentUrlPatterns: patterns,
    });
  });
});

chrome.contextMenus.onClicked.addListener((info) => {
  const url = info.menuItemId === 'xmd-link' ? info.linkUrl : info.pageUrl;
  if (!url) return;
  chrome.tabs.create({ url: chrome.runtime.getURL(`popup.html?url=${encodeURIComponent(url)}`) });
});

// ---------------------------------------------------------------- job runner

async function startJob(rawUrl, options) {
  if (running) return;

  let url;
  try {
    url = normalizeUrl(rawUrl);
  } catch (e) {
    await chrome.storage.session.set({ job: { state: 'error', url: rawUrl, error: e.message } });
    return;
  }

  running = true;
  currentJob = { state: 'running', url, startedAt: Date.now(), step: 'Opening the page…' };
  await chrome.storage.session.set({ job: currentJob });
  setBadge('…', '#1d9bf0');

  // Chrome stops an idle service worker after ~30 s, even mid-await. Any extension API
  // call resets that timer, so make a cheap one while the job runs.
  const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(), 20000);

  try {
    const result = await withDeadline(convertUrl(url, options), JOB_DEADLINE_MS);
    const job = { state: 'done', url };
    if (options.autoDownload !== false) {
      try {
        job.savedAs = await XMD.download(result, options);
      } catch (e) {
        job.downloadError = e.message || String(e);
      }
    }
    await chrome.storage.session.set({ result, job });
    setBadge('✓', '#00ba7c');
  } catch (e) {
    await chrome.storage.session.set({
      job: { state: 'error', url, error: e.message || String(e), debug: e.debug || null },
    });
    setBadge('!', '#f4212e');
  } finally {
    clearInterval(keepAlive);
    running = false;
    currentJob = null;
    setTimeout(() => setBadge(''), 4000);
  }
}

// Progress text the popup shows while a job runs.
function setStep(step) {
  if (!currentJob) return;
  currentJob = { ...currentJob, step };
  chrome.storage.session.set({ job: currentJob });
}

function withDeadline(promise, ms) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Gave up after 2 minutes. Open the post in a tab, then try again.')), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function setBadge(text, color) {
  chrome.action.setBadgeText({ text });
  if (color) chrome.action.setBadgeBackgroundColor({ color });
}

// ---------------------------------------------------------------- conversion

async function convertUrl(url, options, depth = 0) {
  const existing = await findOpenTab(url);
  let tabId;
  let created = false;

  if (existing) {
    tabId = existing.id;
  } else {
    const tab = await chrome.tabs.create({ url, active: false });
    tabId = tab.id;
    created = true;
  }

  try {
    setStep(existing ? 'Reading the open tab…' : 'Loading the page in a background tab…');
    await waitForTabLoad(tabId);
    setStep('Waiting for X to show the post…');
    const extractOpts = { images: options.images !== false, allowRedirect: depth === 0 };
    // A tab X loaded in the background often stays blank, so don't wait long before showing it.
    let res = await runExtractor(tabId, { ...extractOpts, timeoutMs: created ? 8000 : 20000 });

    if (res?.code === 'timeout' && created) {
      setStep('X needs the tab in front: switching to it…');
      const [prev] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      await chrome.tabs.update(tabId, { active: true });
      res = await runExtractor(tabId, { ...extractOpts, timeoutMs: 20000 });
      if (prev?.id && prev.id !== tabId) chrome.tabs.update(prev.id, { active: true }).catch(() => {});
    }

    if (!res) throw new Error('Could not read the page.');
    if (!res.ok) throw Object.assign(new Error(res.error || 'Could not read the page.'), { debug: res.debug });

    if (res.redirect && depth === 0) {
      setStep('Opening the article…');
      return convertUrl(normalizeUrl(res.redirect), options, depth + 1);
    }

    return { ...res, retrievedAt: new Date().toISOString() };
  } finally {
    if (created) chrome.tabs.remove(tabId).catch(() => {});
  }
}

async function runExtractor(tabId, options) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['extractor.js'] });
      const [frame] = await chrome.scripting.executeScript({
        target: { tabId },
        func: (o) => globalThis.__xmd.extract(o),
        args: [options],
      });
      return frame?.result;
    } catch (e) {
      lastError = e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw new Error(`Could not access the X page (${lastError?.message || 'unknown error'}).`);
}

// ---------------------------------------------------------------- tabs

async function findOpenTab(url) {
  const tabs = await chrome.tabs.query({
    url: ['https://x.com/*', 'https://twitter.com/*', 'https://mobile.twitter.com/*'],
  });
  return tabs.find((t) => {
    try {
      return normalizeUrl(t.url) === url;
    } catch {
      return false;
    }
  });
}

function waitForTabLoad(tabId) {
  return new Promise((resolve, reject) => {
    const done = (fn, arg) => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      fn(arg);
    };
    const isReady = (tab) => tab.status === 'complete' && /^https:\/\/(?:x|twitter)\.com\//.test(tab.url || '');
    const listener = (id, _info, tab) => {
      if (id === tabId && isReady(tab)) done(resolve);
    };
    // X sometimes never reports "complete"; the extractor waits for content on its own.
    const timer = setTimeout(() => {
      chrome.tabs
        .get(tabId)
        .then((tab) => (/^https:\/\/(?:x|twitter)\.com\//.test(tab.url || tab.pendingUrl || '') ? done(resolve) : done(reject, new Error('Timed out loading the page.'))))
        .catch((e) => done(reject, e));
    }, LOAD_TIMEOUT_MS);

    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs
      .get(tabId)
      .then((tab) => isReady(tab) && done(resolve))
      .catch((e) => done(reject, e));
  });
}

// ---------------------------------------------------------------- urls

function normalizeUrl(input) {
  let s = String(input || '').trim();
  if (!s) throw new Error('Paste a link to an X article or post.');
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;

  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error("That doesn't look like a valid link.");
  }
  if (!X_HOST.test(u.hostname)) throw new Error('Only x.com / twitter.com links are supported.');

  const m = u.pathname.match(/^(\/[^/]+\/(?:status|article)\/\d+)/);
  if (!m) throw new Error('The link should point to an article (…/article/…) or a post (…/status/…).');

  return `https://x.com${m[1]}`;
}
