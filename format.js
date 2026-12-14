// Shared by popup.js and background.js: turns an extraction result into a Markdown
// document and saves it as a .md file through chrome.downloads.
(function (root) {
  const DEFAULT_OPTIONS = {
    images: true,
    frontMatter: true,
    autoDownload: true,
    folder: 'X Articles',
  };

  function buildMarkdown(r, opts = {}) {
    const o = { ...DEFAULT_OPTIONS, ...opts };
    const parts = [];
    const handle = r.author?.handle || '';
    const name = r.author?.name || handle;

    if (o.frontMatter) {
      const fm = ['---', `title: ${q(r.title)}`];
      if (name) fm.push(`author: ${q(name)}`);
      if (handle) fm.push(`handle: ${q('@' + handle)}`);
      fm.push(`source: ${q(r.url)}`);
      fm.push(`type: ${r.kind}`);
      if (r.publishedAt) fm.push(`published: ${r.publishedAt}`);
      if (r.retrievedAt) fm.push(`retrieved: ${r.retrievedAt}`);
      fm.push('---');
      parts.push(fm.join('\n'));
    }

    parts.push(`# ${r.title}`);

    const byline = [];
    if (handle) byline.push(`By **${name}** ([@${handle}](https://x.com/${handle}))`);
    if (r.publishedAt) byline.push(formatDate(r.publishedAt));
    byline.push(`[View on X](${r.url})`);
    parts.push(byline.join(' · '));

    if (r.coverImage && o.images) parts.push(`![Cover image](${r.coverImage})`);
    if (r.markdown) parts.push(r.markdown);

    return parts.join('\n\n') + '\n';
  }

  function fileName(r) {
    const base = sanitize(r.title).slice(0, 80).replace(/[-. ]+$/, '');
    const id = (r.url.match(/\/(\d+)$/) || [])[1] || String(Date.now());
    const prefix = r.author?.handle ? `${r.author.handle} - ` : '';
    return `${prefix}${base || `x-${id}`}.md`;
  }

  function folderPath(folder) {
    return String(folder || '')
      .split(/[\\/]+/)
      .map(sanitize)
      .filter((s) => s && s !== '.' && s !== '..')
      .join('/');
  }

  async function download(r, opts = {}) {
    const o = { ...DEFAULT_OPTIONS, ...opts };
    const md = buildMarkdown(r, o);
    const folder = folderPath(o.folder);
    const filename = (folder ? `${folder}/` : '') + fileName(r);

    let url;
    let revoke = () => {};
    if (typeof URL.createObjectURL === 'function') {
      url = URL.createObjectURL(new Blob([md], { type: 'text/markdown;charset=utf-8' }));
      revoke = () => setTimeout(() => URL.revokeObjectURL(url), 60000);
    } else {
      // Service workers have no object URLs.
      url = `data:text/markdown;charset=utf-8,${encodeURIComponent(md)}`;
    }

    try {
      await chrome.downloads.download({ url, filename, conflictAction: 'uniquify', saveAs: !!o.saveAs });
    } finally {
      revoke();
    }
    return filename;
  }

  function sanitize(s) {
    return String(s || '')
      .normalize('NFC')
      .replace(/\p{Extended_Pictographic}|️|‍/gu, '')
      .replace(/[<>:"/\\|?*~\u0000-\u001f\u007f]/g, '')
      .replace(/…/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+/, '');
  }

  function formatDate(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  }

  function q(s) {
    return JSON.stringify(String(s ?? ''));
  }

  root.XMD = { DEFAULT_OPTIONS, buildMarkdown, fileName, download };
})(globalThis);
