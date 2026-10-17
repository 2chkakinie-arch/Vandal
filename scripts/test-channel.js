'use strict';
/** Focused channel resolution/parsing regression tests (no external network). */
process.env.VANDAL_NO_PROXY = '1';

const assert = require('node:assert/strict');
const http = require('node:http');
const {
  normalizeChannelTarget,
  channelIdFromResponse,
  channelIdFromHtml,
  parseChannelHeader,
  parseChannelTabs,
  parseChannelResponse,
  parseChannelContinuation,
} = require('../server/channel');
const { parseChannelRenderer, parseLockup } = require('../server/parse');
const { gocore } = require('../server/gocore');
const { fetchText } = require('../server/transport');
const it = require('../server/innertube');

const channelId = 'UC' + 'a'.repeat(22);
const videoId = 'dQw4w9WgXcQ';
let passed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (error) { console.error('  FAIL ' + name + ': ' + error.message); throw error; }
}
async function checkAsync(name, fn) {
  try { await fn(); passed++; console.log('  ok  ' + name); }
  catch (error) { console.error('  FAIL ' + name + ': ' + error.message); throw error; }
}

function channelBrowseResponse({ includeHeader = true, params = null } = {}) {
  const tab = {
    tabRenderer: {
      title: params ? '動画' : 'ホーム',
      selected: true,
      endpoint: { browseEndpoint: { params: params || 'home-param' } },
      content: {
        sectionListRenderer: {
          contents: [{
            itemSectionRenderer: {
              contents: [{
                gridVideoRenderer: {
                  videoId,
                  title: { simpleText: 'Test video' },
                  thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/' + videoId + '/hqdefault.jpg' }] },
                  ownerText: { simpleText: 'Test channel' },
                },
              }],
            },
          }, {
            continuationItemRenderer: {
              continuationEndpoint: { continuationCommand: { token: 'next-page-token-long-enough' } },
            },
          }],
        },
      },
    },
  };
  return {
    ...(includeHeader ? {
      header: {
        pageHeaderViewModel: {
          title: { content: 'Sample Channel' },
          image: { decoratedAvatarViewModel: { avatar: { avatarViewModel: { image: { sources: [{ url: 'https://example.test/avatar.jpg' }] } } } } },
          metadata: { contentMetadataViewModel: { metadataRows: [{ metadataParts: [{ text: { content: '@sample' } }, { text: { content: '1.2万人登録者' } }] }] } },
        },
      },
    } : {}),
    contents: { singleColumnBrowseResultsRenderer: { tabs: [tab] } },
  };
}

check('normalizes canonical UC channel IDs without network lookup', () => {
  assert.equal(normalizeChannelTarget(channelId).id, channelId);
});
check('normalizes @handle and channel URL variants', () => {
  assert.equal(normalizeChannelTarget('@Sample').path, '/@Sample');
  assert.equal(normalizeChannelTarget('https://www.youtube.com/@Sample/videos?view=0').path, '/@Sample');
  assert.equal(normalizeChannelTarget('youtube.com/channel/' + channelId).id, channelId);
  assert.equal(normalizeChannelTarget('/channel/@Sample').path, '/@Sample');
  assert.equal(normalizeChannelTarget('https://www.youtube.com/c/LegacyName').path, '/c/LegacyName');
  assert.equal(normalizeChannelTarget('https://www.youtube.com/user/OldName/videos').path, '/user/OldName');
  assert.equal(normalizeChannelTarget('https://example.com/@Sample'), null);
});
check('resolves channel IDs from InnerTube resolve_url endpoint shapes', () => {
  const target = normalizeChannelTarget('@sample');
  assert.equal(channelIdFromResponse({ endpoint: { browseEndpoint: { browseId: channelId, canonicalBaseUrl: '/@sample' } } }, target), channelId);
  assert.equal(channelIdFromResponse({ metadata: { channelMetadataRenderer: { externalId: channelId } } }, target), channelId);
});
check('parses channel IDs from current and legacy HTML markers', () => {
  const target = normalizeChannelTarget('@sample');
  assert.equal(channelIdFromHtml('<meta property="og:url" content="https://www.youtube.com/channel/' + channelId + '">', target), channelId);
  assert.equal(channelIdFromHtml('{"channelMetadataRenderer":{"title":"Sample","externalId":"' + channelId + '"}}', target), channelId);
  assert.equal(channelIdFromHtml('{"browseId":"' + channelId + '","canonicalBaseUrl":"/@sample"}', target), channelId);
});
check('parses channel header, tabs, first page items and continuation', () => {
  const response = channelBrowseResponse();
  const header = parseChannelHeader(response);
  assert.equal(header.name, 'Sample Channel');
  assert.equal(header.handle, '@sample');
  assert.equal(header.avatar, 'https://example.test/avatar.jpg');
  const tabs = parseChannelTabs(response);
  assert.equal(tabs[0].title, 'ホーム');
  assert.equal(tabs[0].selected, true);
  const page = parseChannelResponse(response);
  assert.equal(page.hasChannelData, true);
  assert.equal(page.items[0].id, videoId);
  assert.equal(page.continuation, 'next-page-token-long-enough');
  const next = parseChannelContinuation({ onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: [response.contents.singleColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.sectionListRenderer.contents[0]] } }] });
  assert.equal(next.items[0].id, videoId);
});
check('parses legacy channel renderers and modern search channel lockups', () => {
  const renderer = parseChannelRenderer({
    channelId,
    title: { simpleText: 'Sample' },
    navigationEndpoint: { browseEndpoint: { canonicalBaseUrl: '/@sample/videos' } },
  });
  assert.equal(renderer.handle, '@sample');
  assert.equal(renderer.id, channelId);
  const modern = parseLockup({
    contentId: channelId,
    contentType: 'LOCKUP_CONTENT_TYPE_CHANNEL',
    metadata: { lockupMetadataViewModel: { title: { content: 'Sample' } } },
    rendererContext: { commandContext: { onTap: { innertubeCommand: { browseEndpoint: { browseId: channelId, canonicalBaseUrl: '/@sample' } } } } },
  });
  assert.equal(modern.kind, 'channel');
  assert.equal(modern.handle, '@sample');
  assert.equal(modern.id, channelId);
});

async function testTextTransport() {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('{"channelMetadataRenderer":{"externalId":"' + channelId + '"}}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/channel`;
  try {
    await checkAsync('hedged text fetch accepts validated channel HTML', async () => {
      const text = await fetchText(url, {
        preferProxy: 'direct',
        timeout: 1500,
        accept: (body) => !!channelIdFromHtml(body, normalizeChannelTarget('@sample')),
      });
      assert.ok(text.includes(channelId));
    });
    await checkAsync('text fetch rejects non-channel/bot-wall responses', async () => {
      await assert.rejects(fetchText(url, { preferProxy: 'direct', timeout: 1500, accept: () => false }),
        (error) => error.code === 'INVALID_RESPONSE');
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function testNetworkFlow() {
  const originalHedge = gocore.hedge;
  let calls = [];
  let behavior = 'success';
  gocore.hedge = async (requests) => {
    const request = requests[0];
    const url = new URL(request.url);
    const body = JSON.parse(request.body || '{}');
    const client = request.headers['X-YouTube-Client-Name'];
    calls.push({ endpoint: url.pathname.split('/').pop(), body, client });
    let payload = {};
    if (url.pathname.endsWith('/resolve_url')) {
      payload = { endpoint: { browseEndpoint: { browseId: channelId, canonicalBaseUrl: '/@sample' } } };
    } else if (url.pathname.endsWith('/search')) {
      payload = { responseContext: {} };
    } else if (url.pathname.endsWith('/browse')) {
      if (behavior === 'fallback' && client === '1') payload = {};
      else if (behavior === 'expired' && Object.hasOwn(body, 'continuation')) {
        return { ok: false, status: 400, body: JSON.stringify({ error: { message: 'expired token', status: 'INVALID_ARGUMENT' } }), winner: '0', attempts: [] };
      } else payload = channelBrowseResponse({ params: body.params || null });
    }
    return { ok: true, status: 200, body: JSON.stringify(payload), winner: '0', attempts: [] };
  };

  try {
    it.caches.api.clear();
    await checkAsync('channel handle resolves and loads profile + videos', async () => {
      const page = await it.channel('@sample');
      assert.equal(page.id, channelId);
      assert.equal(page.name, 'Sample Channel');
      assert.equal(page.items[0].id, videoId);
      assert.ok(page.continuation);
      assert.ok(calls.some((call) => call.endpoint === 'resolve_url'));
      assert.ok(calls.some((call) => call.endpoint === 'browse'));
    });

    await checkAsync('channel page cache avoids duplicate browse requests', async () => {
      const before = calls.filter((call) => call.endpoint === 'browse').length;
      const page = await it.channel('@sample');
      const after = calls.filter((call) => call.endpoint === 'browse').length;
      assert.equal(page.id, channelId);
      assert.equal(after, before);
    });

    await checkAsync('empty WEB response retries with Android client', async () => {
      it.caches.api.clear();
      calls = [];
      behavior = 'fallback';
      const page = await it.channel(channelId);
      assert.equal(page.id, channelId);
      assert.ok(calls.some((call) => call.endpoint === 'browse' && call.client === '1'));
      assert.ok(calls.some((call) => call.endpoint === 'browse' && call.client === '3'));
    });

    await checkAsync('expired channel continuation refreshes tab and returns a new token', async () => {
      it.caches.api.clear();
      calls = [];
      behavior = 'expired';
      const result = await it.channel(channelId, { params: 'videos-param', continuation: 'expired-page-token-long-enough' });
      assert.equal(result.reset, true);
      assert.equal(result.items[0].id, videoId);
      assert.ok(result.continuation);
      assert.ok(calls.some((call) => call.endpoint === 'browse' && call.body.params === 'videos-param'));
    });

    await checkAsync('rejects malformed channel URLs before upstream requests', async () => {
      const before = calls.length;
      await assert.rejects(it.channel('https://example.com/not-a-channel'), (error) => error.status === 400);
      assert.equal(calls.length, before);
    });
  } finally {
    gocore.hedge = originalHedge;
    it.caches.api.clear();
  }
}

testTextTransport().then(testNetworkFlow).then(() => {
  console.log(`\n${passed} channel checks passed`);
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
