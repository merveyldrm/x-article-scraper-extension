# X Article → Markdown

A Chrome extension that turns X (Twitter) articles, posts and threads into clean Markdown files.

## Install

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select this folder (the one that contains `manifest.json`).
3. Log in to x.com in the same browser profile. X often hides articles from logged-out visitors.

## Use

- **From the toolbar:** open an article or post on x.com and click the extension icon. The link is filled in for you. Click **Convert**.
- **Paste a link:** open the popup on any page and paste a `x.com/…/article/…` or `x.com/…/status/…` link.
- **Right-click:** right-click an X link or page and choose **Convert … to Markdown**.

The `.md` file is saved to `Downloads/X Articles/` when **Save .md file automatically** is on. You can also download or copy it from the preview.

### Options

| Option | Effect |
| --- | --- |
| Include images | Adds article and post images as `![](…)` links to X's CDN, at large size |
| YAML front matter | Adds title, author, source URL and dates at the top of the file |
| Save .md file automatically | Saves the file as soon as the conversion finishes |
| Folder in Downloads | Subfolder for the saved files; leave it empty to save directly into Downloads |

## What gets converted

- **Articles** (`/article/…`, or a post that contains one): title, author, date, cover image, headings, bold, italic, strikethrough, links (with t.co links expanded), lists, quotes, code blocks, images and embedded posts.
- **Threads:** the linked post plus the author's earlier and later posts in the same thread, in order, along with their images, link cards and quoted posts.
- **Single posts:** the same, for one post.

## How it works

`background.js` opens the link in a background tab, or reuses a tab where it is already open. It then injects `extractor.js`, which waits for X to render the page and walks the DOM to build Markdown. `format.js` adds the front matter and byline and saves the file through `chrome.downloads`.

X's page markup is not a public API and can change. If conversions start failing, the selectors at the top of `extractor.js` (`SEL`) are the place to look.
