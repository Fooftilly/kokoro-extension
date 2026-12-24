/**
 * Opens the player of the packaged extension in a real browser, for acceptance scripts.
 *
 * Chromium needs PLAYWRIGHT_MODULE_PATH=.../playwright/index.mjs.
 * Firefox needs GECKODRIVER_PATH and FIREFOX_PATH, and a sound device: without one it
 * reports an error for every clip. A virtual one, such as PulseAudio's null sink, will do.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function requireEnvironment(name) {
    if (!process.env[name]) throw new Error(`${name} is required for this browser acceptance`);
    return process.env[name];
}

/** `openPlayer(storage)` gives a page with evaluate(function, argument), click(id) and close(). */
export async function startChromium() {
    const { chromium } = await import(pathToFileURL(requireEnvironment('PLAYWRIGHT_MODULE_PATH')).href);
    const extension = path.resolve('dist/chrome');
    const profile = await mkdtemp(path.join(tmpdir(), 'kokoro-chromium-'));
    const context = await chromium.launchPersistentContext(profile, {
        channel: process.env.KOKORO_CHROME_CHANNEL || 'chromium',
        headless: true,
        args: [
            `--disable-extensions-except=${extension}`,
            `--load-extension=${extension}`,
            '--autoplay-policy=no-user-gesture-required',
        ],
    });
    return {
        async openPlayer(storage) {
            const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
            await worker.evaluate((values) => chrome.storage.local.set(values), storage);
            const page = await context.newPage();
            await page.goto(`chrome-extension://${new URL(worker.url()).host}/overlay.html`);
            return {
                evaluate: (run, argument) => page.evaluate(run, argument),
                click: (id) => page.click(`#${id}`),
                close: () => page.close(),
            };
        },
        async close() {
            await context.close();
            await rm(profile, { recursive: true, force: true });
        },
    };
}

const FIREFOX_UUID = '11111111-2222-3333-4444-555555555555';
const DRIVER_PORT = 4545;

async function driverRequest(method, address, body) {
    const response = await fetch(`http://127.0.0.1:${DRIVER_PORT}${address}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body && JSON.stringify(body),
    });
    const { value } = await response.json();
    if (!response.ok) throw new Error(`${address}: ${value.message}`);
    return value;
}

async function startFirefoxSession() {
    const manifest = JSON.parse(await readFile('dist/firefox/manifest.json', 'utf8'));
    const { sessionId } = await driverRequest('POST', '/session', { capabilities: { alwaysMatch: {
        timeouts: { script: 600_000 },
        'moz:firefoxOptions': {
            binary: requireEnvironment('FIREFOX_PATH'),
            args: ['-headless'],
            prefs: {
                'extensions.webextensions.uuids': JSON.stringify(
                    { [manifest.browser_specific_settings.gecko.id]: FIREFOX_UUID }),
                'media.autoplay.default': 0,
                'media.autoplay.blocking_policy': 0,
            },
        },
    } } });
    if (!/^[\da-f-]{36}$/i.test(sessionId)) throw new Error(`Unexpected session id: ${sessionId}`);
    return `/session/${sessionId}`;
}

export async function startFirefox() {
    // Extension pages can only be opened from the browser's own context.
    const driver = spawn(requireEnvironment('GECKODRIVER_PATH'),
        ['--allow-system-access', '--port', String(DRIVER_PORT)], { stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
        if (await driverRequest('GET', '/status').catch(() => null)) break;
        await sleep(100);
    }
    let session;
    try {
        session = await startFirefoxSession();
        await driverRequest('POST', `${session}/moz/addon/install`,
            { path: path.resolve('dist/firefox'), temporary: true });
    } catch (error) {
        driver.kill();
        throw error;
    }

    const run = (script, ...args) => driverRequest('POST', `${session}/execute/sync`, { script, args });
    const evaluate = (callback, ...args) => run(`return (${callback})(...arguments);`, ...args);

    async function open(address) {
        await driverRequest('POST', `${session}/moz/context`, { context: 'chrome' });
        await run(`gBrowser.selectedBrowser.fixupAndLoadURIString(arguments[0], {
            triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });`, address);
        await driverRequest('POST', `${session}/moz/context`, { context: 'content' });
        for (let i = 0; i < 200; i++) {
            const isLoaded = await evaluate((url) => location.href === url &&
                document.readyState === 'complete', address).catch(() => false);
            if (isLoaded) return;
            await sleep(25);
        }
        throw new Error(`${address} did not load`);
    }
    const page = (name) => `moz-extension://${FIREFOX_UUID}/${name}`;

    return {
        async openPlayer(storage) {
            await open(page('popup.html'));
            await evaluate((values) => browser.storage.local.set(values), storage);
            await open(page('overlay.html'));
            return {
                evaluate,
                click: (id) => evaluate((element) => document.getElementById(element).click(), id),
                close: () => open('about:blank'),
            };
        },
        async close() {
            await driverRequest('DELETE', session).catch(() => {});
            driver.kill();
        },
    };
}
