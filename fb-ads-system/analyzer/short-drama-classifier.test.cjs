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

test('production residual platforms 28/12 are entertainment rank 2', () => {
  // Mau that con sot sau PR #90: OTHER 1/300, global 2/300, VN 0/300.
  expectEntertainment({
    ad_archive_id: '1050628047374735', page_name: 'ShortMax-AIGZ-1',
    text: 'Nolan menyediakan bus gratis bagi para tetangganya. Namun, Derek menghasut mereka untuk melaporkannya dan menuntut ganti rugi.',
    link: 'https://w2a.shorttv.live/v6/2/fb02.html?shorttv_adid=359867&language=id',
  });
  expectEntertainment({
    ad_archive_id: '1007329618796513', page_name: 'FD-zhezi0512',
    text: '(พากย์เสียง) ริบสมบัติลูกทรยศ',
    link: 'https://promotion.favordrama.com/loadpage/3be83665be8b406789bc89bba361c222.html?pid=metaweb_int&app_code=000002',
  });
  expectEntertainment({
    ad_archive_id: '1024603790257342', page_name: 'นิยายออนไลน์ยอดนิยม',
    text: 'ช่วงท้ายของงานเลี้ยงประจำปีของบริษัท จู่ๆ พิธีกรก็ชูนาฬิกาจับเวลาขึ้นมา',
    link: 'https://dynamic.lightreader.com/noah-ssg/wn/766754101/37774912308564205+1+3+facebook',
  });
  // Token rieng van bat khi page/link doi subdomain hoac chi con ten nen tang.
  for (const link of [
    'https://example.com/favordrama/watch',
    'https://example.com/lightreader/book',
    'https://example.com/shortmax/watch',
    'https://example.com/shorttv/watch',
  ]) expectEntertainment({ page_name: 'Random Name', text: '', link });
});

test('multilingual weak signals need two groups', () => {
  expectEntertainment({ page_name: 'Story Page', text: 'Phim ngôn tình mới, xem ngay tập tiếp theo', link: 'https://example.com/1' });
  expectEntertainment({ page_name: 'Mini Series', text: 'A love story drama. Watch now for the next scene.', link: 'https://example.com/2' });
  expectEntertainment({ page_name: '短剧精选', text: '爱情短剧，继续观看下一集', link: 'https://example.com/3' });
});

test('audit OTHER missed platforms, URLs and app packages are entertainment', () => {
  // Mẫu sót thật trong audit OTHER 27/12 (31/129 sau PR #89).
  for (const ad of [
    { ad_archive_id: '1002075706047619', page_name: 'Read romance novels-1', text: 'A young occult heir meets twelve sentinels.', link: 'https://page.taponland.com/h5-book-share-custom14.html?id=1' },
    { ad_archive_id: '1010561741913078', page_name: 'NS-xh-Shtzz03', text: '血袋令嬢', link: 'https://fb.h5short.com/netshort-h5-landing-page/abc.html' },
    { ad_archive_id: '1043296898214715', page_name: 'NS-zy001', text: 'Betrayal Before Christmas', link: 'https://fb.netshort.com/netshort-h5-landing-page/abc.html' },
    { ad_archive_id: '1108596655529086', page_name: 'Ns-tinxi-3', text: '打開看視頻', link: 'https://fb.likeshort.com/netshort-h5-landing-page/abc.html' },
    { ad_archive_id: '1037250942796748', page_name: 'Emily King', text: 'The Flame Kingdom secret surfaces.', link: 'https://reelvory.com/series/abc/1' },
    { ad_archive_id: '1123815180670316', page_name: 'Ns-MediaQh-12', text: "The Mafia Queen's Mute Husband", link: 'https://reelhush.net/episode/123' },
    { ad_archive_id: '1108952288823818', page_name: 'Alone time-19', text: 'Forced to marry a mafia Don.', link: 'https://page.joyreadland.com/h5-book-share-custom15.html?id=1' },
    { ad_archive_id: '1150165144511484', page_name: 'DramaFlash-1', text: 'She flees to her parents.', link: 'https://page.joyreels.com/h5-book-share-custom15.html?id=1' },
    { ad_archive_id: '1050088934810240', page_name: 'Last Stand Stories', text: 'The Wolf King rolls over for belly rubs.', link: 'https://dynamic.bestnovelapp.com/noah-ssg/wn/1+facebook+shortplay' },
    { ad_archive_id: '1165879876290561', page_name: 'Moboreels yla', text: 'Her husband returns after five years.', link: 'https://eng.bestreels.com/facebook-abc.html' },
    { ad_archive_id: '1024452163583560', page_name: 'Silent Story Vault', text: 'A handyman marries a CEO.', link: 'https://wgwtech.com/market/goodreels/t18/18' },
    { ad_archive_id: '1144481895078928', page_name: '97-DramaPro-Ee', text: 'She stood me up for ten Christmases.', link: 'https://sea-mkt.yueyouxs.com/overseas/enPlaylet.html?chapterId=1' },
    { ad_archive_id: '1434747338733556', page_name: 'Charming stories', text: '', link: 'https://sea-flarenovel.tjfanyue.com/read?bookid=123' },
    { page_name: 'Random', text: '', link: 'https://fb.dramabox.com/watch/1' },
    { page_name: 'Random', text: '', link: 'https://page.joydramaland.com/h5-book-share.html?id=1' },
    { page_name: 'Random', text: '', link: 'https://website.novelbinger.com/book/1' },
    { page_name: 'Random', text: '', link: 'https://example.com/read?novel_id=1' },
    { page_name: 'Random', text: '', link: 'https://example.com/read?story_id=1' },
    { page_name: 'Random', text: '', link: 'https://example.com/watch?episode_id=1' },
    { page_name: 'Random', text: '', link: 'https://example.com/channel/drama/1' },
    { ad_archive_id: '1030831892940274', page_name: 'Supper Idou', text: 'My husband confessed he loved another woman.', link: 'https://play.google.com/store/apps/details?id=com.toonshort.drama' },
    { ad_archive_id: '1036866542250433', page_name: 'Niotribfortbi', text: 'Love stories, betrayal, revenge. Download now!', link: 'https://play.google.com/store/apps/details?id=com.shortstory.velareels.pro' },
    { ad_archive_id: '1064882399990272', page_name: 'Reeldrama1', text: '', link: 'http://play.google.com/store/apps/details?id=com.newleaf.app.android.victor' },
    { page_name: 'Random', text: '', link: 'https://play.google.com/store/apps/details?id=com.storymatrix.lite' },
    { page_name: 'Random', text: '', link: 'https://play.google.com/store/apps/details?id=com.example.novelromance' },
    { page_name: 'Random', text: '', link: 'https://apps.apple.com/app/mini-drama/id123' },
  ]) expectEntertainment(ad);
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
  // Audit false positives: advertorial kể chuyện vẫn là sản phẩm/dịch vụ.
  expectNotShortDrama({
    page_name: 'Fern Memoir', text: 'Grab your Wizz Voyager Forex Card today or apply online. Travel smarter with a multi-currency card.',
    link: 'https://s02.whsgat.buzz/6h0l36',
  }, 'LEADGEN');
  expectNotShortDrama({
    page_name: 'Fall Prevention Tips', text: 'I am 75. I was a Rockette for thirty-eight years and finally tell what the women hid backstage.',
    link: 'http://offers.hike-footwear.com/l/li05',
  }, 'LEADGEN');
  expectNotShortDrama({
    page_name: 'Urban Rattan Furniture', text: 'Customize your dream umbrella with Roman flaps, tassels and macramé.',
    link: 'http://instagram.com/urbanrattanfurniture',
  });
  expectNotShortDrama({
    page_name: 'Healthy Kitchen Hacks', text: 'In 1962, a food chemist dropped rinsed fruit into charged water.',
    link: 'https://go.getpurepod.com/cf/r/abc',
  }, 'LEADGEN');
  // App Store không bị chặn toàn bộ; chỉ package truyện/phim mới bắt.
  expectNotShortDrama({
    page_name: 'Shop App', text: 'Mua sắm online, giao hàng nhanh', cta: 'Install Now',
    link: 'https://play.google.com/store/apps/details?id=com.shopee.vn',
  });
  // URL /series/ của sản phẩm thật vẫn được product rescue.
  expectNotShortDrama({
    page_name: 'Furniture Store', headline: 'Sofa series mới',
    text: 'Sofa giá chỉ 9.990.000đ, giảm giá freeship COD', cta: 'Shop Now',
    link: 'https://furniture.example.com/series/sofa-2026',
  }, 'ECOM');
  // Product rescue van thang token moi khi co CTA mua + gia/COD ro rang.
  expectNotShortDrama({
    page_name: 'ShortTV Store', headline: 'TV 43 inch xem ShortTV',
    text: 'Tivi gia chi 5.990.000d, giam gia freeship COD', cta: 'Shop Now',
    link: 'https://shorttv.example.com/product/tv-43',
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
