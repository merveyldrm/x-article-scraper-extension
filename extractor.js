// Injected into an x.com tab by background.js. Defines globalThis.__xmd.extract(options),
// which waits for X to render the article or post and returns it as Markdown plus metadata.
//
// It understands two versions of X's markup:
//  - the current interface (late 2026): semantic HTML, data-article-part on articles, no data-testid
//  - the older interface: data-testid labels and a Draft.js article body
(() => {
  // No "already injected" guard on purpose: a tab keeps code injected by an earlier version
  // of the extension (even after it is reloaded), and that stale code must be replaced.

  const SEL = {
    articleBody:
      '[data-article-part="body"], [data-testid="twitterArticleRichTextView"], [data-testid="longformRichTextComponent"]',
    articleView: '[data-testid="twitterArticleReadView"]',
    articleTitle: '[data-article-part="title"], [data-testid="twitter-article-title"]',
    articleCover: '[data-article-part="cover"]',
    post: 'article[data-testid="tweet"], main article',
    postText: '[data-testid="tweetText"], div[lang]',
    oldUserName: '[data-testid="User-Name"]',
    oldVideo: '[data-testid="videoPlayer"], [data-testid="videoComponent"]',
    oldCard: '[data-testid="card.wrapper"]',
    oldShowMore: '[data-testid="tweet-text-show-more-link"]',
    quote: 'div[role="link"], article',
  };

  const MSG = {
    timeout:
      "X didn't show the content in time. Make sure you're logged in to x.com in this browser, then try again.",
    missing: "This post or article isn't available (it may be deleted, private, or restricted).",
    login:
      "You're not logged in to X in this browser. Log in at x.com (X only shows Articles to logged-in readers), then try again.",
  };

  const MAX_THREAD_STEPS = 20;
  const TWITTER_EPOCH = 1288834974657;
  const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'button', 'input', 'textarea', 'select', 'form']);
  const BLOCK_TAGS = new Set([
    'div', 'p', 'section', 'article', 'header', 'footer', 'main', 'aside', 'figure', 'figcaption',
    'nav', 'table', 'tr', 'dl', 'dt', 'dd', 'details', 'summary',
  ]);
  const HEADER_CLASSES = { 'longform-header-one': 1, 'longform-header-two': 2, 'longform-header-three': 3 };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const fail = (error, code) => ({ ok: false, error, code, debug: debugInfo() });

  // ================================================================ entry point

  async function extract(options = {}) {
    const opts = {
      images: options.images !== false,
      allowRedirect: options.allowRedirect !== false,
      timeoutMs: options.timeoutMs || 20000,
    };
    const statusId = (location.pathname.match(/\/status\/(\d+)/) || [])[1] || null;

    try {
      const found = await waitFor((elapsed) => detect(statusId, elapsed), opts.timeoutMs);
      if (!found) return loggedOut() ? fail(MSG.login, 'login') : fail(MSG.timeout, 'timeout');
      if (found.error) return fail(found.error, found.code);
      if (found.kind === 'article') return await extractArticle(found.body, opts);
      if (found.kind === 'redirect' && opts.allowRedirect) return { ok: true, redirect: found.url };

      // A post page can render an article inline a moment after the post itself.
      await sleep(800);
      const body = findArticleBody();
      if (body) return await extractArticle(body, opts);
      return await extractThread(statusId, opts);
    } catch (e) {
      return fail(`Could not convert the page: ${e?.message || e}`, 'error');
    }
  }

  async function waitFor(check, timeoutMs) {
    const start = Date.now();
    for (;;) {
      const elapsed = Date.now() - start;
      const res = check(elapsed);
      if (res) return res;
      if (elapsed > timeoutMs) return null;
      await sleep(250);
    }
  }

  function detect(statusId, elapsed) {
    if (/^\/(?:i\/flow\/login|login)\b/.test(location.pathname)) return { error: MSG.login, code: 'login' };

    const body = findArticleBody();
    if (body) return { kind: 'article', body };

    if (statusId) {
      const focal = findFocalPost(statusId);
      if (focal && readAuthor(focal)) {
        const link = $$('a[href*="/article/"]', focal).find((a) => /\/article\/\d+/.test(a.pathname));
        if (link) return { kind: 'redirect', url: link.href };
        return { kind: 'thread' };
      }
    }

    // Give X a few seconds before trusting an error message: placeholders flash while loading.
    if (elapsed > 4000 && pageMissing()) return { error: MSG.missing, code: 'missing' };
    return null;
  }

  function findArticleBody() {
    const body = $(SEL.articleBody);
    if (body && body.textContent.trim()) return body;
    const view = $(SEL.articleView);
    if (view && view.textContent.trim().length > 300) return view;
    return null;
  }

  function loggedOut() {
    const signedIn =
      '[data-testid="SideNav_AccountSwitcher_Button"], [data-testid="AppTabBar_Profile_Link"], [data-composer], a[href$="/notifications"]';
    if ($(signedIn)) return false;
    return !!$('[data-testid="loginButton"], [data-testid="login"], a[href$="/login"], a[href*="/i/flow/login"]');
  }

  function pageMissing() {
    if ($('[data-testid="error-detail"]')) return true;
    const main = $('main') || document.body;
    if (!main || $$(SEL.post).length) return false;
    const text = main.innerText || main.textContent || '';
    return /this page doesn.t exist|this post is unavailable|this post was deleted|account (?:is suspended|doesn.t exist)|these posts are protected/i.test(
      text,
    );
  }

  // What the page contained when conversion failed: page structure only, no post text.
  function debugInfo() {
    const ids = {};
    for (const n of $$('[data-testid]')) {
      const id = n.getAttribute('data-testid');
      ids[id] = (ids[id] || 0) + 1;
    }
    const main = $('main');
    return {
      path: location.pathname,
      visibility: document.visibilityState,
      loggedOut: loggedOut(),
      mainChars: main ? (main.innerText || main.textContent || '').length : null,
      posts: $$(SEL.post).length,
      articleParts: $$('[data-article-part]').map((e) => e.getAttribute('data-article-part')).join(' '),
      langBlocks: $$('main div[lang]').length,
      draftBlocks: $$('[data-block="true"]').length,
      testids: Object.entries(ids)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 40)
        .map(([k, v]) => `${k}×${v}`)
        .join(' '),
    };
  }

  // ================================================================ articles

  async function extractArticle(body, opts) {
    const scope = body.closest(SEL.post) || body.closest(SEL.articleView) || body.parentElement;
    const titleEl = $(SEL.articleTitle, scope) || $(SEL.articleTitle);
    let title = titleEl ? plainText(titleEl).replace(/\s+/g, ' ').trim() : '';
    const author = readAuthor(scope, body) || { name: '', handle: handleFromUrl() };

    const levels = $$('h1, h2, h3, h4, h5, h6, [class*="longform-header-"]', body)
      .map((h) => headingLevel(h, h.tagName.toLowerCase()))
      .filter(Boolean);
    const ctx = {
      images: opts.images,
      headingShift: levels.length ? 2 - Math.min(...levels) : 0, // top heading in the body becomes ##
      pageUrl: canonicalUrl(),
    };
    let markdown = toMarkdown(body, ctx);

    if (!title) {
      const firstHeading = markdown.match(/^#{1,6} (.+)$/m);
      title = firstHeading ? firstHeading[1] : guessTitle();
    }
    markdown = markdown.replace(new RegExp(`^#{1,6} ${escapeRegExp(title)}\\s*\\n+`), '').trim();

    const id = (location.pathname.match(/\/(?:article|status)\/(\d+)/) || [])[1];
    const time = $('time', scope)?.getAttribute('datetime') || idToIso(id);

    return {
      ok: true,
      kind: 'article',
      title,
      author,
      url: canonicalUrl(),
      publishedAt: time,
      coverImage: opts.images ? findCoverImage(scope, body, titleEl) : null,
      markdown,
    };
  }

  function findCoverImage(scope, body, titleEl) {
    const cover = $(`${SEL.articleCover} img`, scope);
    if (cover) return /^https:\/\/[^/]*twimg\.com\//.test(bestSrc(cover)) ? upgradeImage(bestSrc(cover)) : null;
    const img = $$('img', scope).find(
      (i) =>
        !body.contains(i) &&
        isContentImage(i) &&
        !!titleEl &&
        !!(titleEl.compareDocumentPosition(i) & Node.DOCUMENT_POSITION_PRECEDING),
    );
    return img ? upgradeImage(bestSrc(img)) : null;
  }

  // ================================================================ posts and threads

  function allPosts() {
    return $$(SEL.post).filter((p) => !p.parentElement?.closest('article'));
  }

  function findFocalPost(statusId) {
    const posts = allPosts();
    return (
      posts.find((p) => postId(p) === statusId) ||
      posts.find((p) => p.matches('[tabindex="-1"]') || p.parentElement?.matches('[tabindex="-1"]')) ||
      null
    );
  }

  async function extractThread(statusId, opts) {
    const focal = findFocalPost(statusId);
    if (!focal) return fail(MSG.timeout, 'timeout');

    const author = readAuthor(focal) || { name: '', handle: handleFromUrl() };
    const same = (p) => sameHandle(readAuthor(p)?.handle, author.handle);
    const items = new Map();
    const add = (p) => {
      const id = postId(p);
      if (!id || items.has(id)) return false;
      items.set(id, renderPost(p, opts));
      return true;
    };

    // Earlier posts of the same thread that X shows above the linked one.
    const initial = allPosts();
    for (let i = initial.indexOf(focal); i >= 0 && same(initial[i]); i--) add(initial[i]);

    // Later posts: scroll and collect while the same author keeps replying to themselves.
    // X unmounts posts that scroll far out of view, so collect as we go.
    let idle = 0;
    for (let step = 0; step < MAX_THREAD_STEPS && idle < 3; step++) {
      const list = allPosts();
      let start = -1;
      list.forEach((p, i) => {
        if (items.has(postId(p))) start = i;
      });

      let added = false;
      let ended = false;
      for (let i = start + 1; start >= 0 && i < list.length; i++) {
        if (!same(list[i])) {
          ended = true;
          break;
        }
        if (add(list[i])) added = true;
      }
      if (ended) break;

      idle = added ? 0 : idle + 1;
      window.scrollBy(0, (window.innerHeight || 800) * 0.9);
      await sleep(600);
    }

    const posts = [...items.values()].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    const first = posts[0];
    const firstLine = (first?.text || '').split('\n').find((l) => l.trim()) || '';

    return {
      ok: true,
      kind: posts.length > 1 ? 'thread' : 'post',
      title: truncate(firstLine, 90) || `Post by @${author.handle}`,
      author,
      url: first?.url || canonicalUrl(),
      publishedAt: first?.time || null,
      coverImage: null,
      postCount: posts.length,
      markdown: posts.map((p) => p.md).join('\n\n'),
    };
  }

  function renderPost(post, opts) {
    const id = postId(post);
    const handle = readAuthor(post)?.handle || handleFromUrl();
    const url = id ? `https://x.com/${handle}/status/${id}` : canonicalUrl();
    const time = $('time', post)?.getAttribute('datetime') || idToIso(id);
    const ctx = { images: opts.images, headingShift: 0, pageUrl: url };
    const own = (n) => !inQuote(n, post);

    const parts = [];
    const textEl = $$(SEL.postText, post).find(own);
    const text = textEl ? toMarkdown(textEl, ctx) : '';
    if (text) parts.push(text);
    if ($$(SEL.oldShowMore, post).some(own)) parts.push(`[Show more](${url})`);

    if (opts.images) {
      $$('img', post)
        .filter((i) => own(i) && isContentImage(i) && !(textEl && textEl.contains(i)))
        .forEach((img) => parts.push(imageMd(img)));
    }
    if ($$(`video, ${SEL.oldVideo}`, post).some(own)) parts.push(`[▶ Video](${url})`);

    const card = $$(SEL.oldCard, post).find(own);
    const cardLink = card && $('a[href]', card);
    if (cardLink) {
      const label = (cardLink.getAttribute('aria-label') || plainText(cardLink)).replace(/\s+/g, ' ').trim();
      parts.push(`[${escapeLinkText(label || 'Link')}](${cardLink.href})`);
    }

    const quote = $$(SEL.quote, post).find((q) => readAuthor(q) && !inQuote(q, post));
    if (quote) parts.push(renderQuote(quote, opts));

    return { id, url, time, text: textEl ? plainText(textEl) : '', md: parts.join('\n\n') };
  }

  function renderQuote(q, opts) {
    const a = readAuthor(q);
    const textEl = $(SEL.postText, q);
    const lines = [];
    if (a) lines.push(`**${a.name || a.handle}** (@${a.handle}):`);
    if (textEl) lines.push(toMarkdown(textEl, { images: opts.images, headingShift: 0, pageUrl: canonicalUrl() }));
    if (opts.images) $$('img', q).filter(isContentImage).forEach((img) => lines.push(imageMd(img)));
    return blockquote(lines.join('\n\n'));
  }

  function inQuote(node, post) {
    const q = node.parentElement?.closest(SEL.quote);
    return !!q && q !== post && post.contains(q);
  }

  // Display name and @handle from a post's header. `exclude` is a region (e.g. an article
  // body) whose @mentions must not be mistaken for the author.
  function readAuthor(scope, exclude) {
    if (!scope) return null;
    const box = $(SEL.oldUserName, scope) || scope;
    const textEl = $(SEL.postText, scope);
    const skip = (n) => (textEl && textEl.contains(n)) || (exclude && exclude.contains(n));

    let handle = '';
    for (const s of $$('span, a', box)) {
      if (skip(s)) continue;
      const t = s.textContent.trim();
      if (/^@\w{1,30}$/.test(t)) {
        handle = t.slice(1);
        break;
      }
    }
    if (!handle) {
      const avatar = $$('img[alt^="@"]', box).find((i) => !skip(i));
      if (avatar && /^@\w{1,30}$/.test(avatar.alt)) handle = avatar.alt.slice(1);
    }
    if (!handle) return null;

    const nameLink = $$('a[href]', box).find((a) => {
      if (skip(a) || !sameHandle(a.pathname.slice(1), handle)) return false;
      const t = plainText(a).trim();
      return t && !t.startsWith('@');
    });
    const name = nameLink ? plainText(nameLink).replace(/\s+/g, ' ').trim() : '';
    return { name, handle };
  }

  function postId(post) {
    const dataHref = post.parentElement?.getAttribute('data-href') || post.getAttribute('data-href');
    const fromData = dataHref && (dataHref.match(/\/status\/(\d+)$/) || [])[1];
    if (fromData) return fromData;

    const timeLink = $('a[id$="-time"]', post) || $('time', post)?.closest('a');
    if (timeLink && statusOf(timeLink)) return statusOf(timeLink);

    const exact = $$('a[href*="/status/"]', post).find((a) => !inQuote(a, post) && /^\/[^/]+\/status\/\d+\/?$/.test(a.pathname));
    return exact ? statusOf(exact) : null;
  }

  function statusOf(a) {
    const m = (a.pathname || '').match(/\/status\/(\d+)/);
    return m ? m[1] : null;
  }

  // X ids encode their creation time, which works whatever language the page is in.
  function idToIso(id) {
    try {
      const ms = Number(BigInt(id) >> 22n) + TWITTER_EPOCH;
      return ms > TWITTER_EPOCH && ms < Date.now() + 86400000 ? new Date(ms).toISOString() : null;
    } catch {
      return null;
    }
  }

  const sameHandle = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

  // ================================================================ DOM → Markdown

  function toMarkdown(root, ctx) {
    return tidy(convertChildren(root, ctx));
  }

  function convertChildren(node, ctx) {
    let out = '';
    for (const child of node.childNodes) out += convertNode(child, ctx);
    return out;
  }

  function convertNode(node, ctx) {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.nodeValue.replace(/[ \t\r\f\v\u00a0]+/g, ' ');
      return ctx.raw ? text : escapeText(text);
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return '';

    const el = node;
    const tag = el.tagName.toLowerCase();
    if (SKIP_TAGS.has(tag) || isHidden(el)) return '';

    // Posts embedded in an article.
    if (el.matches('article[data-testid="tweet"], [data-testid="simpleTweet"]') || (tag === 'article' && readAuthor(el))) {
      return block(renderQuote(el, ctx));
    }

    if (tag === 'img') return isEmoji(el) ? el.alt || '' : ctx.images && isContentImage(el) ? block(imageMd(el)) : '';
    if (tag === 'video') return block(videoMd(el, ctx));
    if (tag === 'br') return '\n';
    if (tag === 'hr') return block('---');
    if (tag === 'pre') return block(codeBlock(el));
    if (tag === 'a') return convertLink(el, ctx);
    if (tag === 'ul' || tag === 'ol') return block(convertList(el, ctx, tag === 'ol'));
    if (tag === 'li') return block(`- ${indent(toMarkdown(el, ctx), '  ')}`);

    const level = headingLevel(el, tag);
    if (level) {
      const text = oneLine(convertChildren(el, { ...ctx, bold: true }));
      return text ? block(`${'#'.repeat(Math.min(6, Math.max(1, level + ctx.headingShift)))} ${text}`) : '';
    }

    if (tag === 'blockquote' || (el.classList.contains('longform-blockquote') && !ctx.inQuote)) {
      return block(blockquote(toMarkdown(el, { ...ctx, inQuote: true })));
    }

    const style = inlineStyle(el, tag);
    if (style.code) return codeSpan(el.textContent);
    if (BLOCK_TAGS.has(tag)) return block(convertChildren(el, ctx));

    // Only mark formatting the surrounding text doesn't already have (X nests <b><strong>).
    const bold = style.bold && !ctx.bold;
    const italic = style.italic && !ctx.italic;
    const strike = style.strike && !ctx.strike;
    const inner = bold || italic || strike ? { ...ctx, bold: ctx.bold || bold, italic: ctx.italic || italic, strike: ctx.strike || strike } : ctx;

    let content = convertChildren(el, inner);
    if (!content.includes('\n\n')) {
      if (strike) content = wrap(content, '~~');
      if (italic) content = wrap(content, '*');
      if (bold) content = wrap(content, '**');
    }
    return content;
  }

  function convertLink(a, ctx) {
    const href = resolveHref(a);
    const hasMedia = $$('img', a).some((i) => !isEmoji(i)) || $('video', a);
    if (hasMedia || /\/(?:photo|video|media)\/\d+$/.test(href)) return convertChildren(a, ctx);

    const text = oneLine(convertChildren(a, ctx));
    if (!text) return '';
    if (!href || href.startsWith('javascript:')) return text;
    if (text === href) return `<${href}>`;
    return `[${escapeLinkText(text)}](${href.replace(/\)/g, '%29').replace(/ /g, '%20')})`;
  }

  // X shortens links through t.co but keeps the full URL in hidden text inside the link.
  function resolveHref(a) {
    const href = a.href || '';
    if (/^https?:\/\/t\.co\//.test(href)) {
      const full = a.textContent.replace(/…$/, '').trim();
      if (/^https?:\/\/\S+$/.test(full)) return full;
    }
    return href;
  }

  function convertList(list, ctx, ordered) {
    let n = parseInt(list.getAttribute('start') || '1', 10) || 1;
    const items = Array.from(list.children).filter((c) => c.tagName === 'LI');
    return items
      .map((li) => {
        const marker = ordered ? `${n++}.` : '-';
        const content = toMarkdown(li, ctx).replace(/\n{2,}/g, '\n');
        return `${marker} ${indent(content, ' '.repeat(marker.length + 1))}`;
      })
      .join('\n');
  }

  function videoMd(video, ctx) {
    const src = [video.getAttribute('src'), $('source[src]', video)?.getAttribute('src')].find(
      (s) => s && /^https?:/.test(s),
    );
    const href = src || ctx.pageUrl;
    const poster = video.getAttribute('poster');
    return ctx.images && poster && /^https?:/.test(poster) ? `[![Video](${poster})](${href})` : `[▶ Video](${href})`;
  }

  function codeBlock(pre) {
    const code = pre.textContent.replace(/\n$/, '');
    const classes = `${pre.className} ${$('code', pre)?.className || ''}`;
    const lang = (classes.match(/(?:language|lang)-([\w+#.-]+)/) || [])[1] || '';
    const longestRun = Math.max(2, ...(code.match(/`+/g) || []).map((s) => s.length));
    const fence = '`'.repeat(longestRun + 1);
    return `${fence}${lang}\n${code}\n${fence}`;
  }

  function codeSpan(text) {
    const t = text.replace(/\s+/g, ' ');
    if (!t.trim()) return t;
    const ticks = t.includes('`') ? '``' : '`';
    return `${ticks}${ticks.length > 1 ? ' ' : ''}${t}${ticks.length > 1 ? ' ' : ''}${ticks}`;
  }

  function headingLevel(el, tag) {
    // The old editor's classes say what the author picked; the tag can differ.
    for (const [cls, level] of Object.entries(HEADER_CLASSES)) if (el.classList.contains(cls)) return level;
    const m = tag.match(/^h([1-6])$/);
    return m ? Number(m[1]) : 0;
  }

  // Formatting the element adds on top of its parent: tags, or inline/computed styles
  // (the old article editor marked bold/italic with styles rather than tags).
  function inlineStyle(el, tag) {
    const s = {
      bold: tag === 'b' || tag === 'strong',
      italic: tag === 'i' || tag === 'em',
      strike: tag === 's' || tag === 'del' || tag === 'strike',
      code: tag === 'code',
    };
    const parent = el.parentElement;
    if (!parent || tag !== 'span') return s;
    const cs = getComputedStyle(el);
    const ps = getComputedStyle(parent);
    const deco = (x) => `${x.textDecorationLine || ''} ${x.textDecoration || ''}`;
    if (weight(cs.fontWeight) >= 600 && weight(ps.fontWeight) < 600) s.bold = true;
    if (cs.fontStyle === 'italic' && ps.fontStyle !== 'italic') s.italic = true;
    if (/line-through/.test(deco(cs)) && !/line-through/.test(deco(ps))) s.strike = true;
    if (/mono/i.test(cs.fontFamily) && !/mono/i.test(ps.fontFamily)) s.code = true;
    return s;
  }

  function weight(w) {
    if (w === 'bold' || w === 'bolder') return 700;
    const n = parseInt(w, 10);
    return Number.isFinite(n) ? n : 400;
  }

  function isHidden(el) {
    if (el.classList.contains('sr-only')) return true;
    if (el.style.display === 'none' || getComputedStyle(el).display === 'none') return true;
    if (el.getAttribute('aria-hidden') === 'true' && el.closest('a')) {
      const cs = getComputedStyle(el);
      return cs.visibility === 'hidden' || cs.opacity === '0' || (cs.position === 'absolute' && cs.width === '1px');
    }
    return false;
  }

  // ================================================================ images

  // The largest URL the image offers (srcset lists larger sizes than src on X).
  function bestSrc(img) {
    const src = img.currentSrc || img.src || '';
    const candidates = (img.getAttribute('srcset') || '')
      .split(',')
      .map((s) => s.trim().split(/\s+/)[0])
      .filter((u) => /^https?:/.test(u));
    if (candidates.length) return candidates[candidates.length - 1];
    return src;
  }

  function isEmoji(img) {
    return /\/emoji\/|twemoji/.test(img.currentSrc || img.src || '');
  }

  function isContentImage(img) {
    const src = bestSrc(img);
    if (!/^https?:/.test(src) || isEmoji(img)) return false;
    if (/^@/.test(img.alt || '')) return false; // avatars
    if (img.closest('[data-post-avatar]')) return false;
    const link = img.closest('a');
    if (link && /^\/\w{1,30}\/?$/.test(link.pathname || '')) return false; // profile and affiliate badges
    return !/profile_images|profile_banners|\/hashflags\/|\/badge|semantic_core_img|\/sticky\//.test(src);
  }

  function imageMd(img) {
    const alt = (img.alt || '').trim();
    const generic = /^(image|photo|görsel|resim|makale kapak resmi|article cover image)$/i.test(alt);
    return `![${generic ? '' : escapeLinkText(alt.replace(/\s+/g, ' '))}](${upgradeImage(bestSrc(img))})`;
  }

  function upgradeImage(src) {
    try {
      const u = new URL(src);
      if (u.hostname === 'pbs.twimg.com' && /^\/(?:media|article_media|card_img|amplify_video_thumb|tweet_video_thumb)\//.test(u.pathname)) {
        u.searchParams.set('name', 'large');
      }
      return u.href;
    } catch {
      return src;
    }
  }

  // ================================================================ text helpers

  function plainText(node) {
    let s = '';
    for (const c of node.childNodes) {
      if (c.nodeType === Node.TEXT_NODE) s += c.nodeValue;
      else if (c.nodeType === Node.ELEMENT_NODE) {
        const tag = c.tagName.toLowerCase();
        if (tag === 'img') s += isEmoji(c) ? c.alt || '' : '';
        else if (tag === 'br') s += '\n';
        else if (!SKIP_TAGS.has(tag) && !isHidden(c)) s += plainText(c);
      }
    }
    return s;
  }

  function escapeText(t) {
    return t.replace(/([\\`*])/g, '\\$1').replace(/</g, '&lt;');
  }

  function escapeLinkText(t) {
    return t.replace(/([[\]])/g, '\\$1');
  }

  function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function wrap(s, mark) {
    const m = s.match(/^(\s*)([\s\S]*?)(\s*)$/);
    return m[2] ? `${m[1]}${mark}${m[2]}${mark}${m[3]}` : s;
  }

  function block(s) {
    const t = s.replace(/^\s*\n|\n\s*$/g, '').replace(/^[ \t]+|[ \t]+$/g, '');
    return t ? `\n\n${t}\n\n` : '';
  }

  function blockquote(s) {
    return s
      .split('\n')
      .map((l) => (l ? `> ${l}` : '>'))
      .join('\n');
  }

  function indent(s, pad) {
    return s
      .split('\n')
      .map((l, i) => (i === 0 || !l ? l : pad + l))
      .join('\n');
  }

  function oneLine(s) {
    return s.replace(/\s*\n+\s*/g, ' ').trim();
  }

  function truncate(s, n) {
    const t = s.replace(/\s+/g, ' ').trim();
    return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
  }

  function tidy(s) {
    return s
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/\*\*\*\*/g, '')
      .trim();
  }

  function handleFromUrl() {
    const seg = location.pathname.split('/')[1] || '';
    return seg && seg !== 'i' ? seg : '';
  }

  function canonicalUrl() {
    const m = location.pathname.match(/^\/[^/]+\/(?:status|article)\/\d+/);
    return m ? `https://x.com${m[0]}` : location.href;
  }

  function guessTitle() {
    const t = document.title.replace(/^\(\d+\)\s*/, '').replace(/\s*\/\s*X\s*$/, '').trim();
    const quoted = t.match(/:\s*"(.+)"$/);
    return truncate(quoted ? quoted[1] : t || 'X article', 90);
  }

  globalThis.__xmd = { extract, toMarkdown };
})();
