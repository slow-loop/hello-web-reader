#!/usr/bin/env node
/**
 * Threads: profiles, search, home feed and single posts (with replies), images and optional video.
 * Ported from hello-browser-reader's Threads capture (wxt-dev-wxt/src/lib/sites/threads*.ts,
 * notes/2026-06-04-site-capture.md): same post shape, same GraphQL filter, same pacing.
 * Reuses the installed OpenCLI BrowserBridge; never launches another Chrome or closes the tab.
 * Requires ~/.opencli, its connected browser bridge, and a Threads login in that Chrome.
 *
 * node scripts/opencli_threads.js @wbfw_gw https://www.threads.com/@3laziaga44 --limit 10
 * node scripts/opencli_threads.js --search 排名表 --search 分級表 --limit 30
 * node scripts/opencli_threads.js --home --limit 30
 * node scripts/opencli_threads.js --home --limit 30 --save-hot 100
 * node scripts/opencli_threads.js --saved
 * node scripts/opencli_threads.js https://www.threads.com/@wbfw_gw/post/DfeEi-skx0X --video
 * node scripts/opencli_threads.js https://www.threads.com/@wbfw_gw/post/DfeEi-skx0X --shot page/x.png --mark "要劃線的那句"
 *
 * Profile  <out>/<handle>/index.json + <out>/<handle>/<code>/post.md   newest --limit posts by that account
 *          <out>/<handle>/profile.json + avatar.jpg                    name, bio, followers, links, avatar
 * Search   <out>/_index/search-<query>-<stamp>.json                   every post read, any author; nothing downloaded
 * Home     <out>/_index/home-<stamp>.json                             same, from the logged-in "For you" feed
 * Saved    <out>/_index/saved-<stamp>.json + <out>/<author>/<code>/post.md   the logged-in account's saved posts (first page), all saved
 * Post     <out>/<author>/<code>/post.md + assets/                    the post, its media, the --limit most-liked of 3× --limit replies read, and the author's own
 *          <out>/<author>/<code>/comments.json + comments/             those replies as data (author, likes, text, reply_to) and their images
 * Shot     <png> (2560 wide, the post from the top; one post URL only) + <png>.marks.json, each --mark's line boxes in png px,
 *          same as record.mjs --shot. The side columns and the reply box (the account's own picture) are hidden.
 *          Nothing else is saved; run again without --shot for post.md.
 * Search and home only index (text, counts, media URLs), unless --save-hot <n>: then every post with
 * ≥ n likes that is not a reply is also saved as post.md + images, straight from the list (no post
 * page: no comments, a self-thread keeps only its first part and says so in thread_unjoined).
 * Or pick from the index and pass the chosen post URLs: images are downloaded right away (Meta's
 * CDN URLs expire); videos only with --video, otherwise the cover image stands in.
 * A post.md that already exists is never rewritten from a list page or profile: only its numbers.
 * Feeds print the index path, then a line `SUMMARY {json}` with the counts.
 * Default <out> is output/threads. First batch comes from the page's embedded JSON; each next page
 * is the same GraphQL query the page sends when you scroll, sent through the page's own Relay
 * network with the cursor, 3–6 s apart. No scrolling, so the tab can stay hidden, covered or on
 * another Space. Stops with an error on any GraphQL error, login wall or changed query shape.
 * Pacing between runs persists; SIGINT leaves Chrome and completed files.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { parseArgs } = require('node:util');

const OPENCLI_DIR = path.join(os.homedir(), '.opencli/node_modules/@jackwener/opencli');
const SESSION = 'site:threads';
const PACING = { maxPages: 10, waitMin: 3, waitMax: 6 };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const randomMs = (min, max) => Math.round((min + Math.random() * (max - min)) * 1000);
const log = (msg) => process.stderr.write(`[${new Date().toISOString()}] ${msg}\n`);
const THREADS_HOSTS = ['threads.com', 'www.threads.com', 'threads.net', 'www.threads.net'];

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(`${file}.tmp`, file);
}

function normalizeAccount(value) {
  let account = value.trim();
  if (/^https?:\/\//i.test(account)) {
    const url = new URL(account);
    if (!THREADS_HOSTS.includes(url.hostname)) {
      throw new Error(`不是 Threads 帳號網址：${value}`);
    }
    account = url.pathname.split('/')[1] || '';
  }
  account = account.replace(/^@/, '');
  if (!/^[A-Za-z0-9._]{1,30}$/.test(account)) throw new Error(`無效帳號：${value}`);
  return account.toLowerCase();
}

// A positional is a profile (@handle or profile URL) or a single post URL (/@handle/post/<code>).
function normalizeTarget(value) {
  const m = /^https?:\/\/[^/]+\/@([A-Za-z0-9._]{1,30})\/post\/([A-Za-z0-9_-]+)/i.exec(value.trim());
  if (m) {
    if (!THREADS_HOSTS.includes(new URL(value.trim()).hostname)) throw new Error(`不是 Threads 貼文網址：${value}`);
    const author = m[1].toLowerCase();
    return { kind: 'post', author, code: m[2], url: `https://www.threads.com/@${author}/post/${m[2]}` };
  }
  const account = normalizeAccount(value);
  return { kind: 'profile', account, url: `https://www.threads.com/@${account}` };
}

// Next pages: the query each page type sends when scrolled, the preloaded query whose embedded
// result holds the first cursor, where the connection sits in both, and the next request's variables.
const PAGERS = {
  profile: { query: 'BarcelonaProfileThreadsTabRefetchableDirectQuery', preloader: 'BarcelonaProfileThreadsTabDirectQuery', path: 'mediaData',
    vars: (pre, after) => ({ ...pre, after, before: null, first: 10, last: null }) },
  home: { query: 'BarcelonaFeedPaginationDirectQuery', preloader: 'BarcelonaFeedDirectQuery', path: 'feedData',
    vars: (pre, after) => ({ ...pre, data: { ...pre.data, reason: 'pagination' }, after, before: null, first: 10, last: null }) },
  search: { query: 'BarcelonaSearchResultsRefetchableQuery', preloader: 'BarcelonaSearchResultsQuery', path: 'searchResults',
    vars: (pre, after) => ({ ...pre, after, first: 10 }) },
  post: { query: 'BarcelonaPostPageDirectRepliesRefetchQuery', preloader: 'BarcelonaPostPageDownwardQuery', path: 'media.text_post_app_info.direct_replies',
    vars: (pre, after) => ({ filterType: null, ...pre, after, first: 10 }) },
};

// In-page: the preloaded query's variables and its connection's page_info, from the embedded JSON.
const FIRST_PAGE = (spec) => `() => {
  const pre = ${JSON.stringify(spec.preloader)}, path = ${JSON.stringify(spec.path)};
  let variables, data;
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o.expectedPreloaders)) for (const p of o.expectedPreloaders) if (p.queryName === pre && !variables) variables = p.variables;
    if (Array.isArray(o) && typeof o[0] === 'string' && o[0].startsWith('adp_' + pre + 'RelayPreloader_') && o[1]?.__bbox?.result?.data && !data) data = o[1].__bbox.result.data;
    for (const v of Object.values(o)) walk(v);
  };
  for (const s of document.querySelectorAll('script[type="application/json"][data-sjs]')) { try { walk(JSON.parse(s.textContent)); } catch {} }
  if (!variables) return { error: '找不到 ' + pre + ' 的變數' };
  const conn = path.split('.').reduce((x, k) => x?.[k], data);
  if (!conn?.page_info) return { error: '找不到 ' + pre + ' 的 ' + path + '.page_info' };
  return { variables: Object.fromEntries(Object.entries(variables).filter(([k]) => !k.startsWith('__relay_internal__'))), page_info: conn.page_info };
}`;

// In-page: send one page through the page's own Relay network, so the request is the app's own.
const NEXT_PAGE = (spec, variables) => `() => new Promise((resolve) => {
  const name = ${JSON.stringify(spec.query)}, path = ${JSON.stringify(spec.path)};
  let q, env;
  try { q = window.require(name + '.threads.graphql').params; env = window.require('BarcelonaRelayEnvironment'); } catch (e) { resolve({ error: '找不到 ' + name + '：' + e.message }); return; }
  if (!q?.id || typeof env?.getNetwork !== 'function') { resolve({ error: name + ' 不是預期的查詢' }); return; }
  const provided = Object.fromEntries(Object.entries(q.providedVariables || {}).map(([k, v]) => [k, v.get()]));
  const payloads = [];
  env.getNetwork().execute(q, { ...${JSON.stringify(variables)}, ...provided }, { force: true }).subscribe({
    next: (p) => payloads.push(p),
    error: (e) => resolve({ error: 'GraphQL 失敗：' + String(e?.message || e).slice(0, 300) }),
    complete: () => {
      const errors = payloads.flatMap((p) => p.errors || []);
      if (errors.length) { resolve({ error: 'GraphQL 錯誤：' + (errors[0].message || JSON.stringify(errors[0])).slice(0, 300) }); return; }
      const conn = payloads.map((p) => path.split('.').reduce((x, k) => x?.[k], p.data)).find(Boolean);
      if (!conn?.page_info || !Array.isArray(conn.edges)) { resolve({ error: name + ' 回應沒有 ' + path }); return; }
      resolve({ page_info: conn.page_info, payloads });
    },
  });
})`;

const EMBEDDED = `() => [...document.querySelectorAll('script[type="application/json"][data-sjs]')]
  .map((s) => { try { return JSON.parse(s.textContent); } catch { return null; } }).filter(Boolean)`;

// Post objects share one shape across embedded JSON and every GraphQL response.
// account: keep only that author's posts; null keeps every author (search, home, replies).
function collectPosts(roots, account, into = new Map()) {
  const best = (m) => {
    let top;
    for (const c of m?.image_versions2?.candidates || []) if (c?.url && (!top || (c.width || 0) > (top.width || 0))) top = c;
    return top?.url;
  };
  const video = (m) => (Array.isArray(m?.video_versions) && m.video_versions.find((v) => v?.url)?.url) || undefined;
  const visit = (o) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) { o.forEach(visit); return; }
    const author = o.user?.username;
    if (typeof o.code === 'string' && o.taken_at && 'caption' in o && author && (!account || author.toLowerCase() === account) && !into.has(o.code)) {
      const items = Array.isArray(o.carousel_media) && o.carousel_media.length ? o.carousel_media : [o];
      const t = o.text_post_app_info || {};
      const videos = [...new Set(items.map(video).filter(Boolean))];
      // Inline GIF stickers sit in the text as a placeholder character; rebuild the text from its
      // fragments with a [inline_sticker] marker there, and keep the sticker URLs in the same order.
      const frags = t.text_fragments?.fragments || [];
      const stickers = frags.filter((f) => f?.fragment_type === 'inline_sticker').map((f) => f.inline_sticker_fragment?.sticker_url).filter(Boolean);
      const text = stickers.length ? frags.map((f) => (f.fragment_type === 'inline_sticker' ? '[inline_sticker]' : f.plaintext || '')).join('') : o.caption?.text || '';
      const like = t.custom_like;
      into.set(o.code, {
        code: o.code, pk: o.pk != null ? String(o.pk) : null, author, url: `https://www.threads.com/@${author}/post/${o.code}`,
        text, published_at: new Date(o.taken_at * 1000).toISOString(),
        likes: o.like_count ?? null, replies: t.direct_reply_count ?? null, reposts: t.repost_count ?? null, quotes: t.quote_count ?? null,
        // Threads' own topic tag (one per post, picked by the author).
        threads_tag: t.tag_header?.display_name || null,
        images: [...new Set(items.map(best).filter(Boolean))], has_video: videos.length > 0, videos,
        thread_length: t.self_thread_info?.self_thread_length || 1,
        stickers,
        // The like button replaced by a GIF sticker or an emoji (Threads' custom like).
        custom_like: like?.sticker_url ? { gif: like.sticker_url } : like?.emoji ? { emoji: like.emoji } : null,
        // A reply: the post it answers (pk) and that post's author.
        reply_to: t.is_reply && t.reply_to_post_id ? { pk: String(t.reply_to_post_id), author: t.reply_to_author?.username || null } : null,
      });
    }
    for (const v of Object.values(o)) if (v && typeof v === 'object') visit(v);
  };
  visit(roots);
  return into;
}

// kind: a PAGERS key. Throws when the query or response no longer has the expected shape, so a
// changed Threads never passes for a short list.
async function loadMore(page, kind, account, posts, limit) {
  const spec = PAGERS[kind];
  const first = await page.evaluate(FIRST_PAGE(spec));
  if (first.error) throw new Error(`Threads 分頁格式變了：${first.error}`);
  let pageInfo = first.page_info;
  for (let n = 1; posts.size < limit; n += 1) {
    if (!pageInfo.has_next_page) return 'end';
    if (!pageInfo.end_cursor) throw new Error(`Threads 分頁格式變了：${spec.path} 有下一頁但沒有 end_cursor`);
    if (n > PACING.maxPages) return 'pages';
    await sleep(randomMs(PACING.waitMin, PACING.waitMax));
    const next = await page.evaluate(NEXT_PAGE(spec, spec.vars(first.variables, pageInfo.end_cursor)));
    if (next.error) throw new Error(next.error);
    const had = posts.size;
    collectPosts(next.payloads, account, posts);
    log(`第 ${n} 頁：+${posts.size - had} 篇`);
    pageInfo = next.page_info;
  }
  return 'limit';
}

async function download(url, dest, kind = 'image') {
  const host = new URL(url).hostname;
  if (!/(\.|^)(fbcdn\.net|cdninstagram\.com|giphy\.com)$/.test(host)) throw new Error(`未知媒體來源 ${host}`);
  const response = await fetch(url, { signal: AbortSignal.timeout(kind === 'video' ? 180000 : 60000) });
  if ([401, 403, 429].includes(response.status)) throw new Error(`媒體 HTTP ${response.status}，停止批次`);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const type = response.headers.get('content-type') || '';
  if (!type.startsWith(`${kind}/`)) throw new Error(`回傳不是${kind === 'video' ? '影片' : '圖片'}`);
  fs.writeFileSync(`${dest}.part`, Buffer.from(await response.arrayBuffer()));
  fs.renameSync(`${dest}.part`, dest);
}

// parent: the post this one replies to, when it is on the page (else only post.reply_to is known).
// extra: { saved, thread_unjoined } from a list page.
function markdown(post, captured_at, media, replies = [], parent = null, extra = {}) {
  const title = post.text.split('\n').find((line) => line.trim())?.slice(0, 100) || post.code;
  const reply_to = post.reply_to ? (parent?.url || `@${post.reply_to.author}`) : undefined;
  // Threads' custom_like is not part of the text: the emoji, or the downloaded GIF's path.
  const like = media.find((m) => m.kind === 'like' && !m.error);
  const custom_like = post.custom_like?.emoji || like?.file || undefined;
  const fields = { title, url: post.url, author: post.author, source_type: 'threads', site: 'threads.com', published_at: post.published_at, captured_at, likes: post.likes, replies: post.replies, reposts: post.reposts, quotes: post.quotes, threads_tag: post.threads_tag || undefined, has_video: post.has_video, reply_to, custom_like, saved: extra.saved || undefined, thread_unjoined: extra.thread_unjoined || undefined };
  // Each [inline_sticker] marker becomes its downloaded sticker, in order.
  const stickers = media.filter((m) => m.kind === 'sticker');
  let n = 0;
  const body = post.text.replace(/\[inline_sticker\]/g, () => { const m = stickers[n++]; return m && !m.error ? `![inline_sticker](${m.file})` : '[inline_sticker]'; });
  let text = `---\n${Object.entries(fields).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n')}\n---\n\n${body}\n`;
  if (post.has_video && !media.some((m) => m.kind === 'video' && !m.error)) text += '\n（含影片，未下載；圖片為影片封面）\n';
  const line = (m) => {
    if (m.error) return `- 下載失敗：${m.url}（${m.error}）`;
    return m.kind === 'video' ? `[貼文影片](${m.file})` : `![貼文圖片](${m.file})`;
  };
  const listed = media.filter((m) => !['sticker', 'like'].includes(m.kind) || m.error);
  if (listed.length) text += `\n## 附件\n\n${listed.map(line).join('\n\n')}\n`;
  if (parent) {
    text += `\n## 回覆的原文\n\n這則是回在這篇底下的留言：[@${parent.author}](${parent.url})（讚 ${parent.likes ?? '?'}、回覆 ${parent.replies ?? '?'}${parent.images.length ? `、${parent.images.length} 張圖` : ''}）\n\n${parent.text}\n`;
  }
  if (replies.length) {
    const one = (r) => `- @${r.author}（讚 ${r.likes ?? '?'}、回覆 ${r.replies ?? '?'}${r.images.length ? `、${r.images.length} 張圖` : ''}）：${r.text.replace(/\s*\n\s*/g, ' ')}`;
    text += `\n## 留言\n\n讚最多的幾則、作者自己回的和他回的那則，照頁面上的順序，作者自己的接續段也在裡面。\n\n${replies.map(one).join('\n')}\n`;
  }
  return text;
}

async function saveMedia(dir, post, withVideo) {
  const media = [];
  const tasks = [
    ...post.images.map((url, i) => ({ url, file: `assets/${i + 1}.jpg`, kind: 'image' })),
    ...(withVideo ? post.videos.map((url, i) => ({ url, file: `assets/video-${i + 1}.mp4`, kind: 'video' })) : []),
    ...(post.stickers || []).map((url, i) => ({ url, file: `assets/sticker-${i + 1}.gif`, kind: 'sticker' })),
    ...(post.custom_like?.gif ? [{ url: post.custom_like.gif, file: 'assets/like.gif', kind: 'like' }] : []),
  ];
  if (tasks.length) fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  for (const task of tasks) {
    try {
      if (!fs.existsSync(path.join(dir, task.file))) { await download(task.url, path.join(dir, task.file), task.kind === 'video' ? 'video' : 'image'); await sleep(randomMs(0.5, 1.5)); }
      media.push(task);
    } catch (error) {
      log(`媒體下載失敗 ${path.basename(dir)}/${task.file}：${error.message}`);
      if (/停止批次/.test(error.message)) throw error;
      media.push({ ...task, error: error.message });
    }
  }
  return media;
}

// A post seen on a list page or profile: write it once; later visits only refresh the numbers, so a
// richer post.md (joined thread, replies) from its own page is never replaced. Returns 'new' | 'existing'.
async function savePost(dir, post, captured_at, withVideo, extra = {}) {
  const file = path.join(dir, 'post.md');
  if (fs.existsSync(file)) {
    let md = fs.readFileSync(file, 'utf8');
    const set = (k, v) => { if (v != null) md = md.replace(new RegExp(`^${k}: .*$`, 'm'), `${k}: ${JSON.stringify(v)}`); };
    for (const k of ['likes', 'replies', 'reposts', 'quotes']) set(k, post[k]);
    set('captured_at', captured_at);
    if (extra.saved && !/^saved: /m.test(md)) md = md.replace(/^(captured_at: .*)$/m, '$1\nsaved: true');
    fs.writeFileSync(file, md);
    return 'existing';
  }
  fs.mkdirSync(dir, { recursive: true });
  const unjoined = post.thread_length > 1 ? post.thread_length : undefined;
  fs.writeFileSync(file, markdown(post, captured_at, await saveMedia(dir, post, withVideo), [], null, { ...extra, thread_unjoined: unjoined }));
  return 'new';
}

// Comment images and GIF stickers go to comments/<code>-<n>.<ext> (the CDN URLs expire). Returns code -> files.
async function saveCommentMedia(dir, replies) {
  const files = {};
  for (const r of replies) {
    const tasks = [
      ...r.images.map((url, i) => ({ url, file: `comments/${r.code}-${i + 1}.jpg` })),
      ...(r.stickers || []).map((url, i) => ({ url, file: `comments/${r.code}-sticker-${i + 1}.gif` })),
    ];
    for (const task of tasks) {
      try {
        fs.mkdirSync(path.join(dir, 'comments'), { recursive: true });
        if (!fs.existsSync(path.join(dir, task.file))) { await download(task.url, path.join(dir, task.file)); await sleep(randomMs(0.5, 1.5)); }
        (files[r.code] ||= []).push(task.file);
      } catch (error) { if (/停止批次/.test(error.message)) throw error; }
    }
  }
  return files;
}

async function open(page, url) {
  await page.goto(url);
  await sleep(randomMs(3, 6));
  const wall = await page.evaluate(`() => ({ url: location.href })`);
  if (/\/(login|accounts)/.test(new URL(wall.url).pathname)) throw new Error('登入頁，請在該 Chrome 登入 Threads 後重跑');
  return page.evaluate(EMBEDDED);
}

// The profile header (name, bio, followers, links, avatar) is the page's own user object: the one
// with this username that carries a biography. Posts carry a smaller user object without it.
function findProfile(roots, account) {
  let found;
  const visit = (o) => {
    if (found || !o || typeof o !== 'object') return;
    if (!Array.isArray(o) && o.username?.toLowerCase?.() === account && 'biography' in o && 'follower_count' in o) { found = o; return; }
    for (const v of Object.values(o)) if (v && typeof v === 'object') visit(v);
  };
  visit(roots);
  if (!found) return null;
  let avatar;
  for (const c of found.hd_profile_pic_versions || []) if (c?.url && (!avatar || (c.width || 0) > (avatar.width || 0))) avatar = c;
  return {
    account, url: `https://www.threads.com/@${account}`, name: found.full_name || '', bio: found.biography || '',
    followers: found.follower_count ?? null, verified: !!found.is_verified,
    links: (found.bio_links || []).map((l) => l?.url).filter(Boolean),
    avatar_url: avatar?.url || found.profile_pic_url || null,
  };
}

async function saveProfile(base, profile, captured_at) {
  fs.mkdirSync(base, { recursive: true });
  let avatar = null;
  if (profile.avatar_url) {
    try { await download(profile.avatar_url, path.join(base, 'avatar.jpg')); avatar = 'avatar.jpg'; }
    catch (error) { if (/停止批次/.test(error.message)) throw error; log(`頭像下載失敗：${error.message}`); }
  }
  const { avatar_url, ...rest } = profile;
  writeJson(path.join(base, 'profile.json'), { ...rest, avatar, captured_at });
}

async function captureProfile(page, { account, url }, limit, out, withVideo) {
  const roots = await open(page, url);
  const profile = findProfile(roots, account);
  if (!profile) throw new Error('頁面沒有帳號資料（未登入、帳號不存在，或 Threads 格式變了）');
  await saveProfile(path.join(out, account), profile, new Date().toISOString());
  log(`@${account}：${profile.name}，${profile.followers} 粉絲`);
  const posts = collectPosts(roots, account);
  log(`@${account} 首批 ${posts.size} 篇`);
  if (!posts.size) throw new Error('頁面沒有貼文資料（未登入、帳號不存在或私人帳號）');
  const reason = posts.size >= limit ? 'limit' : await loadMore(page, 'profile', account, posts, limit);
  const captured_at = new Date().toISOString();
  const all = [...posts.values()].sort((a, b) => b.published_at.localeCompare(a.published_at));
  const base = path.join(out, account);
  writeJson(path.join(base, 'index.json'), { account, source: url, captured_at, stop_reason: reason, posts: all });
  for (const post of all.slice(0, limit)) await savePost(path.join(base, post.code), post, captured_at, withVideo);
  log(`@${account}：讀到 ${all.length} 篇，存 ${Math.min(limit, all.length)} 篇，停止原因 ${reason} → ${base}`);
  console.log(base);
}

// The saved page's own connection: does it have more than the embedded first page?
const SAVED_MORE = `() => {
  let more = null;
  const walk = (o) => {
    if (!o || typeof o !== 'object' || more !== null) return;
    if (o.saved_media?.page_info) { more = !!o.saved_media.page_info.has_next_page; return; }
    for (const v of Object.values(o)) walk(v);
  };
  for (const s of document.querySelectorAll('script[type="application/json"][data-sjs]')) { try { walk(JSON.parse(s.textContent)); } catch {} }
  return more;
}`;

// Search, home and saved: every author, page order kept. Index always; with saveHot (or saved) the
// posts themselves too. Saved reads only the first page (unsaving keeps it short).
async function captureFeed(page, { name, url, query }, limit, out, withVideo, saveHot) {
  const kind = name === 'saved' ? 'saved' : query === undefined ? 'home' : 'search';
  const posts = collectPosts(await open(page, url), null);
  log(`${name} 首批 ${posts.size} 篇`);
  let reason, more = false;
  if (kind === 'saved') {
    more = (await page.evaluate(SAVED_MORE)) === true;
    reason = more ? 'first-page' : 'end';
    if (more) log('收藏不只一頁：這次只讀第一頁');
  } else {
    if (!posts.size) throw new Error('頁面沒有貼文資料（未登入或沒有結果）');
    reason = posts.size >= limit ? 'limit' : await loadMore(page, kind, null, posts, limit);
  }
  const captured_at = new Date().toISOString();
  const stamp = captured_at.slice(0, 16).replace(/[-:T]/g, '');
  const file = path.join(out, '_index', `${name.replace(/[\\/:*?"<>|\s]+/g, '_')}-${stamp}.json`);
  const all = [...posts.values()];
  writeJson(file, { kind, query, source: url, captured_at, stop_reason: reason, posts: all });
  log(`${name}：讀到 ${posts.size} 篇，停止原因 ${reason} → ${file}`);
  const sum = { kind, query, index: file, read: all.length, hot: 0, new: 0, existing: 0, unjoined: 0, replies: 0, more };
  if (kind === 'saved' || saveHot != null) {
    for (const post of all) {
      if (kind !== 'saved' && (post.likes ?? 0) < saveHot) continue;
      if (post.reply_to) { sum.replies += 1; continue; }
      sum.hot += 1;
      sum[await savePost(path.join(out, post.author.toLowerCase(), post.code), post, captured_at, withVideo, { saved: kind === 'saved' })] += 1;
      if (post.thread_length > 1) sum.unjoined += 1;
    }
    log(`${name}：存 ${sum.hot} 篇（新 ${sum.new}、已有 ${sum.existing}，串文未接 ${sum.unjoined}），回覆略過 ${sum.replies}`);
  }
  console.log(file);
  console.log(`SUMMARY ${JSON.stringify(sum)}`);
}

// A self-thread's later parts load after the page does, before the hook is in. The page links each
// part by its own URL, right after the first one, so open those and join them into one post.
async function threadParts(page, post) {
  if (post.thread_length < 2) return [];
  const codes = await page.evaluate(`() => [...new Set([...document.querySelectorAll('a[href*="/post/"]')]
    .map((a) => new URL(a.href).pathname.match(/^\\/@([^/]+)\\/post\\/([^/]+)/))
    .filter((m) => m && m[1].toLowerCase() === ${JSON.stringify(post.author.toLowerCase())}).map((m) => m[2]))]`);
  const parts = [];
  for (const code of codes.filter((c) => c !== post.code).slice(0, post.thread_length - 1)) {
    await sleep(randomMs(2, 4));
    const part = collectPosts(await open(page, `https://www.threads.com/@${post.author}/post/${code}`), null).get(code);
    if (part) parts.push(part);
  }
  log(`串文 ${post.thread_length} 段，接上 ${parts.length} 段`);
  return parts;
}

function joinThread(post, parts) {
  if (!parts.length) return post;
  return { ...post, text: [post.text, ...parts.map((p) => p.text)].filter(Boolean).join('\n\n'),
    images: [...post.images, ...parts.flatMap((p) => p.images)], videos: [...post.videos, ...parts.flatMap((p) => p.videos)],
    stickers: [...post.stickers, ...parts.flatMap((p) => p.stickers)],
    has_video: post.has_video || parts.some((p) => p.has_video) };
}

// One post: the post itself (self-thread parts joined) plus the replies shown under it.
async function capturePost(page, { author, code, url }, limit, out, withVideo) {
  const posts = collectPosts(await open(page, url), null);
  if (!posts.has(code)) throw new Error('頁面沒有這則貼文（已刪除、私人帳號或未登入）');
  // Read 3× --limit replies, then keep the --limit with the most likes, every reply by the author,
  // and the replies the author answered.
  const read = limit * 3;
  const reason = posts.size - 1 >= read ? 'limit' : await loadMore(page, 'post', null, posts, read + 1);
  const parts = await threadParts(page, posts.get(code));
  const captured_at = new Date().toISOString();
  const post = joinThread(posts.get(code), parts);
  const partCodes = new Set(parts.map((p) => p.code));
  // A reply's page also shows the post it answers, above it; that one is not a comment.
  const parent = post.reply_to ? [...posts.values()].find((p) => p.pk === post.reply_to.pk) || null : null;
  const all = [...posts.values()].filter((p) => p.code !== code && !partCodes.has(p.code) && p !== parent);
  const top = new Set([...all].sort((a, b) => (b.likes ?? 0) - (a.likes ?? 0)).slice(0, limit));
  const answered = new Set(all.filter((p) => p.author === post.author && p.reply_to).map((p) => p.reply_to.pk));
  const replies = all.filter((p) => top.has(p) || p.author === post.author || answered.has(p.pk));
  const dir = path.join(out, post.author.toLowerCase(), code);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'post.md'), markdown(post, captured_at, await saveMedia(dir, post, withVideo), replies, parent));
  // The same replies as data, in page order. reply_to.pk points at the reply it answers, when it is one;
  // files are the downloaded images and stickers, relative to this folder.
  const files = await saveCommentMedia(dir, replies);
  writeJson(path.join(dir, 'comments.json'), { url: post.url, captured_at, comments: replies.map((r) => ({
    url: r.url, pk: r.pk, author: r.author, published_at: r.published_at, likes: r.likes, replies: r.replies,
    text: r.text, files: files[r.code] || [], reply_to: r.reply_to,
  })) });
  log(`@${author}/${code}：${parent ? `回在 @${parent.author}/${parent.code} 底下，` : ''}${replies.length} 則留言，停止原因 ${reason} → ${dir}`);
  console.log(dir);
}

// The post page as a still, from the logged-in Chrome (logged out, Threads covers it with a sign-up box).
const SHOT_PREPARE = `() => {
  const column = document.querySelector('[role=region][aria-label="Column body"]') || document.querySelector('[data-pressable-container="true"]')?.closest('[role=region]');
  if (!column) return false;
  // everything beside the post's column: the menu, the author card, follow suggestions
  for (let e = column; e.parentElement && e !== document.body; e = e.parentElement) {
    for (const other of e.parentElement.children) {
      if (other === e || other.contains(column)) continue;
      const a = other.getBoundingClientRect(), b = column.getBoundingClientRect();
      if (a.right <= b.left + 1 || a.left >= b.right - 1) other.style.setProperty('visibility', 'hidden', 'important');
    }
  }
  for (const box of column.querySelectorAll('[role=textbox], [contenteditable=true]')) {
    let row = box;
    while (row.parentElement && row.parentElement !== column && row.parentElement.getBoundingClientRect().height < 90) row = row.parentElement;
    row.style.setProperty('display', 'none', 'important');
  }
  window.scrollTo(0, 0);
  return true;
}`;
const SHOT_MEASURE = (marks) => `() => {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let text = ''; const where = [];
  for (let n; (n = walker.nextNode());) for (let o = 0; o < n.data.length; o++) if (n.data[o].trim()) { text += n.data[o]; where.push([n, o]); }
  const marks = {};
  for (const q0 of ${JSON.stringify(marks)}) {
    const q = [...q0].filter((c) => c.trim()).join('');
    for (let k = text.indexOf(q); q && k >= 0; k = text.indexOf(q, k + 1)) {
      const range = document.createRange(), end = where[k + q.length - 1];
      range.setStart(...where[k]); range.setEnd(end[0], end[1] + 1);
      const lines = [];
      for (const c of range.getClientRects()) {
        if (c.width <= 1 || c.height <= 1) continue;
        const l = lines.find((l) => Math.abs(l.y - c.top) < c.height / 2);
        if (l) { l.x = Math.min(l.x, c.left); l.x2 = Math.max(l.x2, c.right); l.b = Math.max(l.b, c.bottom); }
        else lines.push({ x: c.left, y: c.top, x2: c.right, b: c.bottom });
      }
      if (!lines.length) continue;
      marks[q0] = lines.map((l) => [l.x, l.y + scrollY, l.x2 - l.x, l.b - l.y]);
      break;
    }
  }
  const reply = [...document.querySelectorAll('[role=textbox]')].some((e) => e.getBoundingClientRect().height > 0);
  return { marks, reply, wall: document.body.innerText.includes('Say more with Threads') };
}`;
async function shootPost(page, { url, code }, png, marks) {
  const DPR = 2, WIDTH = 1280, HEIGHT = 1600, PAD = 4;
  if (!collectPosts(await open(page, url), null).has(code)) throw new Error('頁面沒有這則貼文（已刪除、私人帳號或未登入）');
  // The window is made as tall as the shot before anything is hidden or measured: a shot taller than the window makes
  // Threads lay the page out again, which brings the hidden parts back and moves the text off its marks.
  const size = (height) => page.cdp('Emulation.setDeviceMetricsOverride', { width: WIDTH, height, deviceScaleFactor: DPR, mobile: false });
  const prepare = async () => {
    await sleep(2000);
    if (!(await page.evaluate(SHOT_PREPARE))) throw new Error('找不到貼文那一欄，Threads 版面可能改了');
    await sleep(500);
    return page.evaluate(SHOT_MEASURE(marks));
  };
  await size(HEIGHT);
  try {
    let m = await prepare();
    if (m.wall) throw new Error('被登入牆蓋住，請在該 Chrome 登入 Threads 後重跑');
    const lowest = Math.max(0, ...Object.values(m.marks).flat().map(([, y, , h]) => y + h));
    const height = Math.max(HEIGHT, Math.ceil(lowest + 600));
    await size(height);
    m = await prepare();
    if (m.reply) throw new Error('回覆框藏不掉，會拍到自己的頭像，Threads 版面可能改了');
    const shot = await page.cdp('Page.captureScreenshot', { format: 'png' });
    const after = await page.evaluate(SHOT_MEASURE(marks));
    if (JSON.stringify(after) !== JSON.stringify(m)) throw new Error('拍的時候頁面動了，劃線位置不準，請重跑');
    fs.mkdirSync(path.dirname(png), { recursive: true });
    fs.writeFileSync(png, Buffer.from(shot.data, 'base64'));
    if (marks.length) fs.writeFileSync(`${png}.marks.json`, JSON.stringify(Object.fromEntries(Object.entries(m.marks).map(([q, ls]) => [q, ls.map(([x, y, w, h]) =>
      [Math.round(x * DPR - PAD), Math.round(y * DPR - PAD), Math.round(w * DPR + 2 * PAD), Math.round(h * DPR + 2 * PAD)])]))));
    const missing = marks.filter((q) => !m.marks[q]);
    log(`${png} (${WIDTH * DPR} px wide), marks ${marks.length - missing.length}/${marks.length}${missing.length ? `; not on the page: ${missing.join(' | ')}` : ''}`);
  } finally { await page.cdp('Emulation.clearDeviceMetricsOverride', {}); }
}

function pacer(base) {
  const file = path.join(base, '.pacing.json');
  const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { next_at: 0 };
  return {
    async before() {
      const wait = state.next_at - Date.now();
      if (wait > 0) { log(`休息 ${(wait / 1000).toFixed(1)} 秒`); await sleep(wait); }
    },
    after() { state.next_at = Date.now() + randomMs(30, 90); writeJson(file, state); },
  };
}

async function main() {
  const { values, positionals } = parseArgs({ options: {
    limit: { type: 'string', default: '10' }, out: { type: 'string' }, help: { type: 'boolean' },
    search: { type: 'string', multiple: true, default: [] }, home: { type: 'boolean' }, video: { type: 'boolean' },
    saved: { type: 'boolean' }, 'save-hot': { type: 'string' },
    shot: { type: 'string' }, mark: { type: 'string', multiple: true, default: [] },
  }, allowPositionals: true });
  if (values.help || (!positionals.length && !values.search.length && !values.home && !values.saved)) { console.log(fs.readFileSync(__filename, 'utf8').split(' */')[0].replace(/^.*\/\*\*\n/s, '').replace(/^ \* ?/gm, '')); return; }
  const limit = Number(values.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 30) throw new Error('--limit 必須介於 1–30');
  const saveHot = values['save-hot'] === undefined ? undefined : Number(values['save-hot']);
  if (saveHot !== undefined && !(Number.isInteger(saveHot) && saveHot >= 0)) throw new Error('--save-hot 必須是 ≥0 的整數');
  const targets = [
    ...new Map(positionals.map(normalizeTarget).map((t) => [t.url, t])).values(),
    ...values.search.map((q) => ({ kind: 'feed', name: `search-${q.trim()}`, query: q.trim(), url: `https://www.threads.com/search?q=${encodeURIComponent(q.trim())}&serp_type=default` })),
    ...(values.home ? [{ kind: 'feed', name: 'home', url: 'https://www.threads.com/' }] : []),
    ...(values.saved ? [{ kind: 'feed', name: 'saved', url: 'https://www.threads.com/saved' }] : []),
  ];
  if (values.shot && (targets.length !== 1 || targets[0].kind !== 'post')) throw new Error('--shot 一次只拍一個貼文網址');
  if (values.mark.length && !values.shot) throw new Error('--mark 要跟 --shot 一起用');
  const out = path.resolve(values.out || path.join(__dirname, '..', 'output', 'threads'));
  const { BrowserBridge } = await import(pathToFileURL(path.join(OPENCLI_DIR, 'dist/src/browser/bridge.js')).href);
  const page = await new BrowserBridge().connect({ session: SESSION, surface: 'adapter', siteSession: 'persistent', windowMode: process.env.OPENCLI_WINDOW || 'background', idleTimeout: 86400 });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { log('已中斷，保留瀏覽器與已完成資料'); process.exit(signal === 'SIGINT' ? 130 : 143); });
  const pace = pacer(path.join(__dirname, '..', 'output', 'threads'));
  const run = { profile: captureProfile, feed: captureFeed, post: capturePost };
  for (const target of targets) {
    await pace.before();
    try { await (values.shot ? shootPost(page, target, path.resolve(values.shot), values.mark) : run[target.kind](page, target, limit, out, values.video, saveHot)); } finally { pace.after(); }
  }
}

module.exports = { normalizeAccount, normalizeTarget, collectPosts, findProfile, markdown };
if (require.main === module) main().catch((error) => { log(error.message); process.exitCode = 1; });
