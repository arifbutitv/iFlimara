const test = require('node:test');
const assert = require('node:assert/strict');
const { createMaarefProvider, groupEpisodes, episodeNumber, playback } = require('../maaref');
function row(id, number, term = 2759, description = '<p>قصة الحلقة <strong>بتفاصيلها</strong>.</p>') {
  return { id, link: `https://almaaref.ch/videos/episode-${id}/`, title: { rendered: `ألوان &#8211; الجزء الخامس - ${number}- عنوان الحلقة` },
    content: { rendered: description }, excerpt: { rendered: '<p>نبذة قصيرة</p>' }, series: [term],
    _embedded: { 'wp:term': [[{ id: term, taxonomy: 'series', name: 'ألوان - الجزء الخامس' }]],
      'wp:featuredmedia': [{ source_url: 'https://almaaref.ch/poster.jpg' }] } };
}
test('Maaref groups by source taxonomy identity, sorts Arabic episode numbers and retains descriptions', () => {
  const first = row(1, '٢'), second = row(2, 1), sameTitleDifferentSeries = row(3, 1, 999);
  const groups = groupEpisodes([first, second, first, sameTitleDifferentSeries]);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups[0].episodes.map(e => e.key), [2, 1]);
  assert.equal(groups[0].episodes[0].description, 'قصة الحلقة بتفاصيلها.');
  assert.equal(groupEpisodes([row(7, 1, 2759, '')])[0].episodes[0].description, 'نبذة قصيرة');
  assert.equal(episodeNumber('مسلسل التفاني والإيثار – ۱۲'), 12);
  assert.equal(episodeNumber('الحلقة ٣٠ الأخيرة'), 30);
  assert.equal(episodeNumber('ألوان – الجزء الرابع- 5 – أذان'), 5);
  assert.equal(episodeNumber('ألوان – الجزء الخامس'), undefined);
  assert.throws(() => groupEpisodes([{ ...first, _embedded: {} }]), /taxonomy/);
});
test('Maaref fetches all source pages, paginates grouped series, searches and atomically keeps a good index on failure', async () => {
  let time = 0, fail = false, calls = 0, active = 0, max = 0;
  const p = createMaarefProvider(async path => {
    calls++;
    if (path.includes('video_category?')) return { data: [{ id: 1963, slug: 'series' }] };
    if (fail && path.endsWith('3')) throw Error('source down');
    active++; max = Math.max(max, active);
    await new Promise(resolve => setImmediate(resolve)); active--;
    if (path.endsWith('1')) return { pages: 3, data: [row(1, 2), row(2, 1)] };
    if (path.endsWith('2')) return { data: Array.from({ length: 100 }, (_, i) => row(i + 100, 1, i + 1000)) };
    return { data: [row(3, 3)] };
  }, () => time);
  const [list, duplicate] = await Promise.all([p.catalog('series'), p.catalog('series')]);
  assert.equal(calls, 4); assert.equal(list.length, 100); assert.deepEqual(duplicate, list);
  assert.equal(max, 2);
  assert.equal((await p.catalog('series', { skip: 100 })).length, 1);
  assert.equal((await p.catalog('series', { search: 'الوان' })).length, 100);
  const meta = (await p.detail('series', 'maaref:series:2759')).meta;
  assert.deepEqual(meta.videos.map(v => v.episode), [1, 2, 3]);
  assert.equal(meta.videos[0].overview, 'قصة الحلقة بتفاصيلها.');
  assert.equal(meta.videos[0].description, meta.videos[0].overview);
  assert.equal(meta.videos[0].id, 'maaref:series:2759:1:2');
  time = 600001; fail = true;
  assert.deepEqual(await p.catalog('series'), list);
  assert.equal((await p.detail('series', 'maaref:series:2759')).meta.videos.length, 3);
  assert.deepEqual(await p.catalog('movie'), []);
});
test('Maaref resolves only indexed episodes and player embeds, without proxying the video', async () => {
  let pages = 0;
  const p = createMaarefProvider(async (path, json) => {
    if (json === false) { pages++; assert.equal(path, 'https://almaaref.ch/videos/episode-1/'); return '<div class="premium-video-box-video-container" data-src="https://www.youtube.com/embed/NeQTme9H_ZM?rel=0"></div>'; }
    if (path.includes('video_category?')) return { data: [{ id: 1963, slug: 'series' }] };
    return { data: [row(1, 1)], pages: 1 };
  });
  assert.deepEqual(await p.streams('series', 'maaref:series:2759:1:999'), []);
  assert.deepEqual(await p.streams('series', 'maaref:series:999:1:1'), []);
  assert.equal(pages, 0);
  const streams = await p.streams('series', 'maaref:series:2759:1:1');
  assert.equal(streams[0].externalUrl, 'https://www.youtube.com/watch?v=NeQTme9H_ZM');
  assert.equal(streams[1].externalUrl, '/open/tizentube/NeQTme9H_ZM');
  await p.streams('series', 'maaref:series:2759:1:1'); assert.equal(pages, 1);
  assert.deepEqual(playback('<a href="https://www.youtube.com/@almaarefch">YouTube</a><iframe src="https://evil.test/video.mp4"></iframe>'), []);
  assert.equal(playback('<video><source src="https://almaaref.ch/test.mp4"></video>')[0].url, 'https://almaaref.ch/test.mp4');
  const mixed = playback('<div class="premium-video-box-video-container" data-src="https://www.youtube.com/embed/NeQTme9H_ZM"></div><video src="https://almaareftv.net/Video/Series/episode.mp4"></video>');
  assert.equal(mixed[0].url, 'https://almaareftv.net/Video/Series/episode.mp4');
  assert.deepEqual(playback('<video src="https://almaareftv.net.evil.test/video.mp4"></video>'), []);
});
test('Maaref protocol routes preserve series and episode identities', async () => {
  const { createAddon } = require('../addon');
  const p = createMaarefProvider(async path => path.includes('video_category?')
    ? { data: [{ id: 1963, slug: 'series' }] } : { data: [row(1, 1)], pages: 1 });
  const addon = createAddon(...Array(9).fill(undefined), p);
  const result = await addon.get('catalog', 'series', 'maaref-series');
  const meta = (await addon.get('meta', 'series', result.metas[0].id)).meta;
  assert.equal(meta.videos[0].id, 'maaref:series:2759:1:1');
  assert.equal(meta.videos[0].overview, 'قصة الحلقة بتفاصيلها.');
});
