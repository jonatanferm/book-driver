// node docs/listen/importer.test.js: the web importer against the app's own parser fixtures,
// with the same expectations as app/src/test/.../ParsersTest.kt.
const fs = require('fs'), path = require('path'), assert = require('assert');
const I = require('./importer.js');
const RES = path.join(__dirname, '../../app/src/test/resources/');
const open = (name) => { const b = new Uint8Array(fs.readFileSync(RES + name)); return new I.RangeSource(async (o, l) => b.slice(o, o + l), b.length); };
const near = (a, b, tol, msg) => assert(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);
const expected = [[0, 'Opening Credits'], [20000, 'Chapter One: The Road'], [65000, 'Chapter Two']];
let n = 0; const t = async (name, fn) => { await fn(); n++; console.log('ok', name); };

(async () => {
  await t('nero chapters, tags and cover', async () => {
    const src = open('test.m4b'), info = await I.parseMp4(src);
    near(info.durationMs, 120000, 100, 'duration');
    assert.deepStrictEqual(info.chapters, expected);
    assert.strictEqual(info.title, 'A Test Book, Book 3'); assert.strictEqual(info.album, 'A Test Book'); assert.strictEqual(info.artist, 'Jane Narrator');
    assert(info.cover && info.cover[0] === 0xFF && info.cover[1] === 0xD8, 'jpeg cover');
  });
  await t('moov at end of file, few reads', async () => {
    const src = open('test_moov_end.m4b'), info = await I.parseMp4(src);
    assert.deepStrictEqual(info.chapters, expected); assert(src.requests <= 6, 'requests ' + src.requests);
  });
  await t('quicktime chapter track when no chpl', async () => {
    const info = await I.parseMp4(open('test_qt_only.m4b'));
    assert.deepStrictEqual(info.chapters.map((c) => c[1]), expected.map((c) => c[1]));
    info.chapters.forEach((c, i) => near(c[0], expected[i][0], 50, 'start'));
  });
  await t('mp3 tags, cover, duration', async () => {
    const info = await I.probeMp3(open('test.mp3'), true);
    assert.strictEqual(info.title, 'Part One'); assert.strictEqual(info.album, 'Folder Book'); assert.strictEqual(info.artist, 'Some Author');
    assert(info.cover); near(info.durationMs, 95000, 600, 'duration');
  });
  await t('cbr mp3 without xing', async () => near((await I.probeMp3(open('cbr.mp3'), false)).durationMs, 61000, 1500, 'duration'));
  await t('naming rules', async () => {
    assert.deepStrictEqual(I.splitSeriesIndex('A Parade of Horribles, Book 8'), ['A Parade of Horribles', '8']);
    assert.deepStrictEqual(I.splitSeriesIndex('The Way of Kings (Book 1)'), ['The Way of Kings', '1']);
    assert.deepStrictEqual(I.splitSeriesIndex("Carl's Doomsday Scenario"), ["Carl's Doomsday Scenario", null]);
    assert.strictEqual(I.prettyTrackName('03 - The Hunt.mp3', 2), 'The Hunt');
    assert.strictEqual(I.stripSeriesSuffix('A Parade of Horribles - Dungeon Crawler Carl', 'Dungeon Crawler Carl'), 'A Parade of Horribles');
    assert.strictEqual(I.stripSeriesSuffix("Carl's Doomsday Scenario: Dungeon Crawler Carl", 'Dungeon Crawler Carl'), "Carl's Doomsday Scenario");
    assert.strictEqual(I.stripSeriesSuffix('Dungeon Crawler Carl', 'Dungeon Crawler Carl'), 'Dungeon Crawler Carl');
    assert.deepStrictEqual(['Chapter 10.mp3', 'chapter 2.mp3', 'Chapter 1.mp3'].sort(I.naturalCompare), ['Chapter 1.mp3', 'chapter 2.mp3', 'Chapter 10.mp3']);
  });
  await t('grouping like the app: m4b alone, mp3s per folder in natural order', async () => {
    const f = (id, name, parent, mimeType = 'audio/mpeg') => ({ id, name, mimeType, parents: [parent] });
    const groups = I.groupFiles([f('a', 'Book.m4b', 'p1', 'audio/mp4'), f('c', '10 - End.mp3', 'p2'), f('b', '2 - Mid.mp3', 'p2'), f('d', 'x.m4b', 'p2', 'audio/x-m4b')]);
    assert.deepStrictEqual(groups.map((g) => g.map((x) => x.id)), [['a'], ['d'], ['b', 'c']]);
  });
  await t('book built like the app: m4b in a series folder', async () => {
    const file = { id: 'f1', name: 'whatever.m4b', mimeType: 'audio/mp4', size: fs.statSync(RES + 'test.m4b').size, parents: ['p'] };
    const { book, cover } = await I.buildBook([file], () => open('test.m4b'), 'Test Series', 1000);
    assert.strictEqual(book.id, 'f1'); assert.strictEqual(book.title, 'A Test Book'); assert.strictEqual(book.seriesIndex, '3');
    assert.strictEqual(book.series, 'Test Series'); assert.strictEqual(book.author, 'Jane Narrator');
    assert.strictEqual(book.chapters.length, 3); near(book.tracks[0].durationMs, 120000, 100, 'duration');
    // The fixture's cover is 766 bytes: under the app's 1 KB minimum, so no cover (same as the app).
    assert.strictEqual(book.coverFile, null); assert.strictEqual(cover, null);
  });
  await t('book built like the app: folder of mp3s named from the album', async () => {
    const mk = (id, name, fix) => ({ id, name, mimeType: 'audio/mpeg', size: fs.statSync(RES + fix).size, parents: ['p'], fix });
    const g = I.groupFiles([mk('m2', '02 - Part Two.mp3', 'cbr.mp3'), mk('m1', '01 - Part One.mp3', 'test.mp3')])[0];
    const { book } = await I.buildBook(g, (f) => open(f.fix), 'Folder Name', 1000);
    assert.strictEqual(book.id, 'm1'); assert.strictEqual(book.title, 'Folder Book'); assert.strictEqual(book.series, null);
    assert.strictEqual(book.tracks.length, 2); assert.strictEqual(book.chapters.length, 0);
  });
  await t('library merge: newest wins, tombstones', async () => {
    const b = (id) => ({ id });
    const { merged, remoteWins } = I.mergeLibrary({ a: { book: b('a'), updatedAt: 20 }, c: { book: null, updatedAt: 30 } }, { a: { book: b('a'), updatedAt: 10 }, b: { book: b('b'), updatedAt: 5 }, c: { book: b('c'), updatedAt: 10 } });
    assert.deepStrictEqual(remoteWins, ['b']); assert.strictEqual(merged.c.book, null); assert.strictEqual(merged.a.updatedAt, 20);
  });
  console.log(`${n} passed`);
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
