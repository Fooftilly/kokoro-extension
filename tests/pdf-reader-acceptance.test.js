/** @jest-environment node */
/**
 * #198 packaged PDF reader acceptance contracts.
 * Exercises real pdfjs-dist legacy fixtures (not fetch mocks) and fails closed
 * if the browser harness / build packaging drops required wiring.
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const helperModule = path.join(root, 'scripts', 'pdf-reader-acceptance.mjs');
const browserHarness = path.join(root, 'scripts', 'pdf-reader-browser-acceptance.mjs');
const firefoxHarness = path.join(root, 'scripts', 'firefox_pdf_reader_acceptance.py');
const buildSourcePath = path.join(root, 'build.js');
const readerSourcePath = path.join(root, 'reader.js');

function runHelperProbe(jsSnippet) {
    return spawnSync(process.execPath, ['--input-type=module', '-e', `
import { pathToFileURL } from 'node:url';
const mod = await import(pathToFileURL(${JSON.stringify(helperModule)}).href);
const {
    PDF_READER_ACCEPTANCE_STAGE,
    PDF_ACCEPTANCE_SMALL_SPEECH,
    assertClearPdfError,
    assertColumnOrder,
    assertNoRemotePdfWorker,
    assertPackagedPdfAssets,
    assertPdfPageSpeech,
    buildPdfAcceptanceReport,
} = mod;
${jsSnippet}
`], { encoding: 'utf8', cwd: root, timeout: 30000 });
}

describe('PDF packaged acceptance helpers (#198)', () => {
    test('assertions fail closed for wrong speech, order, errors, and remote workers', () => {
        const result = runHelperProbe(`
const ok = {
    speech: assertPdfPageSpeech(
        [{ content: PDF_ACCEPTANCE_SMALL_SPEECH }], PDF_ACCEPTANCE_SMALL_SPEECH),
    columns: assertColumnOrder([
        { content: 'Left column one.' },
        { content: 'Left column two.' },
        { content: 'Left column three.' },
        { content: 'Right column one.' },
        { content: 'Right column two.' },
        { content: 'Right column three.' },
    ]),
    remote: assertNoRemotePdfWorker('chrome-extension://x/pdf.worker.min.mjs'),
    assets: assertPackagedPdfAssets(
        'pdf.min.mjs pdf.worker.min.mjs cmaps/ pdfjs-LICENSE',
        "pdfjs-dist/legacy/build/pdf.min.mjs pdf.worker.min.mjs"),
    blank: assertClearPdfError('no extractable text / image-only', 'blank'),
    oversized: assertClearPdfError('PDF files larger than 32 MiB', 'oversized'),
};
const failures = [];
try {
    assertPdfPageSpeech([{ content: 'nope' }], PDF_ACCEPTANCE_SMALL_SPEECH);
    failures.push('speech-accepted');
} catch (error) { failures.push(String(error.message || error)); }
try {
    assertColumnOrder([
        { content: 'Right column one.' },
        { content: 'Left column one.' },
    ]);
    failures.push('columns-accepted');
} catch (error) { failures.push(String(error.message || error)); }
try {
    assertNoRemotePdfWorker('https://cdn.example/pdf.worker.js');
    failures.push('remote-accepted');
} catch (error) { failures.push(String(error.message || error)); }
try {
    assertClearPdfError('something else', 'password');
    failures.push('password-accepted');
} catch (error) { failures.push(String(error.message || error)); }
const report = buildPdfAcceptanceReport({
    smallSearchableOk: true, multiPageNavOk: true, twoColumnOrderOk: true,
    encryptedDocErrorOk: true, corruptErrorOk: true, oversizedErrorOk: true,
    blankErrorOk: true, packagedAssetsOk: true, noRemoteWorkerOk: true,
    browser: 'chromium',
});
process.stdout.write(JSON.stringify({
    ok, failures, stage: PDF_READER_ACCEPTANCE_STAGE, report,
}));
`);
        expect(result.status).toBe(0);
        expect(result.stderr || '').toBe('');
        const payload = JSON.parse(result.stdout);
        expect(payload.stage).toBe('offline-pdf-reader-packaged');
        expect(payload.ok).toEqual({
            speech: true, columns: true, remote: true, assets: true,
            blank: true, oversized: true,
        });
        expect(payload.failures).toHaveLength(4);
        expect(payload.report.stage).toBe(payload.stage);
        expect(payload.report.browser).toBe('chromium');
    });

    test('real legacy PDF.js extracts searchable, multi-page, and two-column fixtures', () => {
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
import { pathToFileURL } from 'node:url';
import { writeFile, mkdtemp } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root = ${JSON.stringify(root)};
const helper = await import(pathToFileURL(${JSON.stringify(helperModule)}).href);
const tmp = await mkdtemp(path.join(os.tmpdir(), 'kokoro-pdf-acc-'));
const readerMjs = path.join(tmp, 'pdf-reader.mjs');
await writeFile(readerMjs, readFileSync(path.join(root, 'pdf-reader.js')));
const {
    createPdfLoadingSession, destroyPdfSession, extractPdfPageBlocks,
} = await import(pathToFileURL(readerMjs).href);
const pdfjs = await helper.loadPackagedPdfjs(root);

async function blocksFor(bytes, page = 1) {
    const copy = bytes.buffer.slice(
        bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const session = createPdfLoadingSession(copy, pdfjs, {
        cMapUrl: 'cmaps/', cMapPacked: true,
    });
    await session.open();
    try { return await extractPdfPageBlocks(session.pdf, page); }
    finally { await destroyPdfSession(session); }
}

const small = await blocksFor(helper.buildSmallSearchablePdf());
helper.assertPdfPageSpeech(small, helper.PDF_ACCEPTANCE_SMALL_SPEECH);

const multiBytes = helper.buildMultiPagePdf();
const multiCopy = multiBytes.buffer.slice(
    multiBytes.byteOffset, multiBytes.byteOffset + multiBytes.byteLength);
const multiSession = createPdfLoadingSession(multiCopy, pdfjs, {
    cMapUrl: 'cmaps/', cMapPacked: true,
});
await multiSession.open();
try {
    helper.assertPdfPageSpeech(
        await extractPdfPageBlocks(multiSession.pdf, 1),
        helper.PDF_ACCEPTANCE_MULTI_PAGE[1]);
    helper.assertPdfPageSpeech(
        await extractPdfPageBlocks(multiSession.pdf, 2),
        helper.PDF_ACCEPTANCE_MULTI_PAGE[2]);
    helper.assertPdfPageSpeech(
        await extractPdfPageBlocks(multiSession.pdf, 3),
        helper.PDF_ACCEPTANCE_MULTI_PAGE[3]);
} finally {
    await destroyPdfSession(multiSession);
}

const columns = await blocksFor(helper.buildTwoColumnPdf());
helper.assertColumnOrder(columns);

let blankMsg = '';
try { await blocksFor(helper.buildImageOnlyPdf()); }
catch (error) { blankMsg = String(error.message || error); }
helper.assertClearPdfError(blankMsg, 'blank');

let corruptMsg = '';
try {
    const corrupt = helper.buildCorruptPdf();
    const s = createPdfLoadingSession(corrupt.buffer.slice(
        corrupt.byteOffset, corrupt.byteOffset + corrupt.byteLength), pdfjs, {});
    await s.open();
    await destroyPdfSession(s);
} catch (error) { corruptMsg = String(error.message || error); }
helper.assertClearPdfError(corruptMsg, 'corrupt');

let passwordMsg = '';
try {
    const locked = helper.buildPasswordProtectedPdfStub();
    const s = createPdfLoadingSession(locked.buffer.slice(
        locked.byteOffset, locked.byteOffset + locked.byteLength), pdfjs, {});
    await s.open();
    await destroyPdfSession(s);
} catch (error) { passwordMsg = String(error.message || error); }
helper.assertClearPdfError(passwordMsg, 'password');

process.stdout.write(JSON.stringify({
    small: small.map((b) => b.content),
    columns: columns.map((b) => b.content),
    blankMsg, corruptMsg, passwordMsg,
}));
`], { encoding: 'utf8', cwd: root, timeout: 60000 });
        expect(result.status).toBe(0);
        const payload = JSON.parse(result.stdout);
        expect(payload.small.join(' ')).toContain('Hello searchable PDF.');
        expect(payload.columns.some((c) => c.includes('Left column'))).toBe(true);
        expect(payload.blankMsg).toMatch(/no extractable text|image-only/i);
        expect(payload.corruptMsg.length).toBeGreaterThan(0);
        expect(payload.passwordMsg).toMatch(/password|encrypt|security/i);
    });

    test('browser harness and build packaging stay wired for #198', () => {
        expect(fs.existsSync(browserHarness)).toBe(true);
        const harness = fs.readFileSync(browserHarness, 'utf8');
        expect(harness).toMatch(/pdf-reader-acceptance\.mjs/);
        expect(harness).toMatch(/buildSmallSearchablePdf/);
        expect(harness).toMatch(/buildMultiPagePdf/);
        expect(harness).toMatch(/buildTwoColumnPdf/);
        expect(harness).toMatch(/buildCorruptPdf/);
        expect(harness).toMatch(/buildImageOnlyPdf/);
        expect(harness).toMatch(/buildPasswordProtectedPdfStub/);
        expect(harness).toMatch(/assertColumnOrder/);
        expect(harness).toMatch(/assertClearPdfError/);
        expect(harness).toMatch(/#nextChapter/);
        expect(harness).toMatch(/load-extension=/);
        expect(harness).toMatch(/dist\/chrome/);
        expect(harness).toMatch(/33 \* 1024 \* 1024/);
        // MV3 extension CSP blocks Playwright waitForFunction (unsafe-eval).
        expect(harness).toMatch(/pollUntil/);
        expect(harness).not.toMatch(/page\.waitForFunction/);

        expect(fs.existsSync(firefoxHarness)).toBe(true);
        const firefox = fs.readFileSync(firefoxHarness, 'utf8');
        expect(firefox).toMatch(/FIREFOX_BINARY/);
        expect(firefox).toMatch(/pdf-reader-acceptance\.mjs/);
        expect(firefox).toMatch(/install_addon/);
        expect(firefox).toMatch(/moz-extension/);
        expect(firefox).toMatch(/buildSmallSearchablePdf|PDF_ACCEPTANCE_SMALL_SPEECH/);
        expect(firefox).toMatch(/#nextChapter/);
        expect(firefox).toMatch(/33 \* 1024 \* 1024/);
        expect(firefox).toMatch(/offline-pdf-reader-packaged/);

        const buildSource = fs.readFileSync(buildSourcePath, 'utf8');
        expect(buildSource).toMatch(/pdfjs-dist\/legacy\/build\/pdf\.min\.mjs/);
        expect(buildSource).toMatch(/pdf\.worker\.min\.mjs/);
        expect(buildSource).toMatch(/cmaps/);

        const reader = fs.readFileSync(readerSourcePath, 'utf8');
        expect(reader).toMatch(/createPdfLoadingSession/);
        expect(reader).toMatch(/pdf\.min\.mjs/);
        expect(reader).toMatch(/cmaps\//);
        expect(reader).not.toMatch(/https:\/\/.*pdf/);
    });
});
