/**
 * Packaged Chromium MV3 acceptance for #198 PDF reading.
 * Loads dist/chrome, opens reader.html, exercises searchable / multi-page /
 * two-column PDFs and fail-closed errors. Opt-in: requires Playwright module.
 *
 *   PLAYWRIGHT_MODULE_PATH=.../playwright/index.mjs \
 *   node scripts/pdf-reader-browser-acceptance.mjs
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
    PDF_ACCEPTANCE_MULTI_PAGE,
    PDF_ACCEPTANCE_SMALL_SPEECH,
    PDF_READER_ACCEPTANCE_STAGE,
    assertClearPdfError,
    assertColumnOrder,
    assertNoRemotePdfWorker,
    assertPackagedPdfAssets,
    assertPdfPageSpeech,
    buildCorruptPdf,
    buildImageOnlyPdf,
    buildMultiPagePdf,
    buildPasswordProtectedPdfStub,
    buildPdfAcceptanceReport,
    buildSmallSearchablePdf,
    buildTwoColumnPdf,
} from './pdf-reader-acceptance.mjs';

if (!process.env.PLAYWRIGHT_MODULE_PATH) {
    throw new Error(
        'PLAYWRIGHT_MODULE_PATH is required for packaged PDF browser acceptance');
}

const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE_PATH).href);
const extension = path.resolve('dist/chrome');
const resultsDir = path.resolve('dist/runtime-acceptance');
await mkdir(resultsDir, { recursive: true });

const buildSource = await readFile(path.resolve('build.js'), 'utf8');
const manifest = JSON.parse(await readFile(path.join(extension, 'manifest.json'), 'utf8'));
const webAccessible = JSON.stringify(manifest.web_accessible_resources || []);

const reportPartial = {
    packagedAssetsOk: assertPackagedPdfAssets(webAccessible, buildSource),
    browser: 'chromium',
};

const context = await chromium.launchPersistentContext(
    path.join(resultsDir, 'pdf-reader-profile'),
    {
        channel: process.env.KOKORO_CHROME_CHANNEL || undefined,
        headless: false,
        args: [
            '--disable-extensions-except=' + extension,
            '--load-extension=' + extension,
        ],
    });

const serviceWorkers = context.serviceWorkers();
let sw = serviceWorkers[0] || await context.waitForEvent('serviceworker');
const extensionId = (sw.url() || '').split('/')[2];
if (!extensionId) {
    throw new Error('Could not resolve packaged extension id');
}

const page = await context.newPage();
const networkHosts = new Set();
page.on('request', (req) => {
    try {
        const url = new URL(req.url());
        if (url.protocol === 'http:' || url.protocol === 'https:') {
            networkHosts.add(url.host);
        }
    } catch {
        /* ignore */
    }
});

await page.goto(`chrome-extension://${extensionId}/reader.html`);
await page.waitForSelector('#fileInput');

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Poll via page.evaluate — MV3 extension CSP blocks Playwright waitForFunction
 * (unsafe-eval) on reader.html.
 */
async function pollUntil(label, predicate, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
        last = await predicate();
        if (last) return last;
        await sleep(100);
    }
    throw new Error('Timed out waiting for ' + label + ': ' + JSON.stringify(last));
}

async function loadPdf(name, buffer) {
    await page.locator('#fileInput').setInputFiles({
        name,
        mimeType: 'application/pdf',
        buffer,
    });
}

async function waitForChapters(minCount) {
    await pollUntil('chapters>=' + minCount, async () => {
        const count = await page.locator('.playable-chapter').count();
        return count >= minCount ? count : null;
    });
}

async function readPlayerBlocks() {
    return page.evaluate(async () => {
        const data = await browser.storage.local.get(['pendingContent', 'pendingTitle']);
        return {
            title: data.pendingTitle || '',
            contents: (data.pendingContent || []).map((b) => b.content),
        };
    });
}

async function waitForPendingSpeech(needle) {
    await pollUntil('pending speech: ' + needle, async () => {
        const { contents } = await readPlayerBlocks();
        return contents.some((c) => String(c || '').includes(needle)) ? contents : null;
    });
}

async function readErrorText() {
    return page.evaluate(() => {
        const chapter = document.getElementById('chapterError');
        const top = document.getElementById('errorMsg');
        const parts = [];
        if (chapter && !chapter.hidden && chapter.textContent) {
            parts.push(chapter.textContent);
        }
        if (top && top.style.display !== 'none' && top.textContent) {
            parts.push(top.textContent);
        }
        return parts.join(' | ');
    });
}

async function waitForErrorMatching(label, pattern) {
    await pollUntil(label, async () => {
        const text = await readErrorText();
        return pattern.test(text) ? text : null;
    });
}

async function openFreshPicker() {
    const visible = await page.evaluate(() =>
        document.getElementById('filePickerOverlay')?.style.display === 'flex' ||
        document.getElementById('filePickerOverlay')?.style.display === 'block');
    if (!visible) {
        await page.locator('#openAnotherDocument').click();
    }
    await page.waitForSelector('#fileInput', { state: 'attached', timeout: 10000 });
}

// --- Small searchable PDF ---
await loadPdf('small.pdf', buildSmallSearchablePdf());
await waitForChapters(1);
await pollUntil('pendingContent nonempty', async () => {
    const { contents } = await readPlayerBlocks();
    return contents.length > 0 ? contents : null;
});
{
    const { contents } = await readPlayerBlocks();
    assertPdfPageSpeech(contents.map((c) => ({ content: c })), PDF_ACCEPTANCE_SMALL_SPEECH);
    assertNoRemotePdfWorker(
        `chrome-extension://${extensionId}/pdf.worker.min.mjs`);
    reportPartial.smallSearchableOk = true;
    reportPartial.noRemoteWorkerOk = true;
}

// --- Multi-page navigation ---
await openFreshPicker();
await loadPdf('multi.pdf', buildMultiPagePdf());
await waitForChapters(3);
await waitForPendingSpeech('First PDF page');
{
    const first = await readPlayerBlocks();
    assertPdfPageSpeech(
        first.contents.map((c) => ({ content: c })), PDF_ACCEPTANCE_MULTI_PAGE[1]);
    await page.locator('#nextChapter').click();
    await waitForPendingSpeech('Second PDF page');
    const second = await readPlayerBlocks();
    assertPdfPageSpeech(
        second.contents.map((c) => ({ content: c })), PDF_ACCEPTANCE_MULTI_PAGE[2]);
    await page.locator('#nextChapter').click();
    await waitForPendingSpeech('Third PDF page');
    const third = await readPlayerBlocks();
    assertPdfPageSpeech(
        third.contents.map((c) => ({ content: c })), PDF_ACCEPTANCE_MULTI_PAGE[3]);
    reportPartial.multiPageNavOk = true;
}

// --- Two-column order via packaged pdf-reader import in the extension page ---
{
    const columnPdf = buildTwoColumnPdf();
    const order = await page.evaluate(async (bytes) => {
        const bytesCopy = Uint8Array.from(bytes);
        const pdfjs = await import(chrome.runtime.getURL('pdf.min.mjs'));
        const api = pdfjs?.default?.getDocument ? pdfjs.default : pdfjs;
        if (api.GlobalWorkerOptions) {
            api.GlobalWorkerOptions.workerSrc =
                chrome.runtime.getURL('pdf.worker.min.mjs');
        }
        const { createPdfLoadingSession, extractPdfPageBlocks, destroyPdfSession } =
            await import(chrome.runtime.getURL('pdf-reader.js'));
        const session = createPdfLoadingSession(bytesCopy.buffer, api, {
            cMapUrl: chrome.runtime.getURL('cmaps/'),
            cMapPacked: true,
        });
        await session.open();
        try {
            const blocks = await extractPdfPageBlocks(session.pdf, 1);
            return blocks.map((b) => b.content);
        } finally {
            await destroyPdfSession(session);
        }
    }, [...columnPdf]);
    assertColumnOrder(order.map((c) => ({ content: c })));
    reportPartial.twoColumnOrderOk = true;
}

// --- Fail-closed errors ---
await openFreshPicker();
await loadPdf('corrupt.pdf', buildCorruptPdf());
await waitForErrorMatching('corrupt error', /./);
assertClearPdfError(await readErrorText(), 'corrupt');
reportPartial.corruptErrorOk = true;

await openFreshPicker();
await loadPdf('blank.pdf', buildImageOnlyPdf());
await waitForErrorMatching(
    'blank/image-only error',
    /no extractable text|image-only|scanned/i);
assertClearPdfError(await readErrorText(), 'blank');
reportPartial.blankErrorOk = true;

await openFreshPicker();
await loadPdf('secret.pdf', buildPasswordProtectedPdfStub());
await waitForErrorMatching('password error', /password|encrypt|security/i);
assertClearPdfError(await readErrorText(), 'password');
reportPartial.encryptedDocErrorOk = true;

// Oversized: reader checks file.size before parsing.
await openFreshPicker();
await page.evaluate(async () => {
    const input = document.getElementById('fileInput');
    const huge = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'huge.pdf', {
        type: 'application/pdf',
    });
    Object.defineProperty(huge, 'size', { value: 33 * 1024 * 1024 });
    const dt = new DataTransfer();
    dt.items.add(huge);
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
});
await waitForErrorMatching('oversized error', /32/);
assertClearPdfError(await readErrorText(), 'oversized');
reportPartial.oversizedErrorOk = true;

const unexpectedHosts = [...networkHosts].filter((host) =>
    !host.includes('localhost') && host !== '127.0.0.1');
if (unexpectedHosts.length) {
    throw new Error(
        'Unexpected network hosts during PDF acceptance: ' +
        unexpectedHosts.join(', '));
}

const report = buildPdfAcceptanceReport(reportPartial);
await writeFile(
    path.join(resultsDir, 'pdf-reader-acceptance-report.json'),
    JSON.stringify(report, null, 2));
await context.close();

const required = [
    'smallSearchableOk', 'multiPageNavOk', 'twoColumnOrderOk',
    'encryptedDocErrorOk', 'corruptErrorOk', 'oversizedErrorOk', 'blankErrorOk',
    'packagedAssetsOk', 'noRemoteWorkerOk',
];
for (const key of required) {
    if (!report[key]) {
        throw new Error('PDF packaged acceptance incomplete: ' + key);
    }
}
console.log(JSON.stringify({
    ok: true,
    stage: PDF_READER_ACCEPTANCE_STAGE,
    report,
}, null, 2));
