'use strict';
// Thumbnail ad: tai anh, upload len Cloudflare R2, tra ve URL cong khai.
// Tach rieng khoi crawler.js de test duoc ma khong can browser that.
//
// Luong (R2-only, tu 10/11/2026 — KHONG luu file local nua):
//   1. HEAD R2 theo key (MD5 cua URL anh): co roi thi dung luon URL, khoi
//      tai/upload lai.
//   2. Chua co thi tai anh qua page.request (timeout 5s), upload len R2.
//   3. Upload loi nhat thoi (mang) thi thu lai 1 lan sau 1s.
//   4. R2 tat (chua cai SDK / chua gan key) thi tra null ngay, KHONG tai
//      anh (truoc day van tai roi moi tra null, vua ton bang thong vua
//      lang le lam ad moi mat anh — vu 11/11/2026).
//   5. Tai anh loi (HTTP 403/404, timeout, ...) thi LOG ly do ra console
//      (them 11/11/2026 sau vu skip ~44% ad moi: truoc day tai loi tra
//      null lang le nen khong phan biet duoc voi loi upload R2).
//   6. Ad video het URL anh ung vien trong JSON (payload Library thieu
//      video_preview_image_url — gap nhieu o ad DNA, TH ~60% video) thi
//      thu lay poster tu DOM trang Library (anh preview trong card, roi
//      chup frame video o giay 1) — VIDEO-POSTER 08/12/2026, xem
//      captureVideoPosterFromDom. Chi chay khi ad co video; moi loi deu
//      tra null de crawler.js fallback video URL tam nhu cu.
//
// Ad cu thieu thumbnail duoc crawl lai thu lay (xem saveAdAndDetailDirectly
// trong crawler.js), nen khi R2 bat lai thi anh duoc lap dan.
const { uploadThumbnailToR2, r2ThumbnailExists, thumbnailKeyFor, r2PublicUrl, isR2Enabled, getR2Status } = require('./r2-upload');

// Rut gon URL anh de log: chi giu origin + pathname, bo query (chua token
// oe/... het han) de log gon va khong lo token ra log.
function shortUrl(u) {
    try { const x = new URL(u); return x.origin + x.pathname; } catch { return String(u).slice(0, 80); }
}

let r2DisabledWarned = false;
function warnR2DisabledOnce() {
    if (r2DisabledWarned) return;
    r2DisabledWarned = true;
    const st = getR2Status();
    console.warn(`[R2] TAT (${st.reason}) — bo qua download thumbnail, ad moi se KHONG co anh. Kiem tra key/secret R2 hoac cai @aws-sdk/client-s3.`);
}

// Tai 1 anh thumbnail len R2, tra ve { local: null, r2: <URL R2> }.
// R2 tat / tai loi / upload loi (ca sau 1 lan thu lai) -> { local: null, r2: null }.
async function downloadThumbnail(page, imageUrl, adId) {
    if (!imageUrl || !adId) return { local: null, r2: null };
    if (!isR2Enabled()) { warnR2DisabledOnce(); return { local: null, r2: null }; }
    try {
        const key = thumbnailKeyFor(imageUrl);
        if (await r2ThumbnailExists(key)) return { local: null, r2: r2PublicUrl(key) };
        const response = await page.request.get(imageUrl, { timeout: 5000 });
        if (!response.ok()) {
            console.warn(`[thumb] Ad ${adId}: tải ảnh lỗi HTTP ${response.status()} (${shortUrl(imageUrl)})`);
            return { local: null, r2: null };
        }
        const buffer = await response.body();
        let r2Url = await uploadThumbnailToR2(buffer, key);
        if (!r2Url) {
            // Upload loi nhat thoi (mang chap chon) — thu lai 1 lan sau 1s.
            await new Promise((resolve) => setTimeout(resolve, 1000));
            r2Url = await uploadThumbnailToR2(buffer, key);
        }
        if (r2Url) return { local: null, r2: r2Url };
        return { local: null, r2: null };
    } catch (err) {
        console.warn(`[thumb] Ad ${adId}: tải ảnh lỗi (${err && err.message ? err.message : 'unknown'}) (${shortUrl(imageUrl)})`);
        return { local: null, r2: null };
    }
}

// Danh sach URL anh ung vien cho thumbnail, theo thu tu uu tien:
// het anh (images) truoc, roi den anh preview cua video (video_preview_image_url).
// Ad video-only (khong co images) truoc day bi thumbnail null vi chi lay images[0].
function thumbnailCandidatesForAd(ad) {
    const out = [];
    const push = (u) => { if (u && typeof u === 'string' && !out.includes(u)) out.push(u); };
    for (const img of Array.isArray(ad?.images) ? ad.images : []) {
        push(img?.original_image_url || img?.url || (typeof img === 'string' ? img : null));
    }
    for (const v of Array.isArray(ad?.videos) ? ad.videos : []) {
        push(v?.video_preview_image_url || v?.video_preview_url || null);
    }
    return out;
}

// Ad co thumbnail R2 dung duoc khong. Chi tinh URL R2 (R2-only nen local
// luon null — ad chi co thumbnail_local thi van tinh la KHONG co anh).
function hasThumbnail(thumb) {
    return Boolean(thumb && thumb.r2);
}

// URL video tot nhat cua ad — cung thu tu uu tien nhu pickVideoUrl ben
// searchApi (hd truoc, sd sau, roi video_url). Dung lam fallback TAM cho
// thumbnail_r2 khi ad khong co anh (tai anh loi / khong co URL anh), de
// ad khong bi mat khoi DB va FE con hien duoc video. Tra '' neu ad khong
// co video.
function videoUrlForAd(ad) {
    if (!ad) return '';
    const vids = Array.isArray(ad.videos) ? ad.videos : [];
    const first = vids[0] || {};
    return first.video_hd_url || first.video_sd_url || first.video_url || ad.video_url || '';
}

// thumbnail_r2 co phai URL video tam (fallback) khong — nhan dang bang
// .mp4 (URL video fbcdn dang ...mp4?oe=...; URL anh R2 dang ...jpg).
// Dung de: ad cu co thumbnail video tam thi van duoc thu lay anh that o
// lan crawl sau (khong thi URL video het han oe se hong vinh vien).
function isVideoThumbnailUrl(url) {
    return /\.mp4(\?|$)/i.test(String(url || ''));
}

// [VIDEO-POSTER 08/12] Ad video không có URL ảnh ứng viên trong JSON
// (payload Library thiếu video_preview_image_url — gặp nhiều ở ad ĐNA,
// TH ~60% video): thử lấy poster từ DOM trang Library rồi chụp frame video.
// Chỉ chạy khi ad có video; mọi lỗi đều trả null để crawler.js fallback
// video URL tạm như cũ — thumbnail không bao giờ được làm chết crawl.
// VIDEO_POSTER_MODE (env, đọc mỗi lần gọi — đổi không cần restart):
//   'dom' (mặc định): poster URL rồi screenshot; 'poster': chỉ poster URL;
//   'off': tắt hẳn.
function videoPosterMode() {
    const m = String(process.env.VIDEO_POSTER_MODE || 'dom').toLowerCase().trim();
    return m === 'off' || m === 'poster' ? m : 'dom';
}

// Bỏ query khỏi URL video (oe=/token hết hạn) để cùng 1 creative có cùng
// key R2 dù mỗi lần crawl URL khác token.
function stripUrlQuery(u) {
    try { const x = new URL(u); return x.origin + x.pathname; } catch { return String(u || '').split('?')[0]; }
}

// Hàm chạy TRONG trang (page.evaluate): tìm card của ad theo id rồi lấy
// poster của video / ảnh preview trong card. Tự chứa (chỉ dùng document)
// nên test được trực tiếp với DOM giả — xem test-video-poster.cjs.
function findPosterEval(adId) {
    const id = String(adId);
    const anchors = Array.from(document.querySelectorAll('a[href*="ads/library/"]'))
        .filter((a) => (a.getAttribute('href') || '').includes('id=' + id));
    if (!anchors.length) return null;
    let card = anchors[0];
    for (let i = 0; i < 10 && card.parentElement; i++) {
        card = card.parentElement;
        if (card.querySelector('video') || card.querySelector('img')) break;
    }
    const video = card.querySelector('video');
    let posterUrl = null;
    if (video) posterUrl = video.getAttribute('poster') || null;
    if (!posterUrl) {
        const imgs = Array.from(card.querySelectorAll('img'))
            .map((im) => ({ src: im.getAttribute('src') || im.currentSrc || '', w: im.naturalWidth || 0 }))
            .filter((x) => x.src && /scontent|fbcdn/i.test(x.src) && x.w >= 200);
        if (imgs.length) posterUrl = imgs[0].src;
    }
    return { posterUrl, hasVideo: !!video };
}

// Hàm chạy TRONG trang: đánh dấu video trong card của ad để lấy handle.
// Trả true nếu tìm thấy video.
function markVideoEval(adId) {
    const id = String(adId);
    const anchors = Array.from(document.querySelectorAll('a[href*="ads/library/"]'))
        .filter((a) => (a.getAttribute('href') || '').includes('id=' + id));
    if (!anchors.length) return false;
    let card = anchors[0];
    for (let i = 0; i < 10 && card.parentElement; i++) {
        card = card.parentElement;
        if (card.querySelector('video')) break;
    }
    const video = card.querySelector('video');
    if (!video) return false;
    video.setAttribute('data-muse-poster', '1');
    return true;
}

// Hàm chạy TRÊN element video (handle.evaluate): seek tới giây 1 rồi báo
// xong (true) / không seek được (false). Timeout 2.5s để không kẹt crawl.
function seekVideoEval(v) {
    return new Promise((resolve) => {
        let done = false;
        const finish = (ok) => { if (!done) { done = true; resolve(ok); } };
        setTimeout(() => finish(false), 2500);
        try {
            v.muted = true;
            v.preload = 'auto';
            const seek = () => {
                try {
                    const d = v.duration;
                    if (!d || !isFinite(d)) return finish(false);
                    v.addEventListener('seeked', () => finish(true), { once: true });
                    v.currentTime = Math.min(1, Math.max(0, d - 0.1));
                } catch { finish(false); }
            };
            if (v.readyState >= 1) seek();
            else v.addEventListener('loadedmetadata', seek, { once: true });
        } catch { finish(false); }
    });
}

async function findVideoPosterInDom(page, adId) {
    if (!page || typeof page.evaluate !== 'function') return null;
    try {
        if (typeof page.waitForSelector === 'function') {
            await page.waitForSelector(`a[href*="ads/library/?id=${adId}"]`, { timeout: 1500 }).catch(() => null);
        }
        return await page.evaluate(findPosterEval, String(adId));
    } catch {
        return null;
    }
}

async function screenshotVideoFrame(page, adId) {
    if (!page || typeof page.evaluate !== 'function' || typeof page.$ !== 'function') return null;
    try {
        const marked = await page.evaluate(markVideoEval, String(adId));
        if (!marked) return null;
        const handle = await page.$('video[data-muse-poster="1"]');
        if (!handle) return null;
        try {
            await handle.evaluate(seekVideoEval);
            const buf = await handle.screenshot({ type: 'jpeg', quality: 75, timeout: 5000 });
            return buf && buf.length ? buf : null;
        } finally {
            try { await handle.evaluate((el) => el.removeAttribute('data-muse-poster')); } catch { /* ignore */ }
        }
    } catch {
        return null;
    }
}

// Upload buffer ảnh (screenshot frame) lên R2 theo key, thu lại 1 lần
// khi lỗi như downloadThumbnail.
async function uploadPosterBuffer(buffer, key) {
    if (await r2ThumbnailExists(key)) return r2PublicUrl(key);
    let url = await uploadThumbnailToR2(buffer, key);
    if (!url) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        url = await uploadThumbnailToR2(buffer, key);
    }
    return url || null;
}

// Lấy poster video từ DOM: (1) URL poster/ảnh preview trong card -> tải
// như ảnh thường; (2) không có URL thì screenshot frame video ở giây 1.
// Trả { local: null, r2 } hoặc null. Mọi lỗi đều nuốt để không ảnh hưởng
// luồng crawl chính.
async function captureVideoPosterFromDom(page, ad, adId) {
    const mode = videoPosterMode();
    if (mode === 'off') return null;
    if (!isR2Enabled()) { warnR2DisabledOnce(); return null; }
    try {
        const found = await findVideoPosterInDom(page, adId);
        if (found && found.posterUrl) {
            const thumb = await downloadThumbnail(page, found.posterUrl, adId);
            if (thumb && (thumb.r2 || thumb.local)) {
                console.log(`[thumb] Ad ${adId}: lấy được poster video từ DOM (${shortUrl(found.posterUrl)})`);
                return thumb;
            }
        }
        if (mode === 'poster') return null;
        if (!found || !found.hasVideo) return null;
        const shot = await screenshotVideoFrame(page, adId);
        if (!shot) return null;
        const videoUrl = videoUrlForAd(ad);
        const key = thumbnailKeyFor(videoUrl ? stripUrlQuery(videoUrl) : ('video-poster:' + adId));
        const r2Url = await uploadPosterBuffer(shot, key);
        if (r2Url) {
            console.log(`[thumb] Ad ${adId}: chụp frame video từ DOM, upload R2 (${shortUrl(r2Url)})`);
            return { local: null, r2: r2Url };
        }
        return null;
    } catch (err) {
        console.warn(`[thumb] Ad ${adId}: lấy poster video từ DOM lỗi (${err && err.message ? err.message : 'unknown'})`);
        return null;
    }
}

// Thu tung URL ung vien cho den khi co thumbnail.
// Chi can 1 URL het han / timeout thi thu URL ke tiep, khong bo cuoc ngay.
async function downloadThumbnailForAd(page, ad, adId) {
    const candidates = thumbnailCandidatesForAd(ad);
    if (candidates.length === 0) {
        console.warn(`[thumb] Ad ${adId}: không có URL ảnh ứng viên (không images, không video_preview_image_url)`);
    }
    for (const url of candidates) {
        const thumb = await downloadThumbnail(page, url, adId);
        if (thumb && (thumb.r2 || thumb.local)) return thumb;
    }
    // [VIDEO-POSTER 08/12] Hết URL ứng viên mà ad có video: thử lấy poster
    // từ DOM trang Library (ảnh preview trong card, rồi chụp frame video).
    // Ad không có video thì crawler.js bỏ qua như cũ.
    if (videoUrlForAd(ad)) {
        const domThumb = await captureVideoPosterFromDom(page, ad, adId);
        if (domThumb && (domThumb.r2 || domThumb.local)) return domThumb;
    }
    return { local: null, r2: null };
}

module.exports = { downloadThumbnail, thumbnailCandidatesForAd, downloadThumbnailForAd, hasThumbnail, videoUrlForAd, isVideoThumbnailUrl, isR2Enabled, getR2Status, captureVideoPosterFromDom, findVideoPosterInDom, screenshotVideoFrame, uploadPosterBuffer, videoPosterMode, stripUrlQuery, findPosterEval, markVideoEval, seekVideoEval };
