'use strict';
// Regression: phim/truyện ngắn AI lọt đầu Ads Search 27/12/2026.
// Chạy: node --test short-drama-classifier.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'mongodb') return { MongoClient: class MongoClient {} };
  if (request === '@elastic/elasticsearch') return { Client: class Client {} };
  if (request === './preset-anchor') return { resolvePresetAnchor: () => null, computeDatasetAnchorMs: () => null };
  return originalLoad.call(this, request, parent, isMain);
};
const libs = [require('./analyzer-lib.cjs'), require('./analyzer.js')];
let lib = libs[0];
Module._load = originalLoad;

function expectEntertainment(ad, funnel) {
  assert.equal(lib.detectShortDramaEntertainment(ad, funnel), true, JSON.stringify(ad));
  assert.equal(lib.classifyIndustry(ad), 'entertainment', JSON.stringify(ad));
  assert.equal(lib.classifyCreativeKind(ad, funnel), 'entertainment', JSON.stringify(ad));
  assert.equal(lib.CREATIVE_KINDS[lib.classifyCreativeKind(ad, funnel)], 2);
  assert.equal(lib.presetPriority(lib.classifyIndustry(ad), lib.classifyCreativeKind(ad, funnel)), 2);
}
function expectNotShortDrama(ad, funnel) {
  assert.equal(lib.detectShortDramaEntertainment(ad, funnel), false, JSON.stringify(ad));
  assert.notEqual(lib.classifyCreativeKind(ad, funnel), 'entertainment', JSON.stringify(ad));
}

for (const candidate of libs) { lib = candidate;
test('exact production samples 27/12 are entertainment rank 2', () => {
  expectEntertainment({
    ad_archive_id: '1000095513182829', page_name: 'WYY-Rells08', text: '', headline: '',
    link: 'https://fbweb.cdnovel.com/book?book_id=123',
  });
  expectEntertainment({
    ad_archive_id: '1001812522749093', page_name: 'Connor Gray',
    text: 'She opened the letter and discovered the secret her husband had hidden for years.',
    link: 'https://share.readshort.com/story/abc',
  });
  expectEntertainment({
    ad_archive_id: '1001892039382460', page_name: 'Faldmethu Sulicro',
    text: 'The dragon king chose the rejected bride as his mate.',
    link: 'https://drama.reelshort.com/episodes/abc',
  });
});

test('platform, page and URL signals', () => {
  for (const link of [
    'https://blinkdrama.life/watch/1',
    'https://www.dramawavead.com/play/1',
    'https://example.com/shortreels/1',
    'https://example.com/booksAdvPage?x=1',
    'https://example.com/read?chapter_id=9',
    'https://example.com/drama/abc',
  ]) expectEntertainment({ page_name: 'Random Name', text: '', link });
  expectEntertainment({ page_name: 'Addictive Dramas', text: 'A secret marriage begins.', link: 'https://example.com/1' });
});

test('multilingual weak signals need two groups', () => {
  expectEntertainment({ page_name: 'Story Page', text: 'Phim ngôn tình mới, xem ngay tập tiếp theo', link: 'https://example.com/1' });
  expectEntertainment({ page_name: 'Mini Series', text: 'A love story drama. Watch now for the next scene.', link: 'https://example.com/2' });
  expectEntertainment({ page_name: '短剧精选', text: '爱情短剧，继续观看下一集', link: 'https://example.com/3' });
});

test('product counterexamples are not hidden', () => {
  expectNotShortDrama({
    page_name: 'Camera Store', headline: 'Máy quay phim 4K cho cảnh quay chuyên nghiệp',
    text: 'Máy quay phim giảm giá chỉ còn 4.990.000đ, freeship COD toàn quốc',
    cta: 'Shop Now', link: 'https://camera.example.com/product/may-quay',
  }, 'ECOM');
  expectNotShortDrama({
    page_name: 'Fashion Love', headline: 'Áo thun Love Film',
    text: 'Áo thun in chữ love, giá chỉ 199k, mua 1 tặng 1, giao hàng COD',
    cta: 'Mua ngay', link: 'https://shop.example.com/ao-love',
  }, 'ECOM');
  expectNotShortDrama({
    page_name: 'ReelShort Merch', headline: 'Áo hoodie drama chính hãng',
    text: 'Áo hoodie giá $29, giảm giá hôm nay, giao hàng toàn quốc',
    cta: 'Shop Now', link: 'https://reelshort.example.com/product/hoodie',
  }, 'ECOM');
  expectNotShortDrama({
    page_name: 'Điện Máy', headline: 'TV Full HD xem phim cực nét',
    text: 'Tivi 55 inch giá chỉ 8.990.000đ, khuyến mãi freeship',
    cta: 'Shop Now', link: 'https://dienmay.example.com/tv',
  }, 'ECOM');
});

test('sale wording alone does not rescue known drama platform', () => {
  expectEntertainment({
    page_name: 'Random', text: 'Sale ends soon. Continue the story.',
    cta: 'Learn More', link: 'https://drama.reelshort.com/episodes/xyz',
  });
});

test('preset priority deprioritizes entertainment creative even in product industry', () => {
  assert.equal(lib.presetPriority('home_living', 'entertainment'), 2);
  assert.equal(lib.presetPriority('home_living', 'product'), 0);
});

}
