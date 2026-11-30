// Analytics for the admin's own connected social accounts: profile stats, recent posts with engagement,
// mentions, and a daily follower history. Everything comes from each platform's official API with the token
// stored when the admin signed in (Accounts tab). Results are cached so the paid X API is called sparingly.
'use strict';
const fs = require('fs');
const path = require('path');

const DAY = 86400000;
const strip = h => String(h || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>\s*<p>/gi, '\n\n').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();

async function api(url, token, extra = {}) {
  const r = await fetch(url, { headers: Object.assign({ Authorization: 'Bearer ' + token, 'User-Agent': process.env.SCAVENGE_USER_AGENT || 'Scavenge/1.0' }, extra), signal: AbortSignal.timeout(20000) });
  const txt = await r.text(); let j = null; try { j = JSON.parse(txt); } catch {}
  if (!r.ok) { const e = new Error((j && (j.detail || j.title || j.error_description || j.message || (j.errors && j.errors[0] && j.errors[0].message) || j.error)) || ('HTTP ' + r.status)); e.status = r.status; e.body = j; throw e; }
  return j;
}

// ---------------------------------------------------------------- X
async function x(a, opt) {
  const H = 'https://api.x.com/2', warn = [];
  let me;
  try { me = (await api(`${H}/users/me?user.fields=public_metrics,profile_image_url,created_at,description,verified`, a.token)).data; }
  catch (e) {
    if (e.status === 402 || e.status === 403 || /credit|enroll|client-not|tier|payment/i.test(e.message))
      throw Object.assign(new Error('X refused the request: ' + e.message + '. The X API is pay-per-use: add credits to your app in the X developer console (console.x.com), then refresh.'), { code: 402 });
    throw e;
  }
  const since = new Date(Date.now() - Math.min(29, opt.days) * DAY).toISOString();
  const want = Math.min(opt.limit, 200), posts = [];
  let pageTok = null, nonPublic = true;
  while (posts.length < want) {
    const fields = 'created_at,public_metrics,entities,conversation_id' + (nonPublic ? ',non_public_metrics' : '');
    const u = `${H}/users/${me.id}/tweets?max_results=${Math.min(100, Math.max(5, want - posts.length))}&exclude=retweets&start_time=${since}&tweet.fields=${fields}${pageTok ? '&pagination_token=' + pageTok : ''}`;
    let j;
    try { j = await api(u, a.token); }
    catch (e) { if (nonPublic && (e.status === 400 || e.status === 403)) { nonPublic = false; warn.push('Private metrics (impressions, profile and link clicks) were not available; showing public counts.'); continue; } throw e; }
    for (const t of j.data || []) {
      const pm = t.public_metrics || {}, np = t.non_public_metrics || {};
      posts.push({ id: t.id, text: t.text, ts: Date.parse(t.created_at), url: `https://x.com/${me.username}/status/${t.id}`,
        likes: pm.like_count || 0, reposts: pm.retweet_count || 0, replies: pm.reply_count || 0, quotes: pm.quote_count || 0, bookmarks: pm.bookmark_count || 0,
        impressions: np.impression_count != null ? np.impression_count : pm.impression_count != null ? pm.impression_count : null,
        profileClicks: np.user_profile_clicks != null ? np.user_profile_clicks : null, linkClicks: np.url_link_clicks != null ? np.url_link_clicks : null,
        reply: t.conversation_id && t.conversation_id !== t.id,
        tags: ((t.entities && t.entities.hashtags) || []).map(h => '#' + h.tag) });
    }
    pageTok = j.meta && j.meta.next_token; if (!pageTok) break;
  }
  let mentions = [];
  if (opt.mentions) {
    try {
      const j = await api(`${H}/users/${me.id}/mentions?max_results=${Math.max(5, Math.min(100, opt.mentions))}&tweet.fields=created_at,public_metrics,author_id&expansions=author_id&user.fields=username,name,public_metrics`, a.token);
      const users = new Map(((j.includes && j.includes.users) || []).map(u => [u.id, u]));
      mentions = (j.data || []).map(t => { const u = users.get(t.author_id) || {}; return { id: t.id, text: t.text, ts: Date.parse(t.created_at), author: u.username ? '@' + u.username : t.author_id, authorName: u.name, authorFollowers: u.public_metrics && u.public_metrics.followers_count, likes: (t.public_metrics || {}).like_count || 0, url: `https://x.com/${u.username || 'i'}/status/${t.id}` }; });
    } catch (e) { warn.push('Mentions unavailable: ' + e.message); }
  }
  const pm = me.public_metrics || {};
  const cost = 0.01 + posts.length * 0.001 + mentions.length * 0.005;
  return { profile: { name: me.name, handle: '@' + me.username, avatar: me.profile_image_url, url: 'https://x.com/' + me.username, bio: me.description, since: me.created_at, verified: me.verified },
    stats: { followers: pm.followers_count, following: pm.following_count, posts: pm.tweet_count, listed: pm.listed_count, likesGiven: pm.like_count },
    posts, mentions, metric: 'impressions', warnings: warn, cost: { usd: +cost.toFixed(3), note: `Approx. X API usage for this refresh: 1 profile read, ${posts.length} owned post reads, ${mentions.length} mention reads (pay-per-use rates).` } };
}

// ---------------------------------------------------------------- Bluesky
async function bluesky(a, opt) {
  const S = 'https://bsky.social/xrpc', did = a.remoteId;
  const p = await api(`${S}/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`, a.token);
  const posts = []; let cursor = null; const since = Date.now() - opt.days * DAY;
  while (posts.length < opt.limit) {
    const j = await api(`${S}/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(did)}&limit=100&filter=posts_with_replies${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`, a.token);
    let old = false;
    for (const it of j.feed || []) {
      if (it.reason || it.post.author.did !== did) continue;
      const ts = Date.parse(it.post.record.createdAt || it.post.indexedAt); if (ts < since) { old = true; continue; }
      const rk = it.post.uri.split('/').pop();
      posts.push({ id: it.post.uri, text: it.post.record.text || '', ts, url: `https://bsky.app/profile/${p.handle}/post/${rk}`, likes: it.post.likeCount || 0, reposts: it.post.repostCount || 0, replies: it.post.replyCount || 0, quotes: it.post.quoteCount || 0, impressions: null, reply: !!it.post.record.reply,
        tags: ((it.post.record.facets || []).flatMap(f => f.features || []).filter(f => f.tag).map(f => '#' + f.tag)) });
    }
    cursor = j.cursor; if (!cursor || old) break;
  }
  let mentions = [];
  if (opt.mentions) {
    try {
      const n = await api(`${S}/app.bsky.notification.listNotifications?limit=${Math.min(100, opt.mentions)}`, a.token);
      mentions = (n.notifications || []).filter(x => x.reason === 'mention' || x.reason === 'reply' || x.reason === 'quote').map(x => ({ id: x.uri, text: (x.record && x.record.text) || '', ts: Date.parse(x.indexedAt), author: '@' + x.author.handle, authorName: x.author.displayName, url: `https://bsky.app/profile/${x.author.handle}/post/${x.uri.split('/').pop()}` }));
    } catch (e) {}
  }
  return { profile: { name: p.displayName || p.handle, handle: '@' + p.handle, avatar: p.avatar, url: 'https://bsky.app/profile/' + p.handle, bio: p.description },
    stats: { followers: p.followersCount, following: p.followsCount, posts: p.postsCount }, posts, mentions, metric: null, warnings: ['Bluesky does not publish view counts; engagement is likes, reposts, replies and quotes.'] };
}

// ---------------------------------------------------------------- Mastodon
async function mastodon(a, opt) {
  const B = `https://${a.instance}/api/v1`;
  const me = await api(`${B}/accounts/verify_credentials`, a.token);
  const posts = []; let max = ''; const since = Date.now() - opt.days * DAY;
  while (posts.length < opt.limit) {
    const list = await api(`${B}/accounts/${me.id}/statuses?limit=40&exclude_reblogs=true${max ? '&max_id=' + max : ''}`, a.token);
    if (!list.length) break; let old = false;
    for (const s of list) {
      const ts = Date.parse(s.created_at); if (ts < since) { old = true; continue; }
      posts.push({ id: s.id, text: strip(s.content), ts, url: s.url, likes: s.favourites_count || 0, reposts: s.reblogs_count || 0, replies: s.replies_count || 0, quotes: 0, impressions: null, reply: !!s.in_reply_to_id, tags: (s.tags || []).map(t => '#' + t.name) });
    }
    max = list[list.length - 1].id; if (old) break;
  }
  let mentions = [];
  if (opt.mentions) {
    try { mentions = (await api(`${B}/notifications?types[]=mention&limit=${Math.min(40, opt.mentions)}`, a.token)).map(n => ({ id: n.id, text: strip(n.status && n.status.content), ts: Date.parse(n.created_at), author: '@' + n.account.acct, authorName: n.account.display_name, url: n.status && n.status.url })); } catch (e) {}
  }
  return { profile: { name: me.display_name || me.username, handle: '@' + me.acct + '@' + a.instance, avatar: me.avatar, url: me.url, bio: strip(me.note) },
    stats: { followers: me.followers_count, following: me.following_count, posts: me.statuses_count }, posts, mentions, metric: null, warnings: ['Mastodon does not publish view counts; engagement is favourites, boosts and replies.'] };
}

// ---------------------------------------------------------------- YouTube
async function youtube(a, opt) {
  const Y = 'https://www.googleapis.com/youtube/v3';
  const ch = ((await api(`${Y}/channels?part=snippet,statistics,contentDetails&mine=true`, a.token)).items || [])[0];
  if (!ch) throw Object.assign(new Error('This Google account has no YouTube channel.'), { code: 404 });
  const up = ch.contentDetails.relatedPlaylists.uploads;
  const items = (await api(`${Y}/playlistItems?part=contentDetails&maxResults=50&playlistId=${up}`, a.token)).items || [];
  const ids = items.map(i => i.contentDetails.videoId).slice(0, 50);
  const vids = ids.length ? (await api(`${Y}/videos?part=snippet,statistics&id=${ids.join(',')}`, a.token)).items || [] : [];
  const since = Date.now() - opt.days * DAY;
  const posts = vids.map(v => ({ id: v.id, text: v.snippet.title, ts: Date.parse(v.snippet.publishedAt), url: 'https://youtu.be/' + v.id, likes: +v.statistics.likeCount || 0, reposts: 0, replies: +v.statistics.commentCount || 0, quotes: 0, impressions: +v.statistics.viewCount || 0, tags: (v.snippet.tags || []).slice(0, 6).map(t => '#' + t.replace(/\s+/g, '')) }))
    .filter(p => p.ts >= since);
  const s = ch.statistics;
  return { profile: { name: ch.snippet.title, handle: ch.snippet.customUrl || ch.snippet.title, avatar: ch.snippet.thumbnails && ch.snippet.thumbnails.default && ch.snippet.thumbnails.default.url, url: 'https://www.youtube.com/channel/' + ch.id, bio: ch.snippet.description },
    stats: { followers: s.hiddenSubscriberCount ? null : +s.subscriberCount, posts: +s.videoCount, views: +s.viewCount }, posts, mentions: [], metric: 'views', warnings: posts.length ? [] : ['No videos uploaded in this period.'] };
}

// ---------------------------------------------------------------- Reddit
async function reddit(a, opt) {
  const R = 'https://oauth.reddit.com';
  const me = await api(`${R}/api/v1/me`, a.token);
  const j = await api(`${R}/user/${encodeURIComponent(me.name)}/submitted?limit=100&raw_json=1`, a.token);
  const since = Date.now() - opt.days * DAY;
  const posts = ((j.data && j.data.children) || []).map(c => c.data).filter(d => d.created_utc * 1000 >= since).map(d => ({ id: d.id, text: d.title + (d.selftext ? '\n' + d.selftext.slice(0, 280) : ''), ts: d.created_utc * 1000, url: 'https://www.reddit.com' + d.permalink, likes: d.score || 0, reposts: d.num_crossposts || 0, replies: d.num_comments || 0, quotes: 0, impressions: d.view_count || null, tags: ['r/' + d.subreddit] }));
  return { profile: { name: me.name, handle: 'u/' + me.name, avatar: (me.icon_img || '').split('?')[0], url: 'https://www.reddit.com/user/' + me.name },
    stats: { followers: me.subreddit && me.subreddit.subscribers, karma: me.total_karma, posts: null }, posts, mentions: [], metric: null, warnings: ['Reddit "likes" here are post scores (upvotes minus downvotes); tags are the communities you posted in.'] };
}

const FETCH = { x, bluesky, mastodon, youtube, reddit };

function createAccountStats({ dataDir, accounts }) {
  const file = path.join(dataDir, 'accstats.json');
  let hist = {}; try { hist = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  const cache = new Map();
  function remember(id, followers) {
    if (followers == null) return;
    const d = new Date().toISOString().slice(0, 10), h = hist[id] = hist[id] || [];
    const last = h[h.length - 1]; if (last && last.d === d) last.f = followers; else h.push({ d, f: followers });
    if (h.length > 400) h.splice(0, h.length - 400);
    try { fs.writeFileSync(file, JSON.stringify(hist)); } catch {}
  }
  async function get(id, { refresh = false, days = 30, limit = 100, mentions = 25 } = {}) {
    const key = id + '|' + days;
    const c = cache.get(key);
    if (!refresh && c && Date.now() - c.fetchedAt < 15 * 60000) return Object.assign({}, c, { cached: true });
    const list = accounts.listRaw ? accounts.listRaw() : [];
    const meta = list.find(a => a.id === id);
    if (!meta) throw Object.assign(new Error('No such connected account.'), { code: 404 });
    const fn = FETCH[meta.platform];
    if (!fn) throw Object.assign(new Error(`Analytics for ${meta.platform === 'facebook' ? 'Facebook / Instagram' : meta.platform === 'linkedin' ? 'LinkedIn' : meta.platform} accounts are not available yet; X, Bluesky, Mastodon, YouTube and Reddit are supported.`), { code: 400 });
    const cred = (await accounts.forPlatform(meta.platform)).find(x => x.account.id === id);
    if (!cred) throw Object.assign(new Error('This account needs to be reconnected (its sign-in expired). Open Accounts and connect it again.'), { code: 409 });
    try {
      const r = await fn({ token: cred.token, instance: cred.instance, remoteId: cred.remoteId }, { days: Math.max(1, Math.min(90, days)), limit: Math.max(10, Math.min(200, limit)), mentions: Math.max(0, Math.min(100, mentions)) });
      remember(id, r.stats.followers);
      const out = Object.assign({ id, platform: meta.platform, days, fetchedAt: Date.now(), history: hist[id] || [] }, r);
      cache.set(key, out);
      return out;
    } catch (e) {
      if (e.status === 401) { cred.fail(e); throw Object.assign(new Error('The platform rejected the stored sign-in. Reconnect this account in Accounts.'), { code: 409 }); }
      throw Object.assign(e, { code: e.code || (e.status >= 400 && e.status < 600 ? 502 : 500) });
    }
  }
  return { get, supported: Object.keys(FETCH) };
}

module.exports = { createAccountStats, FETCH, strip };
