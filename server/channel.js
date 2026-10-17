'use strict';
/**
 * Channel target normalization and tolerant YouTube browse parsers.
 * These helpers are intentionally I/O-free so payload-shape changes can be
 * regression-tested without contacting YouTube.
 */
const { deepFind, textOf, bestThumb, extractItems } = require('./parse');

const CHANNEL_ID = /^UC[\w-]{20,}$/;
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);

function safeDecode(value) {
  try { return decodeURIComponent(value); } catch (_) { return value; }
}

function encodePathPart(value) {
  // Preserve the @ prefix as a readable URL path segment.
  return String(value).split('/').map((part) => encodeURIComponent(part)).join('/').replace(/^%40/i, '@');
}

/**
 * Accept channel IDs, handles, and common YouTube channel URLs. Return null
 * for malformed/unsupported inputs instead of accidentally searching for a
 * garbage handle (the old behavior turned full URLs into @https://...).
 */
function normalizeChannelTarget(input) {
  let raw = String(input == null ? '' : input).trim();
  if (!raw) return null;
  raw = safeDecode(raw).trim();
  if (CHANNEL_ID.test(raw)) {
    return { id: raw, type: 'id', path: '/channel/' + raw, key: 'channel/' + raw.toLowerCase(), searchQuery: '' };
  }

  let pathname = raw;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      if (!YOUTUBE_HOSTS.has(url.hostname.toLowerCase())) return null;
      pathname = url.pathname;
    } catch (_) { return null; }
  } else {
    // Also accept a host without a scheme, as copied from address bars.
    const hostPath = raw.match(/^(?:www\.|m\.|music\.)?youtube\.com(?=\/|$)(.*)$/i);
    if (hostPath) pathname = hostPath[1] || '/';
  }

  pathname = pathname.split(/[?#]/, 1)[0].replace(/\\u0026/gi, '&').replace(/\/+$/, '');
  const parts = pathname.split('/').filter(Boolean).map(safeDecode);
  if (pathname.startsWith('/')) pathname = pathname.slice(1);
  if (!parts.length && pathname) parts.push(safeDecode(pathname));

  const first = String(parts[0] || '');
  const lower = first.toLowerCase();
  if (lower === 'channel') {
    const id = String(parts[1] || '');
    if (CHANNEL_ID.test(id)) {
      return { id, type: 'id', path: '/channel/' + id, key: 'channel/' + id.toLowerCase(), searchQuery: '' };
    }
    // Modern lockup results can express the canonical handle as /channel/@name.
    if (id.startsWith('@') && id.length > 1) {
      const value = id.slice(1);
      const path = '/@' + encodePathPart(value);
      return { id: null, type: 'handle', value, handle: '@' + value, path, key: path.toLowerCase(), searchQuery: '@' + value };
    }
    return null;
  }

  let type = 'handle';
  let value = first;
  let path;
  if (lower === 'user' || lower === 'c') {
    type = lower;
    value = String(parts[1] || '');
    if (!value || value === '.' || value === '..') return null;
    path = '/' + type + '/' + encodePathPart(value);
  } else {
    if (value.startsWith('@')) value = value.slice(1);
    if (!value || value === '.' || value === '..' || value.includes('/')) return null;
    path = '/@' + encodePathPart(value);
  }

  // Do not permit arbitrary schemes, control characters, or nested paths as a handle.
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  const display = type === 'handle' ? '@' + value : value;
  const searchQuery = type === 'handle' ? display : value;
  return {
    id: null,
    type,
    value,
    handle: type === 'handle' ? display : '',
    path,
    key: path.toLowerCase(),
    searchQuery,
  };
}

function normalizedPath(value) {
  const path = String(value || '').replace(/\\u0026/gi, '&').replace(/\\\//g, '/');
  return safeDecode(path).replace(/\/$/, '').toLowerCase();
}

/** Extract the channel's UC ID from a resolve_url InnerTube response. */
function channelIdFromResponse(response, target) {
  if (!response || typeof response !== 'object') return null;
  const wantedPath = target?.path ? normalizedPath(target.path) : '';
  const stack = [response];
  const seen = new Set();
  const candidates = [];
  const exact = [];
  let visited = 0;

  while (stack.length && visited++ < 30000) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const value of node) if (value && typeof value === 'object') stack.push(value);
      continue;
    }

    const channelMeta = node.channelMetadataRenderer;
    const metadataId = channelMeta?.externalId;
    if (CHANNEL_ID.test(String(metadataId || ''))) return metadataId;

    const endpoint = node.browseEndpoint || node.navigationEndpoint?.browseEndpoint;
    const browseId = endpoint?.browseId || node.browseId;
    if (CHANNEL_ID.test(String(browseId || ''))) {
      const canonical = endpoint?.canonicalBaseUrl || node.canonicalBaseUrl || '';
      const candidate = { id: browseId, path: normalizedPath(canonical) };
      if (wantedPath && candidate.path === wantedPath) exact.push(candidate.id);
      else candidates.push(candidate.id);
    }
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (value && typeof value === 'object') stack.push(value);
    }
  }

  return exact[0] || candidates[0] || null;
}

/** Extract the owner channel ID from a YouTube HTML page, tolerating markup changes. */
function channelIdFromHtml(html, target) {
  const source = String(html || '')
    .replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/')
    .replace(/&quot;/gi, '"');
  if (!source) return null;

  // Most channel pages include the canonical ID in channelMetadataRenderer.
  const metadata = source.match(/"channelMetadataRenderer"\s*:\s*\{[\s\S]{0,50000}?"externalId"\s*:\s*"(UC[\w-]{20,})"/i);
  if (metadata) return metadata[1];

  // Search nearby endpoint fields for the canonical URL matching this handle.
  const wantedPath = target?.path ? normalizedPath(target.path) : '';
  const browsePattern = /"browseId"\s*:\s*"(UC[\w-]{20,})"/gi;
  let match;
  while ((match = browsePattern.exec(source))) {
    const nearby = source.slice(match.index, match.index + 1200);
    const canonical = nearby.match(/"canonicalBaseUrl"\s*:\s*"([^"]+)"/i)?.[1];
    if (canonical && wantedPath && normalizedPath(canonical) === wantedPath) return match[1];
  }

  const explicit = source.match(/<meta\b[^>]*\bitemprop=["']channelId["'][^>]*\bcontent=["'](UC[\w-]{20,})["']/i)
    || source.match(/<meta\b[^>]*\bcontent=["'](UC[\w-]{20,})["'][^>]*\bitemprop=["']channelId["']/i)
    || source.match(/<meta\b[^>]*\bproperty=["']og:url["'][^>]*\bcontent=["']https?:\/\/(?:www\.)?youtube\.com\/channel\/(UC[\w-]{20,})/i)
    || source.match(/<link\b[^>]*\brel=["']canonical["'][^>]*\bhref=["']https?:\/\/(?:www\.)?youtube\.com\/channel\/(UC[\w-]{20,})/i)
    || source.match(/"ownerUrls"\s*:\s*\[[^\]]*?https?:\\?\/\\?\/(?:www\\?\.)?youtube\.com\\?\/channel\\?\/(UC[\w-]{20,})/i);
  if (explicit) return explicit[2] || explicit[1];

  // The external ID is normally unique to the requested channel document.
  const ids = [...source.matchAll(/"externalId"\s*:\s*"(UC[\w-]{20,})"/gi)].map((m) => m[1]);
  const unique = [...new Set(ids)];
  if (unique.length === 1) return unique[0];

  // Very old pages sometimes expose only channelId fields.
  const channelIds = [...source.matchAll(/"channelId"\s*:\s*"(UC[\w-]{20,})"/gi)].map((m) => m[1]);
  const uniqueChannels = [...new Set(channelIds)];
  if (uniqueChannels.length === 1) return uniqueChannels[0];
  return null;
}

function imageSources(value) {
  if (Array.isArray(value)) return value;
  return value?.sources || value?.thumbnails || value?.image?.sources || value?.image?.thumbnails || [];
}

function handleFromUrl(value) {
  const match = String(value || '').match(/(?:^|\/)@([^/?#]+)/);
  return match ? '@' + safeDecode(match[1]) : '';
}

function parseChannelHeader(response) {
  const phv = deepFind(response, 'pageHeaderViewModel', 1)?.[0];
  if (phv) {
    const rows = phv.metadata?.contentMetadataViewModel?.metadataRows || [];
    const flat = rows.flatMap((row) => (row.metadataParts || []).map((part) => textOf(part.text)).filter(Boolean));
    const avatar = phv.image?.decoratedAvatarViewModel?.avatar?.avatarViewModel?.image
      || deepFind(phv.image || {}, 'image', 1)?.[0]
      || phv.image;
    const banner = phv.banner?.imageBannerViewModel || deepFind(phv, 'imageBannerViewModel', 1)?.[0];
    const description = textOf(phv.description?.descriptionPreviewViewModel?.description)
      || textOf(phv.description?.descriptionPreviewViewModel?.content)
      || textOf(phv.description);
    return {
      name: textOf(phv.title) || textOf(phv.pageTitle) || '',
      handle: flat.find((text) => text.startsWith('@')) || handleFromUrl(phv.canonicalUrl || phv.url),
      subs: flat.find((text) => /登録者|subscribers?/i.test(text)) || '',
      videos: flat.find((text) => /本の動画|動画|videos?/i.test(text) && !/登録者|subscribers?/i.test(text)) || '',
      description,
      avatar: bestThumb(imageSources(avatar)),
      banner: bestThumb(imageSources(banner?.image || banner)),
      country: '',
    };
  }

  const c4 = deepFind(response, 'c4TabbedHeaderRenderer', 1)?.[0];
  const pageHeader = deepFind(response, 'pageHeaderRenderer', 1)?.[0];
  const metadata = deepFind(response, 'channelMetadataRenderer', 1)?.[0];
  const old = c4 || pageHeader || metadata;
  if (!old) return null;

  const vanity = old.vanityChannelUrl || old.canonicalBaseUrl || old.channelUrl || '';
  return {
    name: textOf(old.title) || textOf(old.pageTitle) || '',
    handle: handleFromUrl(vanity) || textOf(old.channelHandleText),
    subs: textOf(old.subscriberCountText) || textOf(old.subscriberCount),
    videos: textOf(old.videosCountText) || textOf(old.videoCountText) || textOf(old.videosCount),
    description: textOf(old.description) || textOf(old.descriptionText),
    avatar: bestThumb(imageSources(old.avatar)) || bestThumb(imageSources(old.thumbnail)),
    banner: bestThumb(imageSources(old.banner)) || bestThumb(imageSources(old.bannerImage)),
    country: textOf(old.country),
  };
}

function rawChannelTabs(response) {
  const twoColumn = response?.contents?.twoColumnBrowseResultsRenderer?.tabs;
  const singleColumn = response?.contents?.singleColumnBrowseResultsRenderer?.tabs;
  const tabbed = response?.contents?.tabbedBrowseResultsRenderer?.tabs;
  const found = twoColumn || singleColumn || tabbed
    || deepFind(response, 'twoColumnBrowseResultsRenderer', 1)?.[0]?.tabs
    || deepFind(response, 'singleColumnBrowseResultsRenderer', 1)?.[0]?.tabs
    || deepFind(response, 'tabbedBrowseResultsRenderer', 1)?.[0]?.tabs
    || [];
  return Array.isArray(found) ? found : [];
}

function channelTabRenderer(tab) {
  return tab?.tabRenderer || tab?.expandableTabRenderer || tab?.tabViewModel || null;
}

function parseChannelTabs(response, requestedParams) {
  const seen = new Set();
  return rawChannelTabs(response).map((tab) => {
    const renderer = channelTabRenderer(tab);
    if (!renderer) return null;
    const title = textOf(renderer.title) || (typeof renderer.title === 'string' ? renderer.title : '');
    const params = renderer.endpoint?.browseEndpoint?.params
      || renderer.navigationEndpoint?.browseEndpoint?.params
      || null;
    const key = String(params || title);
    if (!title || seen.has(key)) return null;
    seen.add(key);
    return {
      title,
      selected: !!renderer.selected || (!!requestedParams && params === requestedParams),
      params,
    };
  }).filter(Boolean);
}

function channelContentRenderer(response, requestedParams) {
  const tabs = rawChannelTabs(response).map(channelTabRenderer).filter(Boolean);
  const selected = tabs.find((tab) => tab.selected)
    || (requestedParams && tabs.find((tab) => tab.endpoint?.browseEndpoint?.params === requestedParams))
    || (!requestedParams && tabs.find((tab) => /^(ホーム|home)$/i.test(textOf(tab.title))))
    || tabs.find((tab) => tab.content);
  return selected?.content || tabs.find((tab) => tab.content)?.content || null;
}

function parseChannelResponse(response, { params } = {}) {
  const header = parseChannelHeader(response);
  const tabs = parseChannelTabs(response, params);
  const content = channelContentRenderer(response, params);
  const parsed = extractItems(content || response);
  const items = uniqueItems(parsed.items);
  return {
    header,
    tabs,
    items,
    continuation: parsed.continuation || null,
    hasChannelData: !!header || tabs.length > 0 || items.length > 0,
  };
}

function uniqueItems(items) {
  const seen = new Set();
  return (items || []).filter((item) => {
    if (!item) return false;
    const key = item.kind + ':' + (item.id || item.url || item.title || '');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function parseChannelContinuation(response) {
  const parsed = extractItems(response);
  return { items: uniqueItems(parsed.items), continuation: parsed.continuation || null };
}

module.exports = {
  CHANNEL_ID,
  normalizeChannelTarget,
  channelIdFromResponse,
  channelIdFromHtml,
  parseChannelHeader,
  parseChannelTabs,
  parseChannelResponse,
  parseChannelContinuation,
};
