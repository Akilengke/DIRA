// Account analytics fetchers against mocked platform APIs (no network).
'use strict';
const { FETCH } = require('../server/engine/accstats');
const ok = (c, m) => { if (!c) { console.log('✗ ' + m); process.exitCode = 1; } else console.log('✓ ' + m); };
const now = Date.now(), iso = d => new Date(now - d * 86400000).toISOString();
let routes = [], seen = [];
global.fetch = async (url, o) => {
  seen.push(String(url));
  for (const [re, fn] of routes) if (re.test(url)) { const [status, body] = fn(url, o); return { ok: status < 400, status, text: async () => JSON.stringify(body) }; }
  return { ok: false, status: 404, text: async () => '{"title":"not mocked"}' };
};
(async () => {
  // ---- X: private metrics refused → falls back to public metrics; mentions expanded with authors
  routes = [
    [/users\/me/, () => [200, { data: { id: '42', username: 'ops', name: 'Ops', public_metrics: { followers_count: 1200, following_count: 80, tweet_count: 900, listed_count: 3 } } }]],
    [/users\/42\/tweets.*non_public_metrics/, () => [400, { title: 'Invalid Request', detail: 'non_public_metrics not allowed' }]],
    [/users\/42\/tweets/, () => [200, { data: [{ id: '1', text: 'Flooding on #Nairobi roads', created_at: iso(1), public_metrics: { like_count: 10, retweet_count: 4, reply_count: 2, quote_count: 1, impression_count: 900 }, entities: { hashtags: [{ tag: 'Nairobi' }] } }, { id: '2', text: 'hello', created_at: iso(3), public_metrics: { like_count: 1, retweet_count: 0, reply_count: 0, quote_count: 0, impression_count: 100 } }], meta: {} }]],
    [/users\/42\/mentions/, () => [200, { data: [{ id: '9', text: '@ops great work', created_at: iso(0.5), author_id: '7', public_metrics: { like_count: 2 } }], includes: { users: [{ id: '7', username: 'fan', name: 'Fan', public_metrics: { followers_count: 50 } }] } }]]
  ];
  let r = await FETCH.x({ token: 't' }, { days: 30, limit: 100, mentions: 25 });
  ok(r.stats.followers === 1200 && r.posts.length === 2, 'X profile and posts');
  ok(r.posts[0].impressions === 900 && r.posts[0].tags[0] === '#Nairobi' && r.posts[0].url === 'https://x.com/ops/status/1', 'X post metrics, hashtags and link');
  ok(r.warnings.some(w => /Private metrics/.test(w)), 'X falls back when private metrics are refused');
  ok(r.mentions[0].author === '@fan' && r.mentions[0].authorFollowers === 50, 'X mentions with author');
  ok(r.cost.usd > 0 && /owned post reads/.test(r.cost.note), 'X cost estimate');
  ok(seen.some(u => /start_time=/.test(u)), 'X posts limited to the last 29 days');
  // ---- X: no credits → clear message
  routes = [[/users\/me/, () => [402, { title: 'CreditsDepleted', detail: 'Your enrolled account does not have any credits' }]]];
  try { await FETCH.x({ token: 't' }, { days: 30, limit: 100, mentions: 0 }); ok(false, 'X credits error'); } catch (e) { ok(e.code === 402 && /add credits/.test(e.message), 'X explains missing API credits'); }
  // ---- Bluesky
  routes = [
    [/getProfile/, () => [200, { handle: 'me.bsky.social', displayName: 'Me', followersCount: 300, followsCount: 20, postsCount: 50 }]],
    [/getAuthorFeed/, () => [200, { feed: [{ post: { uri: 'at://did:me/app.bsky.feed.post/abc', author: { did: 'did:me' }, record: { text: 'hi #ai', createdAt: iso(2), facets: [{ features: [{ tag: 'ai' }] }] }, likeCount: 5, repostCount: 1, replyCount: 0, quoteCount: 0 } }, { reason: { $type: 'repost' }, post: { uri: 'x', author: { did: 'other' }, record: {} } }] }]],
    [/listNotifications/, () => [200, { notifications: [{ uri: 'at://did:x/app.bsky.feed.post/q', reason: 'mention', record: { text: '@me nice' }, indexedAt: iso(0.2), author: { handle: 'x.bsky.social' } }, { reason: 'like', uri: 'l', author: { handle: 'y' } }] }]]
  ];
  r = await FETCH.bluesky({ token: 't', remoteId: 'did:me' }, { days: 30, limit: 100, mentions: 25 });
  ok(r.stats.followers === 300 && r.posts.length === 1 && r.posts[0].tags[0] === '#ai' && r.posts[0].url.endsWith('/post/abc'), 'Bluesky profile, own posts only, tags');
  ok(r.mentions.length === 1 && r.mentions[0].author === '@x.bsky.social', 'Bluesky mentions (likes ignored)');
  // ---- Mastodon
  routes = [
    [/verify_credentials/, () => [200, { id: '5', username: 'me', acct: 'me', display_name: 'Me', followers_count: 77, following_count: 3, statuses_count: 10, note: '<p>bio</p>' }]],
    [/accounts\/5\/statuses/, (u) => [200, /max_id/.test(u) ? [] : [{ id: '11', content: '<p>Hello &amp; welcome</p>', created_at: iso(1), favourites_count: 3, reblogs_count: 1, replies_count: 2, url: 'https://m/11', tags: [{ name: 'news' }] }]]],
    [/notifications/, () => [200, []]]
  ];
  r = await FETCH.mastodon({ token: 't', instance: 'mastodon.social' }, { days: 30, limit: 100, mentions: 25 });
  ok(r.stats.followers === 77 && r.posts[0].text === 'Hello & welcome' && r.posts[0].likes === 3, 'Mastodon profile and posts (HTML stripped)');
  console.log(process.exitCode ? 'Account analytics checks FAILED.' : 'Account analytics checks passed.');
})();
