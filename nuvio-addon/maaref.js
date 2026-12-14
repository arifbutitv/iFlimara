'use strict';
const cheerio = require('cheerio');
const { normalize } = require('./kawthar');
const BASE = 'https://almaaref.ch';
const PREFIX = 'maaref:series:';
const digits = value => String(value).replace(/[٠-٩۰-۹]/g, c => String(c.charCodeAt(0) - (c >= '۰' ? 1776 : 1632)));
function text(html) {
  const $ = cheerio.load(html || '');
  $('script,style').remove();
  $('p,div,h1,h2,h3,h4,li,br').each((_, e) => $(e).append('\n'));
  return $.root().text().split('\n').map(x => x.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n').trim();
}
function pageUrl(value) {
  try {
    const u = new URL(value, BASE);
    return u.origin === BASE && /^\/videos\/[^/]+\/$/.test(u.pathname) ? u.href : undefined;
  } catch { return undefined; }
}
function episodeNumber(title) {
  const value = digits(title);
  const explicit = /(?:الحلقة|حلقه|حلقة)\s*[-:ـ]?\s*(\d+)/.exec(value);
  const trailing = /[-–—|:]\s*(\d+)(?=\s*[-–—|:]|\s*$)/.exec(value);
  const number = Number((explicit || trailing)?.[1]);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}
function groupEpisodes(rows) {
  const groups = new Map(), seen = new Set();
  for (const row of rows) {
    if (!Number.isSafeInteger(row.id) || seen.has(row.id)) continue;
    const title = text(row.title?.rendered), website = pageUrl(row.link);
    if (!title || !website) continue;
    const terms = (row._embedded?.['wp:term'] || []).flat().filter(t =>
      t.taxonomy === 'series' && Number.isSafeInteger(t.id) && row.series?.includes(t.id));
    // Missing taxonomy is a failed observation, not permission to merge unrelated titles.
    if (!terms.length) throw new Error(`Maaref series taxonomy missing for episode ${row.id}`);
    seen.add(row.id);
    const poster = row._embedded?.['wp:featuredmedia']?.[0]?.source_url;
    for (const term of terms) {
      if (!text(term.name)) throw new Error('Maaref series name missing');
      if (!groups.has(term.id)) groups.set(term.id, { key: term.id, name: text(term.name), episodes: [] });
      groups.get(term.id).episodes.push({ key: row.id, title, website, poster,
        number: episodeNumber(title), description: text(row.content?.rendered).split(/\nشاهد\s+[أا]يض[^\n]*\n/)[0].trim() || text(row.excerpt?.rendered) || undefined });
    }
  }
  for (const group of groups.values()) {
    group.poster = group.episodes[0].poster;
    group.episodes.sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity) || a.key - b.key);
    // Display ordinals for unnumbered videos keep clients that require episode integers compatible.
    // IDs and titles always retain the original source identity and wording.
    let ordinal = Math.max(0, ...group.episodes.map(e => e.number || 0));
    for (const episode of group.episodes) episode.displayNumber = episode.number || ++ordinal;
  }
  return [...groups.values()];
}
async function request(path, json = true) {
  const u = new URL(path, BASE);
  if (u.origin !== BASE || !(u.pathname.startsWith('/wp-json/wp/v2/') || pageUrl(u.href))) throw new Error('Invalid Maaref upstream');
  const r = await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`Maaref HTTP ${r.status}`);
  return json ? { data: await r.json(), pages: Number(r.headers.get('x-wp-totalpages')) || 1 } : r.text();
}
function playback(html) {
  const $ = cheerio.load(html), urls = new Map();
  // Read player elements only, excluding unrelated YouTube social links and recommendations.
  $('video[src],video source[src],iframe[src],iframe[data-lazy-src],.premium-video-box-video-container[data-src]').each((_, el) => {
    const value = $(el).attr('src') || $(el).attr('data-lazy-src') || $(el).attr('data-src');
    try {
      const u = new URL(value, BASE);
      if (u.protocol !== 'https:' || u.username || u.password || u.port) return;
      if (['www.youtube.com', 'youtube.com', 'www.youtube-nocookie.com'].includes(u.hostname)) {
        const id = /^\/embed\/([A-Za-z0-9_-]{11})$/.exec(u.pathname)?.[1];
        if (id) urls.set(id, { name: 'المعارف — YouTube', title: 'فتح الحلقة في YouTube', externalUrl: `https://www.youtube.com/watch?v=${id}` });
      } else if ((['almaaref.ch', 'almaareftv.net', 'www.almaareftv.net'].includes(u.hostname) || u.hostname.endsWith('.almaaref.ch') || u.hostname.endsWith('.zeuscdn724.com')) && /\.(mp4|m3u8|mpd)$/i.test(u.pathname)) {
        urls.set(u.href, { name: 'المعارف', title: 'تشغيل مباشر', url: u.href });
      }
    } catch { /* An unrelated or malformed player must not become a stream. */ }
  });
  return [...urls.values()].sort((a, b) => Number(Boolean(b.url)) - Number(Boolean(a.url))).flatMap(stream => {
    if (!stream.externalUrl) return [stream];
    const id = new URL(stream.externalUrl).searchParams.get('v');
    return [stream, { name: 'المعارف — TizenTubeCobalt', title: 'فتح الحلقة في TizenTubeCobalt', externalUrl: `/open/tizentube/${id}` }];
  });
}
function createMaarefProvider(read = request, now = Date.now) {
  let previous, until = 0, inFlight;
  const players = new Map();
  async function index() {
    if (previous && now() < until) return previous;
    if (!inFlight) inFlight = (async () => {
      try {
        const categories = (await read('/wp-json/wp/v2/video_category?slug=series')).data;
        const category = categories?.find(x => x.slug === 'series')?.id;
        if (!Number.isSafeInteger(category)) throw new Error('Maaref series category missing');
        const path = `/wp-json/wp/v2/videos?video_category=${category}&per_page=100&_embed=wp:term,wp:featuredmedia&_fields=id,link,title,content,excerpt,series,_links,_embedded&orderby=date&order=desc&page=`;
        const first = await read(path + '1');
        if (!Array.isArray(first.data) || !Number.isInteger(first.pages) || first.pages < 1 || first.pages > 100) throw new Error('Invalid Maaref pagination');
        const rows = [...first.data];
        for (let page = 2; page <= first.pages; page += 2) {
          const batch = await Promise.all(Array.from({ length: Math.min(2, first.pages - page + 1) }, (_, i) => read(path + (page + i))));
          for (const response of batch) {
            if (!Array.isArray(response.data)) throw new Error('Invalid Maaref page');
            rows.push(...response.data);
          }
        }
        const next = groupEpisodes(rows);
        if (!next.length) throw new Error('Maaref returned no series');
        previous = next; until = now() + 600000;
        return next;
      } catch (error) {
        if (!previous) throw error;
        until = now() + 60000;
        console.error('Maaref refresh kept previous catalog:', error.message);
        return previous;
      } finally { inFlight = undefined; }
    })();
    return inFlight;
  }
  const parse = (type, id) => type === 'series' && /^maaref:series:(\d+)(?::1:(\d+))?$/.exec(id);
  function meta(group) {
    return { id: PREFIX + group.key, type: 'series', name: group.name, poster: group.poster,
      posterShape: 'landscape', language: 'العربية', website: `${BASE}/?_video_categories=series` };
  }
  return {
    async catalog(type, extra = {}) {
      if (type !== 'series') return [];
      const search = normalize(extra.search || ''), skip = Math.max(0, Math.trunc(Number(extra.skip) || 0));
      return (await index()).filter(g => !search || normalize(g.name).includes(search) || g.episodes.some(e => normalize(e.title).includes(search)))
        .slice(skip, skip + 100).map(meta);
    },
    async detail(type, id) {
      const match = parse(type, id); if (!match || match[2]) return null;
      const group = (await index()).find(g => g.key === Number(match[1]));
      if (!group) return null;
      return { meta: { ...meta(group), videos: group.episodes.map(e => ({ id: `${id}:1:${e.key}`,
        title: e.title, season: 1, episode: e.displayNumber, thumbnail: e.poster, overview: e.description, description: e.description })) } };
    },
    async streams(type, id) {
      const match = parse(type, id); if (!match?.[2]) return [];
      const group = (await index()).find(g => g.key === Number(match[1]));
      const episode = group?.episodes.find(e => e.key === Number(match[2]));
      if (!episode) return [];
      if (players.get(episode.key)?.until > now()) return players.get(episode.key).promise;
      const promise = read(episode.website, false).then(playback);
      if (players.size >= 200) players.delete(players.keys().next().value);
      players.set(episode.key, { until: now() + 300000, promise });
      try { return await promise; } catch (error) { players.delete(episode.key); throw error; }
    },
  };
}
module.exports = { createMaarefProvider, groupEpisodes, episodeNumber, playback };
