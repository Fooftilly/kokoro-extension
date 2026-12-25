"""Real, opt-in Kokoro model inference inside a temporary Firefox MV3 extension.

Default: ONNX q8 + dictionary. KOKORO_FIREFOX_PROVIDER=mediapipe tests official
MediaPipe CPU separately, so large runtimes never share one Firefox renderer.
No model weights are committed; locally pinned models are rehashed before reuse.
"""
import contextlib
import hashlib
import http.server
import json
import math
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit

import urllib3
from selenium import webdriver
from selenium.webdriver.firefox.options import Options
from selenium.webdriver.firefox.service import Service as FirefoxService
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import WebDriverWait

from firefox_article_selection_acceptance import (
    assert_distinct_article_selection_audio_hashes,
    article_selection_storage_config,
    load_article_selection_fixture,
    origin_article_selection_stage_enabled,
    require_article_selection_backend,
)
from firefox_epub_acceptance import (
    assert_bookmark_jump_did_not_autoplay,
    assert_distinct_chapter_audio_hashes,
    assert_highlighted_block,
    assert_lock_manager_available,
    assert_progress_cleared_or_first_chapter,
    assert_resume_banner_visible,
    assert_stale_progress_snapshots_unchanged,
    bookmark_snapshot_from_store,
    build_progress_acceptance_report,
    epub_backend_variant,
    origin_epub_stage_enabled,
    reader_storage_config,
    require_epub_backend,
    READER_PROGRESS_SAVE_DEBOUNCE_MS,
    READER_PROGRESS_SAVE_SETTLE_BUFFER_MS,
)
from firefox_long_form_memory_acceptance import (
    LONG_FORM_SENTENCE_COUNT,
    assert_bounded_audio_manager_stats,
    assert_long_form_cache_window_near,
    assert_long_form_heap_delta,
    decode_long_form_wav_pcm16_metrics,
    finalize_long_form_memory_acceptance_report,
    load_long_form_fixture,
    origin_long_form_memory_stage_enabled,
    require_long_form_backend,
    should_sample_long_form_waveform,
)
from firefox_overlay_controls_acceptance import (
    assert_overlay_paused_after_toggle,
    assert_overlay_playback_confirmed,
    assert_overlay_settings,
    assert_overlay_wav_snapshot,
    build_overlay_controls_report,
    overlay_seed_for_backend,
)
from reader_acceptance_epub import (
    READER_ACCEPTANCE_SPEECH,
    READER_ACCEPTANCE_THIRD_BLOCKS,
    build_reader_acceptance_epub,
)


def pinned_manifest(provider):
    # Read the fixed in-repository catalog as ESM without trusting external
    # paths. Keep the default ONNX+dictionary acceptance unchanged.
    code = (
        "import {readFile} from 'node:fs/promises'; "
        "const catalog = await readFile('model-catalog.js'); "
        "const source = 'data:text/javascript;base64,' + catalog.toString('base64'); "
        "const {manifestForVariant,dictionaryManifest} = await import(source); "
        "const provider = process.argv[1]; "
        "console.log(JSON.stringify(provider === 'both' "
        " ? [manifestForVariant('onnx', 'q8'), "
        "manifestForVariant('mediapipe', 'cpu'), dictionaryManifest()] "
        " : provider === 'dictionary' ? [dictionaryManifest()] : provider === 'mediapipe' "
        " ? [manifestForVariant('mediapipe', 'cpu')] "
        " : [manifestForVariant('onnx', 'q8'), dictionaryManifest()]));"
    )
    result = subprocess.run(
        ["node", "--input-type=module", "-e", code, provider],
        check=True, capture_output=True, text=True,
    )
    return json.loads(result.stdout)

def verified_assets(manifest, directory):
    files = {}
    http = urllib3.PoolManager()
    for asset in manifest["assets"]:
        name = asset["path"]
        # The model comes from official Hugging Face; CMUdict is pinned to its
        # original upstream GitHub commit. Neither URL is user-controlled.
        url = urlsplit(asset["url"])
        if manifest["provider"] == "dictionary":
            host = "raw.githubusercontent.com"
            expected = f"/cmusphinx/cmudict/{manifest['revision']}/cmudict.dict"
        elif manifest["provider"] == "mediapipe":
            host = "huggingface.co"
            expected = (f"/litert-community/Kokoro-82M/"
                        f"resolve/{manifest['revision']}/{name}")
        elif manifest["provider"] == "onnx":
            host = "huggingface.co"
            expected = (f"/onnx-community/Kokoro-82M-v1.0-ONNX/"
                        f"resolve/{manifest['revision']}/{name}")
        else:
            raise ValueError("Unsupported model provider")
        if (url.scheme != "https" or url.netloc != host or
                url.path != expected or url.query or url.fragment):
            raise ValueError("Untrusted or unpinned model/dictionary asset URL")
        digest_bytes = __import__("base64").b64decode(asset["integrity"][7:])
        digest = digest_bytes.hex()
        filename = directory / digest
        reused = Path(tempfile.gettempdir()) / "kokoro-live-models" / digest

        def matches_pinned_file(candidate):
            if not candidate.is_file() or candidate.stat().st_size != asset["bytes"]:
                return False
            hasher = hashlib.sha256()
            with candidate.open("rb") as source:
                while block := source.read(1024 * 1024):
                    hasher.update(block)
            return hasher.digest() == digest_bytes

        if matches_pinned_file(reused):
            files[digest] = reused
            print("Reused checksum-verified local model data", name, asset["bytes"], flush=True)
            continue

        with http.request("GET", asset["url"], preload_content=False,
                          timeout=urllib3.Timeout(connect=15, read=90)) as source, \
                open(filename, "wb") as target:
            if source.status != 200:
                raise RuntimeError(f"Official model download returned HTTP {source.status}")
            hasher = hashlib.sha256()
            size = 0
            while block := source.read(1024 * 1024):
                size += len(block)
                if size > asset["bytes"]:
                    raise ValueError("Official model asset exceeds the pinned size")
                target.write(block)
                hasher.update(block)
        if size != asset["bytes"] or hasher.digest() != digest_bytes:
            raise ValueError("Unverified model data " + name)
        files[digest] = filename
        print("Downloaded and verified official model data", name, size, flush=True)
    return files



def run_dictionary_ui_acceptance(driver):
    """Exercise genuine Firefox extension Download/Cancel/Retry/Remove UI."""
    row = '[data-variant="dictionary-english"]'
    driver.refresh()  # Remove the earlier page-window no-fetch assertion guard.
    WebDriverWait(driver, 30).until(
        lambda d: "Not installed" in
        d.find_element(By.CSS_SELECTOR, row + " .model-status").text
        and d.find_element(By.CSS_SELECTOR, row + " .model-download").is_enabled()
    )
    button = row + " .model-download"
    # Each Marionette script has its own sandbox: install the fetch hook on the
    # actual extension page and export the callback into that window.
    driver.execute_script("""
        const page=window.wrappedJSObject||window;
        const original=page.fetch;
        if(typeof original!=='function')throw Error('Missing page fetch');
        page.__dictionaryUiOriginalFetch=original;
        page.__dictionaryUiStalledFetches=0;
        const stall=(input,options)=>{
            const url=String(input?.url||input);
            if(!url.includes('/cmudict.dict'))return original.apply(page,[input,options]);
            page.__dictionaryUiStalledFetches++;
            return new Promise((resolve,reject)=>{
                const cancel=()=>reject(new DOMException('Download aborted','AbortError'));
                if(options?.signal?.aborted)cancel();
                else options?.signal?.addEventListener('abort',cancel,{once:true});
            });
        };
        if(typeof exportFunction==='function')
            exportFunction(stall,page,{defineAs:'fetch'});
        else page.fetch=stall;
    """)
    driver.find_element(By.CSS_SELECTOR, button).click()
    try:
        WebDriverWait(driver, 45).until(
            lambda d: d.find_element(By.CSS_SELECTOR, button).text == "Cancel download"
            and d.find_element(By.CSS_SELECTOR, button).is_enabled()
            and d.execute_script(
                "return (window.wrappedJSObject||window).__dictionaryUiStalledFetches===1"
            )
        )
    except Exception as exc:
        status = driver.find_element(By.CSS_SELECTOR, row + " .model-status").text
        raise RuntimeError("Firefox UI did not start the abortable pinned fetch; "
                           "check headless optional host permission prompt: " + status) from exc
    driver.find_element(By.CSS_SELECTOR, button).click()
    WebDriverWait(driver, 30).until(
        lambda d: "Download cancelled" in
        d.find_element(By.CSS_SELECTOR, row + " .model-status").text
        and d.find_element(By.CSS_SELECTOR, button).is_enabled()
        and d.find_element(By.CSS_SELECTOR, button).text.startswith("Download")
        and d.find_element(By.CSS_SELECTOR, row + " .model-download-progress")
        .get_attribute("hidden") is not None
    )
    cancelled = driver.execute_async_script("""
        const done=arguments[arguments.length-1];
        (async()=>{
            const [{ModelDataStore},{dictionaryManifest}]=await Promise.all([
                import('./model-data-store.js'),import('./model-catalog.js')]);
            const store=new ModelDataStore({
                origin:browser.runtime.getURL('/'),cacheStorage:caches,
                fetchImpl:()=>{throw Error('Cancelled download unexpectedly fetched')},
                responseClass:Response,streamClass:TransformStream});
            return {...(await store.status(dictionaryManifest())),
                stalledFetches:(window.wrappedJSObject||window).__dictionaryUiStalledFetches};
        })().then(done,e=>done({error:String(e)}));
    """)
    if (cancelled.get("ready") or cancelled.get("storedBytes") != 0 or
            cancelled.get("stalledFetches") != 1):
        raise RuntimeError("Firefox Cancel left cached bytes or skipped real fetch: " +
                           str(cancelled))
    # Only the explicit second click is permitted to fetch the actual HTTPS
    # dictionary; preserve its count on the real page across Marionette calls.
    driver.execute_script("""
        const page=window.wrappedJSObject||window;
        const original=page.__dictionaryUiOriginalFetch;
        if(typeof original!=='function')throw Error('Missing native fetch');
        page.__dictionaryUiRealFetches=0;
        const tracked=(input,options)=>{
            const url=String(input?.url||input);
            if(url.includes('/cmudict.dict'))page.__dictionaryUiRealFetches++;
            return original.apply(page,[input,options]);
        };
        if(typeof exportFunction==='function')
            exportFunction(tracked,page,{defineAs:'fetch'});
        else page.fetch=tracked;
    """)
    driver.find_element(By.CSS_SELECTOR, button).click()
    WebDriverWait(driver, 120).until(
        lambda d: "Installed" in
        d.find_element(By.CSS_SELECTOR, row + " .model-status").text
        and d.find_element(By.CSS_SELECTOR, row + " .model-remove").is_enabled()
        and d.find_element(By.CSS_SELECTOR, row + " .model-download-progress")
        .get_attribute("value") == "100"
    )
    installed = driver.execute_async_script("""
        const done=arguments[arguments.length-1];
        (async()=>{
            const [{ModelDataStore},{dictionaryManifest}]=await Promise.all([
                import('./model-data-store.js'),import('./model-catalog.js')]);
            const manifest=dictionaryManifest();
            const store=new ModelDataStore({
                origin:browser.runtime.getURL('/'),cacheStorage:caches,
                fetchImpl:()=>{throw Error('Post-download verification fetched data')},
                responseClass:Response,streamClass:TransformStream});
            const status=await store.status(manifest);
            const verified=await store.verifyAndPruneCorrupt(manifest);
            const permission=await browser.permissions.contains({
                origins:[new URL(manifest.assets[0].url).origin+'/*']});
            return {status,verified,permission,
                actualHostFetches:(window.wrappedJSObject||window).__dictionaryUiRealFetches};
        })().then(done,e=>done({error:String(e)}));
    """)
    status = installed.get("status") or {}
    verified = installed.get("verified") or {}
    if (not installed.get("permission") or installed.get("actualHostFetches") != 1 or
            not status.get("ready") or status.get("storedBytes") != status.get("totalBytes") or
            not verified.get("ready") or verified.get("removedAssets") != 0):
        raise RuntimeError("Firefox UI retry permission/fetch/SHA-256 failed: " + str(installed))
    driver.find_element(By.CSS_SELECTOR, row + " .model-remove").click()
    WebDriverWait(driver, 30).until(
        lambda d: "Not installed" in
        d.find_element(By.CSS_SELECTOR, row + " .model-status").text
        and not d.find_element(By.CSS_SELECTOR, row + " .model-remove").is_enabled()
        and d.find_element(By.CSS_SELECTOR, button).is_enabled()
    )
    removed = driver.execute_async_script("""
        const done=arguments[arguments.length-1];
        (async()=>{
            const [{ModelDataStore},{dictionaryManifest}]=await Promise.all([
                import('./model-data-store.js'),import('./model-catalog.js')]);
            const store=new ModelDataStore({
                origin:browser.runtime.getURL('/'),cacheStorage:caches,
                fetchImpl:()=>{throw Error('Removal unexpectedly fetched data')},
                responseClass:Response,streamClass:TransformStream});
            return store.status(dictionaryManifest());
        })().then(done,e=>done({error:String(e)}));
    """)
    if removed.get("ready") or removed.get("storedBytes") != 0 or removed.get("error"):
        raise RuntimeError("Firefox UI Remove left dictionary data: " + str(removed))
    driver.execute_script("""
        const page=window.wrappedJSObject||window;
        if(typeof page.__dictionaryUiOriginalFetch!=='function')
            throw Error('Lost page native fetch');
        page.fetch=page.__dictionaryUiOriginalFetch;
        delete page.__dictionaryUiOriginalFetch;
    """)
    return {"success": True, "browser": "firefox",
            "cancelledStalledDownload": True, "cacheEmptyAfterCancel": True,
            "realOfficialHttpsRetryFetches": installed["actualHostFetches"],
            "narrowHostPermissionGranted": installed["permission"],
            "fullPinnedBytes": status["totalBytes"],
            "sha256VerifiedAfterUiRetry": True,
            "uiProgressReached100": True, "uiRemoveClearedCache": True}


def wait_for_real_download_completion(driver, row, timeout, label):
    """Wait for explicit Download to finish or fail; do not approve permissions."""
    try:
        WebDriverWait(driver, timeout).until(
            lambda d: (
                ("Installed" in d.find_element(
                    By.CSS_SELECTOR, row + " .model-status").text
                 and d.find_element(
                    By.CSS_SELECTOR, row + " .model-download-progress"
                 ).get_attribute("value") == "100")
                or any(word in d.find_element(
                    By.CSS_SELECTOR, row + " .model-status").text.lower()
                    for word in ("permission was denied", "permission failed",
                                 "cannot request", "download failed"))
            )
        )
    except Exception as exc:
        status = driver.find_element(By.CSS_SELECTOR, row + " .model-status").text
        raise RuntimeError("Firefox " + label +
                           " download UI did not complete (permission or transfer): " +
                           status) from exc
    status = driver.find_element(By.CSS_SELECTOR, row + " .model-status").text
    if "Installed" not in status:
        raise RuntimeError("Firefox " + label + " download UI failed: " + status)
    return status


def restore_onnx_dictionary_from_real_ui(driver):
    """Install the pinned dictionary by an explicit Firefox UI click.

    The preceding Download/Cancel/Retry/Remove dictionary test finishes with
    an empty cache. ONNX English synthesis requires the dictionary installed.
    """
    row = '[data-variant="dictionary-english"]'
    WebDriverWait(driver, 30).until(
        lambda d: "Not installed" in d.find_element(
            By.CSS_SELECTOR, row + " .model-status").text
        and d.find_element(By.CSS_SELECTOR, row + " .model-download").is_enabled()
    )
    driver.find_element(By.CSS_SELECTOR, row + " .model-download").click()
    wait_for_real_download_completion(driver, row, 180, "dictionary")

    report = driver.execute_async_script("""
        const done=arguments[arguments.length-1];
        (async()=>{
            const [{ModelDataStore,formatModelSize},{dictionaryManifest}]=await Promise.all([
                import('./model-data-store.js'),import('./model-catalog.js')]);
            const manifest=dictionaryManifest();
            const store=new ModelDataStore({
                origin:browser.runtime.getURL('/'),cacheStorage:caches,
                fetchImpl:()=>{throw Error('Dictionary check unexpectedly fetched')},
                responseClass:Response,streamClass:TransformStream});
            const status=await store.status(manifest);
            const verified=await store.verifyAndPruneCorrupt(manifest);
            const row=document.querySelector('[data-variant="dictionary-english"]');
            const permission=await browser.permissions.contains({
                origins:[new URL(manifest.assets[0].url).origin+'/*']});
            return {ready:status.ready,storedBytes:status.storedBytes,
                expectedBytes:status.totalBytes,
                verified:verified.ready&&verified.removedAssets===0&&
                    verified.missingAssets===0,
                permission,displayedSizeMatchesManifest:row.querySelector(
                    '.model-status').textContent.includes(formatModelSize(
                        status.totalBytes))};
        })().then(done,e=>done({error:String(e)}));
    """)
    if (report.get("error") or not report.get("ready") or
            not report.get("verified") or not report.get("permission") or
            not report.get("displayedSizeMatchesManifest") or
            report.get("storedBytes") != report.get("expectedBytes") or
            report.get("expectedBytes") != 3618488):
        raise RuntimeError("Firefox restored dictionary integrity failed: " + str(report))
    return report


class FirefoxOriginModelVerificationError(RuntimeError):
    """Preserve structured verification evidence when a full-model gate fails."""

    def __init__(self, report):
        self.report = report
        super().__init__(
            "Firefox official-origin model verification failed: " +
            json.dumps(report, sort_keys=True))


def run_model_origin_ui_acceptance(driver, manifest):
    """Real Firefox model-manager Download with pinned HTTPS data, not loopback preload.

    The hook is installed in the extension's actual page window. Firefox
    Marionette's per-command sandbox must not silently conceal transfer counts.
    """
    provider = manifest["provider"]
    variant = manifest["variant"]
    if (provider, variant) not in (("mediapipe", "cpu"), ("onnx", "q8")):
        raise ValueError("Origin acceptance supports MediaPipe CPU and ONNX q8")
    row = f'[data-variant="{provider}-{variant}"]'
    expected_urls = [asset["url"] for asset in manifest["assets"]]
    stalled_voice_url = expected_urls[1] if provider == "onnx" else None
    # Do not let a stale cached install pass without any actual upstream fetch.
    prior = driver.execute_async_script("""
        const [provider,variant,done]=arguments;
        (async()=>{
            const [{ModelDataStore},{manifestForVariant}]=await Promise.all([
                import('./model-data-store.js'),import('./model-catalog.js')]);
            const store=new ModelDataStore({
                origin:browser.runtime.getURL('/'),cacheStorage:caches,
                fetchImpl:()=>{throw Error('Unexpected fetch during origin cache reset')},
                responseClass:Response,streamClass:TransformStream});
            await store.remove(manifestForVariant(provider,variant));
            const otherProvider=provider==='onnx'?'mediapipe':'onnx';
            const variants=provider==='onnx'?['cpu','gpu']:['q8'];
            return Promise.all(variants.map(async v=>({
                variant:v,...await store.status(manifestForVariant(otherProvider,v))})));
        })().then(value=>done({success:true,otherProviderBefore:value}),
            e=>done({success:false,error:String(e)}));
    """, provider, variant)
    if not prior.get("success"):
        raise RuntimeError("Firefox model origin reset failed: " + str(prior))
    driver.refresh()
    WebDriverWait(driver, 30).until(
        lambda d: "Not installed" in d.find_element(
            By.CSS_SELECTOR, row + " .model-status").text
        and d.find_element(By.CSS_SELECTOR, row + " .model-download").is_enabled()
    )
    driver.execute_script("""
        const page=window.wrappedJSObject||window;
        const expected=new Set(arguments[0]);
        const stallUrl=arguments[1];
        page.__originModelStallVoice=!!stallUrl;
        const original=page.fetch;
        if(typeof original!=='function')throw Error('Missing native model fetch');
        const stats={requests:[],bytesByUrl:{},completed:[],unexpected:[]};
        page.__originModelOriginalFetch=original;
        // Marionette's later commands use a different JS sandbox. Return a
        // primitive JSON snapshot through an exported page function instead
        // of exposing a cross-compartment mutable object to that sandbox.
        const snapshot=()=>JSON.stringify(stats);
        if(typeof exportFunction==='function')
            exportFunction(snapshot,page,{defineAs:'__originModelStatsJson'});
        else page.__originModelStatsJson=snapshot;
        const counted=async(input,options)=>{
            const url=String(input?.url||input);
            if(/^https?:/i.test(url)&&!expected.has(url)){
                stats.unexpected.push(url);
                throw Error('Unpinned HTTP(S) model fetch: '+url);
            }
            if(!expected.has(url))return original.apply(page,[input,options]);
            stats.requests.push(url);
            if(url===stallUrl && page.__originModelStallVoice){
                return new Promise((resolve,reject)=>{
                    const abort=()=>reject(new page.DOMException('Download aborted','AbortError'));
                    if(options?.signal?.aborted)abort();
                    else options?.signal?.addEventListener('abort',abort,{once:true});
                });
            }
            const response=await original.apply(page,[input,options]);
            if(!response.ok||!response.body)return response;
            stats.bytesByUrl[url]=0;
            const body=response.body.pipeThrough(new page.TransformStream({
                transform(chunk,controller){
                    stats.bytesByUrl[url]+=chunk.byteLength;
                    controller.enqueue(chunk);
                },
                flush(){stats.completed.push(url)}
            }));
            return new page.Response(body,{status:response.status,
                statusText:response.statusText,headers:response.headers});
        };
        if(typeof exportFunction==='function')
            exportFunction(counted,page,{defineAs:'fetch'});
        else page.fetch=counted;
        if(typeof page.fetch!=='function')
            throw Error('Model download fetch instrumentation unavailable');
    """, expected_urls, stalled_voice_url)
    button = row + " .model-download"
    driver.find_element(By.CSS_SELECTOR, button).click()

    cancelled_retry = None
    if provider == "onnx":
        # ONNX contains a 92-MB graph followed by a ~0.5-MB voice embedding.
        # Stall only the voice fetch, then Cancel via the real UI. A partial
        # install must preserve the previously verified graph, not silently
        # restart it when the user explicitly retries.
        try:
            WebDriverWait(driver, 480).until(
                lambda d: (
                    (stalled_voice_url in json.loads(d.execute_script(
                        "return (window.wrappedJSObject||window).__originModelStatsJson()"
                    ))["requests"]
                     and d.find_element(By.CSS_SELECTOR, button).text ==
                     "Cancel download")
                    or any(word in d.find_element(
                        By.CSS_SELECTOR, row + " .model-status").text.lower()
                        for word in ("permission was denied", "permission failed",
                                     "cannot request", "download failed"))
                )
            )
        except Exception as exc:
            ui = driver.find_element(By.CSS_SELECTOR, row + " .model-status").text
            raise RuntimeError("Firefox ONNX voice-stall acceptance did not "
                               "reach cancellable second asset: " + ui) from exc
        if driver.find_element(By.CSS_SELECTOR, button).text != "Cancel download":
            raise RuntimeError("Firefox ONNX first Download/permission failed: " +
                               driver.find_element(By.CSS_SELECTOR,
                                                   row + " .model-status").text)
        driver.find_element(By.CSS_SELECTOR, button).click()
        WebDriverWait(driver, 60).until(
            lambda d: "Download cancelled" in d.find_element(
                By.CSS_SELECTOR, row + " .model-status").text
            and d.find_element(By.CSS_SELECTOR, button).is_enabled()
            and d.find_element(By.CSS_SELECTOR, button).text.startswith("Download")
            and d.find_element(By.CSS_SELECTOR, row + " .model-download-progress")
                .get_attribute("hidden") is not None
        )
        cancelled_retry = driver.execute_async_script("""
            const done=arguments[arguments.length-1];
            (async()=>{
                const [{ModelDataStore},{manifestForVariant}]=await Promise.all([
                    import('./model-data-store.js'),import('./model-catalog.js')]);
                const store=new ModelDataStore({
                    origin:browser.runtime.getURL('/'),cacheStorage:caches,
                    fetchImpl:()=>{throw Error('Cancel unexpectedly fetched model')},
                    responseClass:Response,streamClass:TransformStream});
                const m=manifestForVariant('onnx','q8');
                const status=await store.status(m);
                const verified=await store.verifyAndPruneCorrupt(m);
                return {status,verified};
            })().then(done,e=>done({error:String(e)}));
        """)
        graph_bytes = manifest["assets"][0]["bytes"]
        status = cancelled_retry.get("status") or {}
        verified = cancelled_retry.get("verified") or {}
        if (cancelled_retry.get("error") or status.get("ready") or
                status.get("storedBytes") != graph_bytes or
                verified.get("ready") or verified.get("removedAssets") != 0 or
                verified.get("missingAssets") != 1):
            raise RuntimeError("Firefox ONNX Cancel failed to retain only the "
                               "verified graph: " + str(cancelled_retry))
        driver.execute_script("""
            const page=window.wrappedJSObject||window;
            if(typeof page.__originModelStatsJson!=='function')
                throw Error('Origin fetch counters missing before Retry');
            page.__originModelStallVoice=false;
        """)
        driver.find_element(By.CSS_SELECTOR, button).click()

    # Headless permission refusal must fail visibly; Selenium cannot grant it.
    ui_status = wait_for_real_download_completion(driver, row, 480, provider)

    report = driver.execute_async_script("""
        const [provider,variant,done]=arguments;
        (async()=>{
            const [{ModelDataStore,formatModelSize},{manifestForVariant,dictionaryManifest}]=await Promise.all([
                import('./model-data-store.js'),import('./model-catalog.js')]);
            const manifest=manifestForVariant(provider,variant);
            const store=new ModelDataStore({
                origin:browser.runtime.getURL('/'),cacheStorage:caches,
                fetchImpl:()=>{throw Error('Verification unexpectedly fetched model')},
                responseClass:Response,streamClass:TransformStream});
            const status=await store.status(manifest);
            // The previous real Firefox MediaPipe run stored the exact pinned
            // byte count but reported fullSha256Verified:false. Capture a
            // bounded-memory, non-destructive SHA-256 diagnosis BEFORE the
            // user-facing verifier may prune a genuinely corrupt cache entry.
            // Never accept the diagnostic digest as a substitute for the real
            // ModelDataStore.verifyAndPruneCorrupt() integrity gate.
            let cachedModelDigestDiagnostic=null;
            if(manifest.assets.some(asset=>asset.path.endsWith('.litertlm'))){
                try{
                    const asset=manifest.assets.find(a=>a.path.endsWith('.litertlm'));
                    const cache=await caches.open('kokoro-model-data-v1');
                    const entry=await cache.match(store.key(manifest,asset));
                    cachedModelDigestDiagnostic={
                        entryFound:!!entry,
                        metadataMatches:store.isCurrent(entry,asset),
                    };
                    if(entry){
                        const {IncrementalSha256}=await import('./sha256-stream.js');
                        const blob=await entry.blob();
                        const reader=blob.stream().getReader();
                        const hasher=new IncrementalSha256();
                        let chunks=0,nonUint8Chunks=0;
                        let firstChunkLength=null;
                        try{
                            for(;;){
                                const {done,value}=await reader.read();
                                if(done)break;
                                if(!ArrayBuffer.isView(value)||typeof value.byteLength!=='number'){
                                    throw Error('Cached Blob yielded non-byte stream chunk');
                                }
                                if(!(value instanceof Uint8Array))nonUint8Chunks++;
                                const bytes=new Uint8Array(
                                    value.buffer,value.byteOffset,value.byteLength);
                                firstChunkLength??=bytes.byteLength;
                                hasher.update(bytes);
                                chunks++;
                            }
                        }finally{
                            reader.releaseLock();
                        }
                        const actual='sha256-'+btoa(String.fromCharCode(...hasher.digest()));
                        Object.assign(cachedModelDigestDiagnostic,{
                            blobBytes:blob.size,bytesHashed:hasher.totalBytes,
                            chunks,nonUint8Chunks,firstChunkLength,
                            computedSha256:actual,expectedSha256:asset.integrity,
                            digestMatchesPinned:actual===asset.integrity,
                        });
                    }
                }catch(error){
                    cachedModelDigestDiagnostic={error:String(error)};
                }
            }
            const verified=await store.verifyAndPruneCorrupt(manifest);
            const afterVerification=await store.status(manifest);
            const page=window.wrappedJSObject||window;
            if(typeof page.__originModelStatsJson!=='function')
                throw Error('Lost real Firefox page transfer counters');
            const stats=JSON.parse(page.__originModelStatsJson());
            const urls=manifest.assets.map(a=>a.url);
            const expectedBytes=manifest.assets.reduce((n,a)=>n+a.bytes,0);
            const receivedBytes=urls.reduce(
                (n,url)=>n+(stats.bytesByUrl[url]||0),0);
            const otherProvider=provider==='onnx'?'mediapipe':'onnx';
            const otherVariants=provider==='onnx'?['cpu','gpu']:['q8'];
            const otherProviderAfter=await Promise.all(otherVariants.map(
                async v=>({variant:v,...await store.status(
                    manifestForVariant(otherProvider,v))})));
            const dictionary=provider==='onnx'
                ? await store.verifyAndPruneCorrupt(dictionaryManifest()) : null;
            const row=document.querySelector('[data-variant="'+provider+'-'+variant+'"]');
            const permission=await browser.permissions.contains({
                origins:[new URL(urls[0]).origin+'/*']});
            return {
                success:true,provider,variant,permission,
                expectedBytes,receivedBytes,cachedBytes:status.storedBytes,
                pinnedAssets:manifest.assets.map(a=>({path:a.path,bytes:a.bytes})),
                requests:stats.requests,completedUrls:stats.completed,
                unexpectedUrls:stats.unexpected,
                fullSha256Verified:verified.ready&&verified.removedAssets===0&&
                    verified.missingAssets===0,
                sha256Verification:verified,
                statusAfterVerification:afterVerification,
                cachedModelDigestDiagnostic,
                progressPercent:row.querySelector('.model-download-progress').value,
                displayedSizeMatchesManifest:row.querySelector('.model-download')
                    .textContent.includes(formatModelSize(expectedBytes))&&
                    row.querySelector('.model-status').textContent
                        .includes(formatModelSize(expectedBytes)),
                otherProviderAfter,
                dictionaryIntegrityVerified:dictionary?
                    dictionary.ready&&dictionary.removedAssets===0&&
                    dictionary.missingAssets===0:null,
            };
        })().then(done,e=>done({success:false,error:String(e)}));
    """, provider, variant)
    expected_bytes = sum(a["bytes"] for a in manifest["assets"])
    expected_requests = ([expected_urls[0], expected_urls[1], expected_urls[1]]
                         if provider == "onnx" else expected_urls)
    if (not report.get("success") or not report.get("permission") or
            not report.get("fullSha256Verified") or
            not report.get("displayedSizeMatchesManifest") or
            report.get("expectedBytes") != expected_bytes or
            report.get("receivedBytes") != expected_bytes or
            report.get("cachedBytes") != expected_bytes or
            report.get("progressPercent") != 100 or
            report.get("requests") != expected_requests or
            report.get("unexpectedUrls") or
            sorted(report.get("completedUrls", [])) != sorted(expected_urls) or
            report.get("otherProviderAfter") != prior["otherProviderBefore"] or
            (provider == "onnx" and not report.get("dictionaryIntegrityVerified"))):
        raise FirefoxOriginModelVerificationError(report)
    report["otherProviderBefore"] = prior["otherProviderBefore"]
    if cancelled_retry:
        report["cancelRetry"] = {
            "cancelledDuringSecondAsset": True,
            "verifiedFirstAssetPreserved": True,
            "missingAssetCountAfterCancel": 1,
            "explicitRetryFetchedOnlyMissingVoice": True,
            "requestsBeforeAndAfterRetry": report["requests"],
        }
    return report



def _open_persistent_firefox(profile, quota_limit_kib=None):
    options = Options()
    options.binary_location = os.environ["FIREFOX_BINARY"]
    options.add_argument("-headless")
    options.add_argument("-profile")
    options.add_argument(str(profile))
    options.set_preference("xpinstall.signatures.required", False)
    if quota_limit_kib is not None:
        # Real Gecko QuotaManager pref, in KiB; applied only to an isolated
        # Developer Edition profile used by the manual Firefox quota test.
        if quota_limit_kib not in (8192, 131072):
            raise ValueError("Unexpected Firefox quota-test limit")
        options.set_preference("dom.quotaManager.temporaryStorage.fixedLimit",
                               quota_limit_kib)
    # Geckodriver 0.37.1 requires this explicit flag for CHROME-context
    # AddonManager/Services checks; Firefox browser arguments are insufficient.
    service = FirefoxService(service_args=["--allow-system-access"])
    browser = webdriver.Firefox(options=options, service=service)
    browser.set_script_timeout(250)
    # Geckodriver exposes the effective on-disk profile. Refuse a silently
    # cloned/temporary profile: it would make the restart test meaningless.
    effective_profile = browser.capabilities.get("moz:profile")
    if (not effective_profile or
            Path(effective_profile).resolve() != Path(profile).resolve()):
        browser.quit()
        raise RuntimeError("Firefox did not reuse the requested persistent profile")
    if not isinstance(browser.capabilities.get("moz:processID"), int):
        browser.quit()
        raise RuntimeError("Firefox parent-process PID unavailable")
    return browser

def _persistent_firefox_extension_origin(browser, addon_id):
    browser.set_context("chrome")
    try:
        mapping = json.loads(browser.execute_script(
            "return Services.prefs.getStringPref("
            "'extensions.webextensions.uuids', '{}');"
        ))
        unsigned_allowed = browser.execute_script(
            "return Services.prefs.getBoolPref('xpinstall.signatures.required');"
        ) is False
    finally:
        browser.set_context("content")
    if not unsigned_allowed:
        raise RuntimeError("Firefox profile still enforces signed XPI files")
    if not mapping.get(addon_id):
        raise RuntimeError("Installed extension lacks a stable moz-extension UUID")
    return "moz-extension://" + mapping[addon_id]


def _pinned_firefox_handler(files, token, state):
    from urllib.parse import parse_qs

    class PinnedTransfer(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            url = urlsplit(self.path)
            if (self.command != "GET" or
                    parse_qs(url.query).get("token") != [token] or
                    self.client_address[0] != "127.0.0.1" or
                    not state["origin"] or
                    (self.headers.get("Origin") and
                     self.headers["Origin"] != state["origin"])):
                self.send_error(403)
                return
            item = files.get(url.path.removeprefix("/"))
            if not item:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Access-Control-Allow-Origin", state["origin"])
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(item.stat().st_size))
            self.end_headers()
            with item.open("rb") as data:
                while piece := data.read(1024 * 1024):
                    self.wfile.write(piece)

        def log_message(self, *args):
            return
    return PinnedTransfer



def _firefox_actual_quota_pref(browser):
    browser.set_context("chrome")
    try:
        return browser.execute_script(
            "return Services.prefs.getIntPref("
            "'dom.quotaManager.temporaryStorage.fixedLimit', -1);"
        )
    finally:
        browser.set_context("content")


def run_firefox_quota_acceptance():
    """Manual quota pressure against real Cache Storage across Firefox restarts.

    A reduced Firefox QuotaManager global limit forces a second-asset write
    failure; a process restart with a restored cap permits explicit retry.
    Neither Firefox StorageManager nor Cache Storage is mocked.
    """
    from zipfile import ZipFile

    output = Path("dist/runtime-acceptance/firefox-quota.json")
    output.parent.mkdir(parents=True, exist_ok=True)
    result = {
        "status": "started", "scope": "firefox-real-quota-recovery",
        "syntheticAssetsOnly": True, "fullModelDownloaded": False,
        "browserQuotaFailureVerified": False,
        "browserManagedEvictionClaimed": False,
    }
    driver = None
    # Separate on-disk profile; never modify the user's Firefox settings,
    # quota limits or cache. The entire directory is removed on exit.
    with tempfile.TemporaryDirectory(prefix="kokoro-firefox-quota-") as temp:
        profile = Path(temp) / "profile"
        profile.mkdir()
        (profile / "user.js").write_text(
            'user_pref("xpinstall.signatures.required", false);\n'
            'user_pref("extensions.autoDisableScopes", 0);\n',
            encoding="utf-8",
        )
        try:
            version = json.loads(Path("package.json").read_text(encoding="utf-8"))["version"]
            package = (Path("dist/package") /
                       f"kokoro-extension-firefox-{version}.zip").resolve()
            if not package.is_file():
                raise FileNotFoundError("Packaged Firefox XPI missing: " + str(package))
            with ZipFile(package) as archive:
                expected_id = json.loads(archive.read("manifest.json"))[
                    "browser_specific_settings"]["gecko"]["id"]
            probe_source = Path("scripts/firefox-quota-probe.js").read_text(encoding="utf-8")
            # Selenium supplies `arguments` when it wraps execute_async_script;
            # the standalone probe stays lint-clean and accepts just a phase.
            probe = probe_source + """
                const done=arguments[arguments.length-1];
                globalThis.runFirefoxQuotaProbe(arguments[0])
                    .then(report => done({success: true, ...report}),
                        error => done({
                            success: false,
                            error: String(error?.message || error),
                            stack: String(error?.stack || ''),
                            details: error?.details || null
                        }));
            """
            driver = _open_persistent_firefox(profile, quota_limit_kib=8192)
            first_pid = driver.capabilities["moz:processID"]
            if _firefox_actual_quota_pref(driver) != 8192:
                raise RuntimeError("Firefox did not activate the restrictive quota preference")
            installed_id = driver.install_addon(str(package), temporary=False)
            if installed_id != expected_id:
                raise RuntimeError("Firefox permanent add-on identity mismatch")
            extension_origin = _persistent_firefox_extension_origin(driver, installed_id)
            driver.get(extension_origin + "/benchmark.html")
            WebDriverWait(driver, 30).until(
                lambda d: d.execute_script("return Boolean(window.KokoroBenchmark)")
            )
            limited = driver.execute_async_script(probe, "limited")
            result["limited"] = limited
            if not limited.get("success"):
                raise RuntimeError("Real Firefox limited-quota phase failed: " +
                                   str(limited.get("error")))
            # Firefox StorageManager.estimate().quota is an *origin* estimate,
            # not the global QuotaManager fixedLimit. It can legitimately be
            # much larger than the test cap; only the real Cache Storage
            # QuotaExceededError plus preserved checksummed bytes prove this.
            if (limited.get("modelBytes", 0) <= 8192 * 1024 or
                    not limited.get("dictionaryPreserved")):
                raise RuntimeError("Firefox quota recovery fixture did not exceed the global cap")
            result["browserQuotaFailureVerified"] = True
            result["initialProcessId"] = first_pid
            result["extensionId"] = installed_id
            result["extensionOrigin"] = extension_origin

            driver.quit()
            driver = None
            # A different parent process must load the SAME installed add-on
            # and profile; unlike a preference-only JS stub this resets Gecko's
            # quota manager with the new capacity.
            driver = _open_persistent_firefox(profile, quota_limit_kib=131072)
            second_pid = driver.capabilities["moz:processID"]
            if second_pid == first_pid:
                raise RuntimeError("Firefox did not restart its parent process")
            if _firefox_actual_quota_pref(driver) != 131072:
                raise RuntimeError("Firefox did not restore the quota preference")
            if _persistent_firefox_extension_origin(driver, installed_id) != extension_origin:
                raise RuntimeError("Firefox lost the installed extension after quota reset")
            driver.get(extension_origin + "/benchmark.html")
            WebDriverWait(driver, 30).until(
                lambda d: d.execute_script("return Boolean(window.KokoroBenchmark)")
            )
            driver.set_context("chrome")
            try:
                network_disabled = driver.execute_script("""
                    Services.io.manageOfflineStatus=false;
                    Services.io.offline=true;
                    return Services.io.offline;
                """)
            finally:
                driver.set_context("content")
            if not network_disabled or not driver.execute_script(
                    "return navigator.onLine === false"):
                raise RuntimeError("Firefox was not network-offline before retry")
            recovered = driver.execute_async_script(probe, "recovery")
            result["recovery"] = recovered
            if not recovered.get("success"):
                raise RuntimeError("Real Firefox relaxed-quota retry failed: " +
                                   str(recovered.get("error")))
            # The global QuotaManager preference was checked above; do not
            # infer that it changed from the per-origin StorageManager estimate.
            result.update({
                "status": "passed",
                "restartedProcessId": second_pid,
                "browserProcessRestarted": True,
                "networkOfflineDuringRetry": True,
                "explicitRetryFetchedOnlyMissingAsset": True,
                "dictionaryPreserved": True,
            })
            print("FIREFOX REAL-QUOTA ACCEPTANCE", json.dumps(result), flush=True)
        except Exception as exc:
            result["status"] = "failed"
            result["error"] = str(exc)
            raise
        finally:
            output.write_text(json.dumps(result, indent=2), encoding="utf-8")
            if driver:
                driver.quit()


def run_permanent_addon_restart_acceptance():
    """Manual-only real Firefox process restart using an installed XPI and profile.

    Unsigned packaged add-ons require Firefox Developer Edition (or Nightly).
    The explicit profile path is reused by two separate browser processes.
    """
    from zipfile import ZipFile

    if os.environ.get("KOKORO_LIVE_DOWNLOAD") != "1":
        raise RuntimeError("Persistent Firefox acceptance requires explicit opt-in")

    output = Path("dist/runtime-acceptance/firefox.json")
    output.parent.mkdir(parents=True, exist_ok=True)
    result = {"status": "started", "browser": "Firefox Developer Edition",
              "scope": "persistent-installed-addon-process-restart",
              "browserProcessRestarted": False, "temporaryAddon": False,
              "offlineAttempted": False}
    driver = None
    server = None
    with tempfile.TemporaryDirectory(prefix="kokoro-firefox-persistent-") as tmp:
        directory = Path(tmp)
        profile = directory / "profile"
        profile.mkdir()
        # Using -profile rather than options.profile prevents Selenium from
        # cloning the profile into a throwaway directory on each new session.
        # On supported developer-channel binaries, disable unsigned-XPI checks.
        (profile / "user.js").write_text(
            'user_pref("xpinstall.signatures.required", false);\n'
            'user_pref("extensions.autoDisableScopes", 0);\n',
            encoding="utf-8",
        )

        try:
            manifests = pinned_manifest("onnx")
            files = {}
            for manifest in manifests:
                files.update(verified_assets(manifest, directory))
            expected_bytes = sum(asset["bytes"] for manifest in manifests
                                 for asset in manifest["assets"])
            version = json.loads(Path("package.json").read_text(encoding="utf-8"))["version"]
            package = (Path("dist/package") /
                       f"kokoro-extension-firefox-{version}.zip").resolve()
            if not package.is_file():
                raise FileNotFoundError("Packaged Firefox add-on missing: " + str(package))
            with ZipFile(package) as archive:
                gecko_id = json.loads(archive.read("manifest.json"))[
                    "browser_specific_settings"]["gecko"]["id"]

            state = {"origin": None}
            token = secrets.token_hex(32)

            server = http.server.ThreadingHTTPServer(
                ("127.0.0.1", 0), _pinned_firefox_handler(files, token, state))
            threading.Thread(target=server.serve_forever, daemon=True).start()

            driver = _open_persistent_firefox(profile)
            first_pid = driver.capabilities["moz:processID"]
            # Explicitly persistent: temporary=True would be unloaded on exit.
            addon_id = driver.install_addon(str(package), temporary=False)
            if addon_id != gecko_id:
                raise RuntimeError("Firefox permanent XPI ID disagrees with manifest")
            state["origin"] = _persistent_firefox_extension_origin(driver, addon_id)
            initial_origin = state["origin"]
            driver.get(initial_origin + "/benchmark.html")
            WebDriverWait(driver, 30).until(
                lambda b: b.execute_script("return Boolean(window.KokoroBenchmark)")
            )
            installed = driver.execute_async_script("""
                const [manifests,port,token,done]=arguments;
                (async()=>{
                    const {ModelDataStore}=await import('./model-data-store.js');
                    const store=new ModelDataStore({
                        origin:browser.runtime.getURL('/'),cacheStorage:caches,
                        fetchImpl:fetch,responseClass:Response,streamClass:TransformStream
                    });
                    const cache=await caches.open('kokoro-model-data-v1');
                    const statuses=[];
                    for(const m of manifests){
                        for(const asset of m.assets){
                            const bytes=Uint8Array.from(atob(asset.integrity.slice(7)),
                                c=>c.charCodeAt(0));
                            const hash=Array.from(bytes).map(
                                b=>b.toString(16).padStart(2,'0')).join('');
                            const res=await fetch(
                                'http://127.0.0.1:'+port+'/'+hash+'?token='+token);
                            if(!res.ok||!res.body)
                                throw Error('Pinned local asset handoff HTTP '+res.status);
                            await cache.put(store.key(m,asset),new Response(res.body,{
                                headers:{'x-kokoro-integrity':asset.integrity,
                                         'x-kokoro-bytes':String(asset.bytes)}
                            }));
                        }
                        const verified=await store.verifyAndPruneCorrupt(m);
                        const status=await store.status(m);
                        if(!verified.ready||verified.removedAssets||
                            verified.missingAssets||!status.ready||
                            status.storedBytes!==status.totalBytes)
                            throw Error('Pre-restart pinned asset integrity failed');
                        statuses.push({provider:m.provider,variant:m.variant,
                            verified:true,storedBytes:status.storedBytes});
                    }
                    done({success:true,statuses});
                })().catch(e=>done({success:false,error:String(e)}));
            """, manifests, server.server_port, token)
            if not installed.get("success") or sum(
                    item["storedBytes"] for item in installed.get("statuses", [])) != expected_bytes:
                raise RuntimeError("Installed Firefox model/dictionary cache invalid: " +
                                   str(installed))
            result["initialProcessId"] = first_pid
            result["extensionId"] = addon_id
            result["extensionOrigin"] = initial_origin
            result["cacheBeforeRestart"] = installed["statuses"]
            # Quit the real parent browser process, not merely its document.
            driver.quit()
            driver = None

            driver = _open_persistent_firefox(profile)
            second_pid = driver.capabilities["moz:processID"]
            if second_pid == first_pid:
                raise RuntimeError("Firefox reused the previous parent-process PID")
            persisted_origin = _persistent_firefox_extension_origin(driver, addon_id)
            if persisted_origin != initial_origin:
                raise RuntimeError("Firefox changed extension UUID across process restart")
            driver.get(persisted_origin + "/benchmark.html")
            WebDriverWait(driver, 30).until(
                lambda b: b.execute_script("return Boolean(window.KokoroBenchmark)")
            )
            result["restartedProcessId"] = second_pid
            result["browserProcessRestarted"] = True
            driver.set_context("chrome")
            try:
                went_offline = driver.execute_script("""
                    Services.io.manageOfflineStatus=false;
                    Services.io.offline=true;
                    return Services.io.offline;
                """)
            finally:
                driver.set_context("content")
            if not went_offline or not driver.execute_script(
                    "return navigator.onLine===false;"):
                raise RuntimeError("Firefox failed to disable network after restart")
            result["offlineAttempted"] = True
            checked = driver.execute_async_script("""
                const [manifests,done]=arguments;
                (async()=>{
                    if(navigator.onLine!==false)
                        throw Error('Browser must be offline before cache checks');
                    const [{ModelDataStore},{OnnxKokoroProvider}]=await Promise.all([
                        import('./model-data-store.js'),import('./onnx-provider.js')]);
                    const store=new ModelDataStore({
                        origin:browser.runtime.getURL('/'),cacheStorage:caches,
                        fetchImpl:()=>{throw Error('Unapproved network fetch after restart')},
                        responseClass:Response,streamClass:TransformStream});
                    const statuses=[];
                    for(const m of manifests){
                        const before=await store.status(m);
                        const verification=await store.verifyAndPruneCorrupt(m);
                        const after=await store.status(m);
                        if(!before.ready||!verification.ready||!after.ready||
                            verification.removedAssets||verification.missingAssets||
                            before.storedBytes!==after.storedBytes)
                            throw Error('Cached model or dictionary failed after restart');
                        statuses.push({provider:m.provider,variant:m.variant,
                            verified:true,storedBytes:after.storedBytes});
                    }
                    const engine=new OnnxKokoroProvider({variant:'q8'});
                    try{
                        await engine.initialize();
                        const audio=await engine.synthesize('Hello world.');
                        const sampleRate=audio.sampleRateHz;
                        const duration=audio.samples.length/sampleRate;
                        const rms=Math.sqrt(audio.samples.reduce(
                            (n,v)=>n+v*v,0)/audio.samples.length);
                        if(sampleRate!==24000||!(duration>=0.2&&duration<=30)||
                            !(rms>0.0001)||!audio.samples.every(Number.isFinite))
                            throw Error('Invalid offline ONNX English-dictionary audio');
                        done({success:true,statuses,offlineSynthesis:{
                            sampleRateHz:sampleRate,durationSec:duration,rms}});
                    }finally{await engine.close()}
                })().catch(e=>done({success:false,error:String(e)}));
            """, manifests)
            if (not checked.get("success") or
                    checked.get("statuses") != installed["statuses"]):
                raise RuntimeError("Firefox restart persistence or offline inference failed: " +
                                   str(checked))
            result.update({"status": "passed", "cacheAfterRestart": checked["statuses"],
                           "offlineInference": True,
                           "offlineSynthesis": checked["offlineSynthesis"],
                           "noAutomaticRedownload": True,
                           "sameExtensionOrigin": True})
            print("FIREFOX PERSISTENT RESTART ACCEPTANCE", json.dumps(result), flush=True)
        except Exception as exc:
            result["status"] = "failed"
            result["error"] = str(exc)
            raise
        finally:
            output.write_text(json.dumps(result, indent=2), encoding="utf-8")
            if driver:
                driver.quit()
            if server:
                server.shutdown()
                server.server_close()



def accept_local_benchmark_ui(driver, origin, provider):
    """Exercise real packaged benchmark controls with an installed, offline model."""
    variant = "q8" if provider == "onnx" else "cpu"
    key = provider + "-" + variant
    selector = f'[data-variant="{key}"]'
    driver.get(origin + "/benchmark.html")
    WebDriverWait(driver, 30).until(
        lambda d: d.find_element(By.CSS_SELECTOR, selector + " .model-test").is_enabled()
    )

    def completed_english_row():
        return driver.execute_script("""
            const key=arguments[0];
            const model=document.querySelector('[data-variant="'+key+'"]');
            const row=document.querySelector(
                '#sharedEnglishComparisonRows tr[data-backend="'+key+'"]');
            return Boolean(row && model?.querySelector('.model-choose')?.disabled===false &&
                model?.querySelector('.model-status')?.textContent.includes(
                    'warm (3 runs, shared English text)'));
        """, key)

    def read_row():
        value = driver.execute_script("""
            const key=arguments[0];
            const row=document.querySelector(
                '#sharedEnglishComparisonRows tr[data-backend="'+key+'"]');
            const rows=document.querySelectorAll('#sharedEnglishComparisonRows tr');
            const model=document.querySelector('[data-variant="'+key+'"]');
            if(!row || rows.length!==1 ||
                !model?.querySelector('.model-status')?.textContent.includes(
                    'warm (3 runs, shared English text)') ||
                model.querySelector('.model-choose')?.disabled ||
                document.getElementById('serverStatus')?.textContent!=='Not tested' ||
                !document.getElementById('serverAudio')?.hidden ||
                navigator.onLine!==false)
                throw Error('Real Firefox local-English comparison row invalid');
            const cells=Array.from(row.cells,c=>c.textContent.trim());
            const values=cells.slice(1).map(Number.parseFloat);
            if(values.length!==4 || values.some(v=>!Number.isFinite(v)||v<=0))
                throw Error('Invalid synthesis measurements: '+JSON.stringify(cells));
            return {cells,coldPrepMs:values[0],p50Ms:values[1],
                p95Ms:values[2],rtfP50:values[3]};
        """, key)
        return value

    def edit_sample(text):
        return driver.execute_script("""
            const input=document.getElementById('benchmarkText');
            input.value=arguments[0];
            input.dispatchEvent(new Event('input',{bubbles:true}));
            return document.querySelectorAll('#sharedEnglishComparisonRows tr').length;
        """, text)

    if not driver.execute_script("return navigator.onLine===false;"):
        raise RuntimeError("Firefox benchmark must remain offline")
    driver.find_element(By.CSS_SELECTOR, selector + " .model-test").click()
    WebDriverWait(driver, 180).until(lambda d: completed_english_row())
    first = read_row()

    if edit_sample("zzzzqwertyword.") != 0:
        raise RuntimeError("Firefox benchmark did not clear stale results on text edit")
    ipa_only_excluded = None
    if provider == "onnx":
        driver.find_element(By.CSS_SELECTOR, selector + " .model-test").click()
        WebDriverWait(driver, 180).until(lambda d: d.execute_script("""
            const model=document.querySelector(arguments[0]);
            return model?.querySelector('.model-status')?.textContent.includes(
                'IPA-only diagnostic') &&
                model.querySelector('.model-choose')?.disabled===true;
        """, selector))
        if driver.execute_script(
                "return document.querySelectorAll('#sharedEnglishComparisonRows tr').length;") != 0:
            raise RuntimeError("Firefox ONNX IPA fallback was included in English comparison")
        ipa_only_excluded = True

    if edit_sample("Hello world.") != 0:
        raise RuntimeError("Firefox stale comparison appeared before retesting")
    driver.find_element(By.CSS_SELECTOR, selector + " .model-test").click()
    WebDriverWait(driver, 180).until(lambda d: completed_english_row())
    restored = read_row()
    return {
        "success": True, "provider": provider, "variant": variant,
        "sharedSample": "Hello world.", "first": first, "restored": restored,
        "clearedOnEdit": True, "ipaOnlyExcluded": ipa_only_excluded,
        "backendSelectionTested": True, "networkOffline": True,
        "noImplicitFastApi": True, "rows": 1,
    }



def _open_firefox_player(driver, origin, reading):
    """Open the player in this tab with a text, kept as background.js does it."""
    driver.get(origin + "/overlay.html")
    kept = driver.execute_async_script("""
        const [reading, done] = arguments;
        browser.tabs.getCurrent().then(({ id }) => browser.storage.session.set(
            { [`playerReading:${id}:test`]: reading })).then(
            () => done({success: true}),
            e => done({success: false, error: String(e)}));
    """, reading)
    if not kept.get("success"):
        raise RuntimeError("Cannot open the Firefox player: " + str(kept))
    driver.get(origin + "/overlay.html?reading=test")


def run_offline_overlay_controls_acceptance(driver, origin, backend):
    """#57: real overlay controls for ONNX (Retry) and MediaPipe (nav/play-pause)."""
    include_retry = backend == "onnx"
    seed = overlay_seed_for_backend(backend, include_unsupported=include_retry)
    _open_firefox_player(driver, origin, seed)

    def overlay_ready(index):
        return driver.execute_script("""
            const spans = document.querySelectorAll('.sentence');
            const audio = document.getElementById('audio');
            return spans.length === 3 &&
                spans[arguments[0]]?.classList.contains('highlight') &&
                audio?.src.startsWith('blob:') &&
                document.getElementById('loadingSpinner')?.style.display === 'none';
        """, index)

    WebDriverWait(driver, 180).until(lambda d: overlay_ready(0))
    first_wav = driver.execute_async_script("""
        const done = arguments[arguments.length - 1];
        (async () => {
            const audio = document.getElementById('audio');
            const bytes = new Uint8Array(await (await fetch(audio.src)).arrayBuffer());
            const h = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            const tag = (offset, length) => String.fromCharCode(
                ...bytes.subarray(offset, offset + length));
            const audioBytes = h.getUint32(40, true);
            if (tag(0, 4) !== 'RIFF' || tag(8, 4) !== 'WAVE' ||
                h.getUint32(24, true) !== 24000 || audioBytes < 2 ||
                bytes.length !== 44 + audioBytes)
                throw Error('Firefox overlay returned malformed WAV');
            if (!audio.paused ||
                document.getElementById('playPause').textContent !== 'Play')
                throw Error('Autoplay-disabled Firefox overlay started playing');
            if (navigator.onLine !== false)
                throw Error('Firefox overlay not offline');
            return {success: true, firstUrl: audio.src, sampleRateHz: 24000,
                audioBytes, initiallyPaused: true};
        })().then(done, e => done({success: false, error: String(e)}));
    """)
    if not first_wav.get("success"):
        raise RuntimeError(
            "Firefox " + backend + " overlay WAV invalid: " + str(first_wav))
    assert_overlay_wav_snapshot({
        "sampleRateHz": first_wav["sampleRateHz"],
        "audioBytes": first_wav["audioBytes"],
        "initiallyPaused": first_wav["initiallyPaused"],
    })
    driver.find_element(By.ID, "seekFwd").click()
    WebDriverWait(driver, 180).until(lambda d: overlay_ready(1))
    driver.find_element(By.ID, "seekBack").click()
    WebDriverWait(driver, 180).until(lambda d: overlay_ready(0))
    settings = driver.execute_script("""
        const speed = document.getElementById('speed');
        speed.value = '1.25';
        speed.dispatchEvent(new Event('change', {bubbles: true}));
        const volume = document.getElementById('volumeControl');
        volume.value = '0.4';
        volume.dispatchEvent(new Event('input', {bubbles: true}));
        const audio = document.getElementById('audio');
        return {rate: audio.playbackRate, volume: audio.volume, paused: audio.paused};
    """)
    assert_overlay_settings(settings)
    # navigate() sets "Playing sentence" before play() resolves — require
    # a real playing event and currentTime advance past the pre-click baseline.
    driver.execute_script("""
        const audio = document.getElementById('audio');
        if (!audio) return;
        audio.muted = true;
        audio.__kokoroPlayProof = {
            playingEvent: false,
            startTime: audio.currentTime,
        };
        audio.addEventListener('playing', () => {
            audio.__kokoroPlayProof.playingEvent = true;
        }, { once: true });
    """)
    driver.find_element(By.ID, "playPause").click()
    WebDriverWait(driver, 30).until(lambda d: d.execute_script("""
        const audio = document.getElementById('audio');
        const proof = audio?.__kokoroPlayProof;
        return audio && !audio.paused && audio.readyState >= 2 &&
            document.getElementById('playPause')?.textContent === 'Pause' &&
            proof?.playingEvent === true &&
            audio.currentTime > proof.startTime;
    """))
    playing_snap = driver.execute_script("""
        const audio = document.getElementById('audio');
        const proof = audio?.__kokoroPlayProof || {};
        return {
            playingEvent: proof.playingEvent === true,
            startTime: proof.startTime,
            currentTime: audio?.currentTime ?? 0,
            paused: audio?.paused,
            button: document.getElementById('playPause')?.textContent || '',
            readyState: audio?.readyState ?? 0,
        };
    """)
    assert_overlay_playback_confirmed(playing_snap)
    driver.find_element(By.ID, "playPause").click()
    WebDriverWait(driver, 30).until(lambda d: d.execute_script("""
        const audio = document.getElementById('audio');
        return audio && audio.paused &&
            document.getElementById('playPause')?.textContent === 'Play';
    """))
    assert_overlay_paused_after_toggle(driver.execute_script("""
        const audio = document.getElementById('audio');
        return {
            paused: audio?.paused,
            button: document.getElementById('playPause')?.textContent || '',
        };
    """))
    unsupported = False
    retry_restored = False
    if include_retry:
        driver.find_element(By.ID, "seekFwd").click()
        WebDriverWait(driver, 180).until(lambda d: overlay_ready(1))
        driver.find_element(By.ID, "seekFwd").click()
        WebDriverWait(driver, 180).until(lambda d: d.execute_script("""
            const retry = document.getElementById('retry');
            const spans = document.querySelectorAll('.sentence');
            return spans.length === 3 && spans[2].classList.contains('highlight') &&
                document.getElementById('status')?.textContent === 'Error playing audio.' &&
                getComputedStyle(retry).display !== 'none' &&
                document.getElementById('loadingSpinner')?.style.display === 'none';
        """))
        unsupported = True
        repaired = driver.execute_async_script("""
            const done = arguments[arguments.length - 1];
            browser.storage.local.set({
                pendingText: 'Hello world. Hello world. Hello world.',
                pendingContent: [
                    {type: 'text', content: 'Hello world.'},
                    {type: 'text', content: 'Hello world.'},
                    {type: 'text', content: 'Hello world.'}
                ]
            }).then(() => done({success: true}),
                e => done({success: false, error: String(e)}));
        """)
        if not repaired.get("success"):
            raise RuntimeError(
                "Cannot repair Firefox overlay input: " + str(repaired))
        driver.find_element(By.ID, "retry").click()
        WebDriverWait(driver, 180).until(lambda d: d.execute_script("""
            const spans = document.querySelectorAll('.sentence');
            const audio = document.getElementById('audio');
            return spans.length === 3 && spans[0].classList.contains('highlight') &&
                audio?.src.startsWith('blob:') && audio.src !== arguments[0] &&
                getComputedStyle(document.getElementById('retry')).display === 'none' &&
                document.getElementById('loadingSpinner')?.style.display === 'none';
        """, first_wav["firstUrl"]))
        retry_restored = True
    return build_overlay_controls_report({
        "backend": backend,
        "includeRetry": include_retry,
        "playPauseToggled": True,
        "playbackConfirmed": True,
        "unsupportedSentenceRejected": unsupported,
        "retryRestoredAudio": retry_restored,
        "sampleRateHz": first_wav["sampleRateHz"],
        "audioBytes": first_wav["audioBytes"],
        "rate": settings["rate"],
        "volume": settings["volume"],
    })


def assert_gpu_execution_disclosure(preflight, browser="Firefox"):
    """#61 / KE-41a: dual scopes disclose GPU inference not offered/measured."""
    scripts_dir = Path(__file__).resolve().parent
    probe = subprocess.run(
        [
            "node", "--input-type=module", "-e",
            "import { assertGpuExecutionDisclosure, "
            "buildGpuExecutionDisclosureReport } from "
            "'./gpu-execution-disclosure-acceptance.mjs';"
            "const preflight = " + json.dumps(preflight) + ";"
            "const asserted = assertGpuExecutionDisclosure(preflight);"
            "const report = buildGpuExecutionDisclosureReport({"
            "browser: " + json.dumps(browser) + ","
            "webgpuAdapterStatus: asserted.webgpuAdapterStatus,"
            "assertedFromPreflight: true,"
            "});"
            "console.log(JSON.stringify(report));",
        ],
        cwd=str(scripts_dir),
        capture_output=True,
        text=True,
        check=False,
    )
    if probe.returncode != 0:
        raise RuntimeError(
            "GPU execution disclosure assert failed: " +
            (probe.stderr or probe.stdout or "unknown error"))
    return json.loads(probe.stdout.strip())


def assert_progressive_streaming_ttfa_unmeasured(report, browser="Firefox"):
    """#61 / KE-54: progressive / true MediaSource TTFA remains unmeasured."""
    scripts_dir = Path(__file__).resolve().parent
    probe = subprocess.run(
        [
            "node", "--input-type=module", "-e",
            "import { assertProgressiveStreamingTtfaUnmeasured, "
            "buildProgressiveStreamingTtfaReport } from "
            "'./mediasource-progressive-ttfa-acceptance.mjs';"
            "const report = " + json.dumps(report) + ";"
            "assertProgressiveStreamingTtfaUnmeasured(report);"
            "const acceptance = buildProgressiveStreamingTtfaReport({"
            "browser: " + json.dumps(browser) + ","
            "assertedFromServerCard: true,"
            "});"
            "console.log(JSON.stringify(acceptance));",
        ],
        cwd=str(scripts_dir),
        capture_output=True,
        text=True,
        check=False,
    )
    if probe.returncode != 0:
        raise RuntimeError(
            "Progressive MediaSource TTFA unmeasured assert failed: " +
            (probe.stderr or probe.stdout or "unknown error"))
    return json.loads(probe.stdout.strip())


def assert_progressive_streaming_ttfa_measured(report, browser="Firefox"):
    """Progressive MediaSource TTFA measured or fail-closed unavailable."""
    scripts_dir = Path(__file__).resolve().parent
    probe = subprocess.run(
        [
            "node", "--input-type=module", "-e",
            "import { assertProgressiveStreamingTtfaMeasured, "
            "buildProgressiveStreamingTtfaMeasuredReport } from "
            "'./mediasource-progressive-ttfa-acceptance.mjs';"
            "const report = " + json.dumps(report) + ";"
            "const asserted = assertProgressiveStreamingTtfaMeasured(report);"
            "const acceptance = buildProgressiveStreamingTtfaMeasuredReport({"
            "browser: " + json.dumps(browser) + ","
            "assertedFromServerCard: true,"
            "progressiveStreamingTtfaUnavailable:"
            " asserted.progressiveStreamingTtfaUnavailable === true,"
            "progressiveStreamingTtfaP50Ms:"
            " asserted.progressiveStreamingTtfaP50Ms,"
            "usedMediaSource: asserted.usedMediaSource === true,"
            "disclosureNeedle: asserted.disclosureNeedle,"
            "});"
            "console.log(JSON.stringify(acceptance));",
        ],
        cwd=str(scripts_dir),
        capture_output=True,
        text=True,
        check=False,
    )
    if probe.returncode != 0:
        raise RuntimeError(
            "Progressive MediaSource TTFA measured assert failed: " +
            (probe.stderr or probe.stdout or "unknown error"))
    return json.loads(probe.stdout.strip())


def assert_model_variants_disclosure(driver, origin, browser="Firefox"):
    """#57 / #61 / KE-53: assert catalog and rendered rows from packaged Firefox."""
    if not origin:
        raise RuntimeError("Firefox extension origin required for model variants")
    driver.get(str(origin).rstrip("/") + "/benchmark.html")
    WebDriverWait(driver, 30).until(
        lambda d: d.execute_script(
            "return document.querySelectorAll("
            "'#modelManager .model-variant[data-variant]').length > 0;"))
    evidence = driver.execute_async_script("""
        const done = arguments[arguments.length - 1];
        (async () => {
            const { listModelVariants } = await import('./model-catalog.js');
            done({
                catalog: listModelVariants().map(entry => entry.key),
                rendered: [...document.querySelectorAll(
                    '#modelManager .model-variant[data-variant]')]
                    .map(row => row.dataset.variant)
                    .filter(key => key !== 'dictionary-english'),
            });
        })().catch(error => done({error: String(error)}));
    """)
    if not isinstance(evidence, dict) or evidence.get("error"):
        raise RuntimeError("Firefox packaged variant evidence failed: " +
                           repr(evidence))
    scripts_dir = Path(__file__).resolve().parent
    env = os.environ.copy()
    env["KOKORO_MODEL_VARIANTS_BROWSER"] = str(browser or "Firefox")
    probe = subprocess.run(
        [
            "node", "--input-type=module", "-e",
            "import { readFileSync } from 'node:fs';"
            "import { assertModelVariantsDisclosure, "
            "buildModelVariantsDisclosureReport, "
            "observeCatalogVariantKeys } from "
            "'./model-variants-disclosure-acceptance.mjs';"
            "const evidence = JSON.parse(readFileSync(0, 'utf8'));"
            "const observedCatalogVariantKeys = observeCatalogVariantKeys("
            "evidence.catalog);"
            "const renderedVariantKeys = observeCatalogVariantKeys("
            "evidence.rendered);"
            "if (observedCatalogVariantKeys.join('|') !== "
            "renderedVariantKeys.join('|')) throw Error("
            "'Packaged model-manager rows differ from catalog');"
            "const report = buildModelVariantsDisclosureReport({"
            "browser: process.env.KOKORO_MODEL_VARIANTS_BROWSER || 'Firefox',"
            "observedCatalogVariantKeys, assertedFromDual: true,"
            "});"
            "report.renderedVariantKeys = renderedVariantKeys;"
            "report.assertedFromPackagedExtension = true;"
            "assertModelVariantsDisclosure(report);"
            "console.log(JSON.stringify(report));",
        ],
        cwd=str(scripts_dir),
        env=env,
        input=json.dumps(evidence),
        capture_output=True,
        text=True,
        check=False,
    )
    if probe.returncode != 0:
        raise RuntimeError(
            "Model variants disclosure assert failed: " +
            (probe.stderr or probe.stdout or "unknown error"))
    return json.loads(probe.stdout.strip())



def assert_broader_g2p_disclosure(driver, origin, browser="Firefox"):
    """#61 / KE-55: assert packaged extension broader-G2P disclosure + probe.

    Reads ``broader-g2p-disclosure.js`` from the loaded extension and exercises
    phonemize fail-closed for the multi-lang probe — does not invent honesty.
    """
    if not origin:
        raise RuntimeError("Firefox extension origin required for broader G2P")
    driver.get(str(origin).rstrip("/") + "/benchmark.html")
    live = driver.execute_async_script(
        """
        const probeWord = arguments[0];
        const done = arguments[arguments.length - 1];
        (async () => {
            try {
                const {
                    discloseBroaderG2pLimits,
                    isExcludedFromMeasuredG2pClaims,
                    MULTI_LANG_PROBE_WORD: packagedProbe,
                } = await import('./broader-g2p-disclosure.js');
                const limits = discloseBroaderG2pLimits();
                const word = probeWord || packagedProbe;
                const multiLangProbeExcluded =
                    isExcludedFromMeasuredG2pClaims(word) === true;
                let multiLangProbeFailClosed = false;
                let rejection = '';
                try {
                    const {
                        phonemizeEnglish,
                        parseEnglishLexicon,
                    } = await import('./english-g2p.js');
                    phonemizeEnglish(
                        word + '.',
                        parseEnglishLexicon('hello HH AH0 L OW1\\n'));
                } catch (error) {
                    rejection = String(error && error.message || error);
                    multiLangProbeFailClosed =
                        /Missing English pronunciation|Unsupported English text/i
                            .test(rejection);
                }
                done({
                    ...limits,
                    multiLangProbeWord: word,
                    multiLangProbeExcluded,
                    multiLangProbeFailClosed,
                    rejection,
                    assertedFromExtension: true,
                });
            } catch (error) {
                done({ success: false, error: String(error) });
            }
        })();
        """,
        "привет",
    )
    if not live or live.get("assertedFromExtension") is not True:
        raise RuntimeError(
            "Firefox broader G2P disclosure missing extension evidence: " +
            repr(live))
    scripts_dir = Path(__file__).resolve().parent
    env = os.environ.copy()
    env["KOKORO_BROADER_G2P_BROWSER"] = str(browser or "Firefox")
    probe = subprocess.run(
        [
            "node", "--input-type=module", "-e",
            "import { readFileSync } from 'node:fs';"
            "import { assertBroaderG2pDisclosure, "
            "assertBroaderG2pDisclosureReport, "
            "buildBroaderG2pDisclosureReport } from "
            "'./broader-g2p-disclosure-acceptance.mjs';"
            "const live = JSON.parse(readFileSync(0, 'utf8'));"
            "assertBroaderG2pDisclosure(live);"
            "const report = buildBroaderG2pDisclosureReport({"
            "browser: process.env.KOKORO_BROADER_G2P_BROWSER || 'Firefox',"
            "assertedFromExtension: true,"
            "multiLangG2pMeasured: live.multiLangG2pMeasured,"
            "longFormPronunciationQualityMeasured:"
            " live.longFormPronunciationQualityMeasured,"
            "dictionaryGatedShortEnglishOnly:"
            " live.dictionaryGatedShortEnglishOnly,"
            "disclosureNeedle: live.disclosureNeedle,"
            "multiLangProbeWord: live.multiLangProbeWord,"
            "multiLangProbeExcluded: live.multiLangProbeExcluded,"
            "multiLangProbeFailClosed: live.multiLangProbeFailClosed,"
            "});"
            "assertBroaderG2pDisclosureReport(report);"
            "console.log(JSON.stringify(report));",
        ],
        cwd=str(scripts_dir),
        input=json.dumps(live),
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    if probe.returncode != 0:
        raise RuntimeError(
            "Broader G2P disclosure assert failed: " +
            (probe.stderr or probe.stdout or "unknown error"))
    return json.loads(probe.stdout.strip())


def assert_store_signing_disclosure_from_payload(payload, browser="Firefox"):
    """#61 / KE-46: assert nested storeSigning from a real measured export payload.

    Payload is passed on stdin (not interpolated into ``node -e``) so file-sourced
    export JSON cannot become a command-argument injection sink (Sonar S6350).
    """
    scripts_dir = Path(__file__).resolve().parent
    env = os.environ.copy()
    env["KOKORO_STORE_SIGNING_BROWSER"] = str(browser or "Firefox")
    probe = subprocess.run(
        [
            "node", "--input-type=module", "-e",
            "import { readFileSync } from 'node:fs';"
            "import { assertStoreSigningDisclosure, "
            "buildStoreSigningDisclosureReport } from "
            "'./store-signing-disclosure-acceptance.mjs';"
            "const payload = JSON.parse(readFileSync(0, 'utf8'));"
            "const asserted = assertStoreSigningDisclosure(payload);"
            "const report = buildStoreSigningDisclosureReport({"
            "browser: process.env.KOKORO_STORE_SIGNING_BROWSER || 'Firefox',"
            "assertedFromExport: true,"
            "success: asserted.success === true,"
            "});"
            "console.log(JSON.stringify(report));",
        ],
        cwd=str(scripts_dir),
        input=json.dumps(payload),
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    if probe.returncode != 0:
        raise RuntimeError(
            "Store signing disclosure assert failed: " +
            (probe.stderr or probe.stdout or "unknown error"))
    return json.loads(probe.stdout.strip())


def accept_popup_test_tts_cta(driver, origin):
    """#61: popup Test TTS backends CTA opens benchmark.html with three cards."""
    from firefox_popup_test_tts_cta_acceptance import (
        assert_popup_test_tts_surface,
        build_popup_cta_acceptance_report,
    )
    before = list(driver.window_handles)
    driver.get(origin + "/popup.html")
    WebDriverWait(driver, 20).until(
        lambda d: d.find_element(By.ID, "openBenchmarkBtn").is_displayed())
    surface = driver.execute_script("""
        const cta=document.getElementById('openBenchmarkBtn');
        const hint=document.getElementById('openBenchmarkHint');
        const cards=[...document.querySelectorAll('.backend-card')].map(card=>({
            title:card.querySelector('.backend-card-title')?.textContent?.trim()||'',
            meta:card.querySelector('.backend-card-meta')?.textContent?.trim()||'',
            value:card.querySelector('input[name="ttsBackend"]')?.value||'',
        }));
        return {
            cta:cta?.textContent?.trim()||'',
            hint:hint?.textContent?.trim()||'',
            cardCount:cards.length,
            cards,
            mediapipeMeta:cards.find(c=>c.value==='mediapipe')?.meta||'',
        };
    """)
    assert_popup_test_tts_surface(surface)
    driver.find_element(By.ID, "openBenchmarkBtn").click()
    WebDriverWait(driver, 15).until(
        lambda d: len(d.window_handles) > len(before))
    new_handles = [h for h in driver.window_handles if h not in before]
    if not new_handles:
        raise RuntimeError("Firefox CTA did not open a new tab")
    driver.switch_to.window(new_handles[0])
    WebDriverWait(driver, 15).until(
        lambda d: "benchmark.html" in (d.current_url or ""))
    benchmark_url = driver.current_url
    WebDriverWait(driver, 15).until(lambda d: d.execute_script("""
        return Boolean(document.getElementById('sharedEnglishComparisonRows') ||
            document.querySelector('[data-variant]'));
    """))
    driver.close()
    driver.switch_to.window(before[0])
    return build_popup_cta_acceptance_report(benchmark_url)


# Keep in sync with longer-shared-english-sample.js (Jest asserts equality).
LONGER_SHARED_ENGLISH_SAMPLE = (
    "Hello friends. Please measure this longer English paragraph carefully "
    "so both local systems share one sample."
)
LONGER_SHARED_ENGLISH_BUTTON_ID = "useLongerEnglishSample"


def accept_two_backend_comparison(driver, origin):
    """Measure ONNX q8 and MediaPipe CPU sequentially on one real, offline page."""
    keys = ("onnx-q8", "mediapipe-cpu")
    driver.get(origin + "/benchmark.html")
    WebDriverWait(driver, 45).until(lambda d: d.execute_script("""
        return arguments[0].every(key=>{
            const row=document.querySelector('[data-variant="'+key+'"]');
            return row?.querySelector('.model-test')?.disabled===false &&
                row?.querySelector('.model-remove')?.disabled===false;
        });
    """, list(keys)))
    if not driver.execute_script("return navigator.onLine===false;"):
        raise RuntimeError("Firefox dual comparison was not fully offline")

    # #61 / KE-32: dual comparison uses the longer shared English paragraph.
    driver.find_element(By.ID, LONGER_SHARED_ENGLISH_BUTTON_ID).click()
    shared_sample = driver.execute_script(
        "return document.getElementById('benchmarkText')?.value||'';")
    if shared_sample.strip() != LONGER_SHARED_ENGLISH_SAMPLE:
        raise RuntimeError(
            "Firefox dual comparison longer sample mismatch: " + repr(shared_sample))

    def selected_backend():
        value = driver.execute_async_script("""
            const done=arguments[arguments.length-1];
            browser.storage.sync.get({ttsBackend:'fastapi'}).then(
                data=>done({backend:data.ttsBackend}),
                e=>done({error:String(e)}));
        """)
        if value.get("error"):
            raise RuntimeError("Cannot inspect selected TTS backend: " + value["error"])
        return value["backend"]

    before = selected_backend()
    measurements = []
    for key in keys:
        row_selector = f'[data-variant="{key}"]'
        driver.find_element(By.CSS_SELECTOR, row_selector + " .model-test").click()
        WebDriverWait(driver, 600).until(lambda d: d.execute_script("""
            const key=arguments[0];
            const row=document.querySelector('[data-variant="'+key+'"]');
            return row?.querySelector('.model-test')?.disabled===false &&
                row?.querySelector('.model-choose')?.disabled===false &&
                row?.querySelector('.model-status')?.textContent.includes(
                    'warm (3 runs, shared English text)') &&
                Boolean(document.querySelector(
                    '#sharedEnglishComparisonRows tr[data-backend="'+key+'"]'));
        """, key))
        measurement = driver.execute_script("""
            const key=arguments[0];
            const model=document.querySelector('[data-variant="'+key+'"]');
            const tbody=document.getElementById('sharedEnglishComparisonRows');
            const row=tbody?.querySelector('tr[data-backend="'+key+'"]');
            if(!row || !model?.querySelector('audio')?.src.startsWith('blob:') ||
                document.getElementById('serverStatus')?.textContent!=='Not tested' ||
                !document.getElementById('serverAudio')?.hidden ||
                navigator.onLine!==false)
                throw Error('Firefox dual comparison missing real offline audio/row');
            const cells=Array.from(row.cells,c=>c.textContent.trim());
            const values=cells.slice(1).map(Number.parseFloat);
            if(values.length!==4 || values.some(v=>!Number.isFinite(v)||v<=0) ||
                values[2]<values[1])
                throw Error('Invalid Firefox dual timings: '+JSON.stringify(cells));
            return {key,label:cells[0],coldPrepMs:values[0],p50Ms:values[1],
                p95Ms:values[2],rtfP50:values[3],rowCount:tbody.rows.length};
        """, key)
        measurements.append(measurement)
    if ([item["rowCount"] for item in measurements] != [1, 2]):
        raise RuntimeError("Firefox dual comparison did not retain both measured rows")

    summary = driver.execute_script("""
        const rows=[...document.querySelectorAll('#sharedEnglishComparisonRows tr')];
        const labels=rows.map(row=>row.dataset.backend);
        const summary=document.getElementById('sharedEnglishComparisonStatus')?.textContent;
        if(rows.length!==2 || new Set(labels).size!==2 ||
            !labels.includes('onnx-q8') || !labels.includes('mediapipe-cpu') ||
            !summary?.includes('Measured 2 local backend paths') ||
            !summary.includes('No ranking is inferred'))
            throw Error('Firefox dual provider rows/summary did not match expectations');
        return summary;
    """)
    # #61 / KE-30: export measured rows while both still present (local-only).
    measured_results_export = accept_measured_results_export(
        driver, sample_text=LONGER_SHARED_ENGLISH_SAMPLE, keys=list(keys))
    remaining = driver.execute_script("""
        const text=document.getElementById('benchmarkText');
        text.value='Another shared English sample.';
        text.dispatchEvent(new Event('input',{bubbles:true}));
        return document.querySelectorAll('#sharedEnglishComparisonRows tr').length;
    """)
    if remaining != 0:
        raise RuntimeError("Firefox dual comparison retained stale rows after sample edit")
    after_measure = selected_backend()
    if after_measure != before:
        raise RuntimeError("Firefox dual comparison silently changed the selected backend")

    # #61: measurement alone must not select a backend; Use this backend must.
    # Wait for choose-handler status text (not just sync) so a late ONNX
    # cache-check completion cannot overwrite a subsequent MediaPipe write.
    def model_status_includes(variant, needle):
        return driver.execute_script("""
            const status=document.querySelector(
                '[data-variant="'+arguments[0]+'"] .model-status')?.textContent||'';
            return status.includes(arguments[1]);
        """, variant, needle)

    driver.find_element(
        By.CSS_SELECTOR, '[data-variant="onnx-q8"] .model-choose').click()
    WebDriverWait(driver, 15).until(lambda d: model_status_includes(
        "onnx-q8", "ONNX q8 selected for dictionary-supported English"))
    after_onnx = selected_backend()
    if after_onnx != "onnx":
        raise RuntimeError(
            "Firefox Use this backend did not select ONNX: " + repr(after_onnx))
    driver.find_element(
        By.CSS_SELECTOR, '[data-variant="mediapipe-cpu"] .model-choose').click()
    WebDriverWait(driver, 15).until(lambda d: model_status_includes(
        "mediapipe-cpu", "MediaPipe selected for future article and EPUB TTS"))
    after_mediapipe = selected_backend()
    if after_mediapipe != "mediapipe":
        raise RuntimeError(
            "Firefox Use this backend did not select MediaPipe: " +
            repr(after_mediapipe))

    return {
        "success": True, "providers": list(keys),
        "sharedSample": LONGER_SHARED_ENGLISH_SAMPLE,
        "measurements": measurements, "rowsBeforeEdit": 2, "rowsAfterEdit": 0,
        "bothRetainedOnOnePage": True,
        "backendSelectionUnchangedDuringMeasure": True,
        "selectedBackendBeforeChoose": after_measure,
        "useThisBackend": {
            "onnx": after_onnx,
            "mediapipe": after_mediapipe,
            "preferenceOnlyOnChoose": True,
            "onnxStatusConfirmed": True,
            "mediapipeStatusConfirmed": True,
        },
        "selectedBackend": after_mediapipe, "networkOffline": True,
        "serverTestNotTriggered": True, "noAutomaticRanking": True,
        "summary": summary,
        "measuredResultsExport": measured_results_export,
    }


def accept_measured_results_export(driver, sample_text="Hello world.", keys=None):
    """#61 / KE-30: click Export measured results while both rows are present."""
    from firefox_measured_results_export_acceptance import (
        assert_measured_results_export_payload,
        assert_measured_results_export_report,
        build_measured_results_export_report,
        measured_export_constants,
    )
    keys = keys or ["onnx-q8", "mediapipe-cpu"]
    constants = measured_export_constants()
    ready = driver.execute_script("""
        const buttonId=arguments[0];
        const button=document.getElementById(buttonId);
        return {
            exists: !!button,
            disabled: button?.disabled===true,
            rowCount: document.querySelectorAll(
                '#sharedEnglishComparisonRows tr').length,
            online: navigator.onLine,
        };
    """, constants["buttonId"])
    if (not ready.get("exists") or ready.get("disabled") or
            ready.get("rowCount", 0) < 2 or ready.get("online") is not False):
        raise RuntimeError(
            "Firefox measured export control not ready offline with two rows: " +
            repr(ready))
    driver.find_element(By.ID, constants["buttonId"]).click()
    # Body-size probe (onnx + mediapipe + dict) can open large Cache entries
    # before download completes — budget above the old 20s presence-only path.
    WebDriverWait(driver, 90).until(lambda d: d.execute_script("""
        const needle=arguments[0];
        const payload=globalThis.__kokoroLastMeasuredExport;
        const downloadId=globalThis.__kokoroLastMeasuredExportDownloadId;
        const status=document.getElementById('measuredExportStatus')?.textContent||'';
        return payload && typeof payload==='object' &&
            Number.isFinite(downloadId) && status.includes(needle);
    """, constants["statusNeedle"]))
    payload = driver.execute_script(
        "return globalThis.__kokoroLastMeasuredExport;")
    download_id = driver.execute_script(
        "return globalThis.__kokoroLastMeasuredExportDownloadId;")
    assert_measured_results_export_payload(payload, {
        "keys": keys,
        "sampleText": sample_text,
    })
    status = driver.execute_script(
        "return document.getElementById('measuredExportStatus')?.textContent||'';")
    if constants["statusNeedle"] not in status:
        raise RuntimeError(
            "Firefox measured export status missing local-only confirmation: " +
            repr(status))
    # Look up by download id so Firefox auto-renames (file (1).json) still match.
    download_hit = WebDriverWait(driver, 90).until(lambda d: d.execute_async_script("""
        const downloadId=arguments[0];
        const done=arguments[arguments.length-1];
        browser.downloads.search({ id: downloadId }).then(items=>{
            const hit=(items||[])[0];
            if(!hit || hit.state!=='complete' || !hit.filename)
                return done(null);
            done({id:hit.id,filename:hit.filename,state:hit.state,
                exists:hit.exists!==false});
        }, e=>done({error:String(e)}));
    """, download_id))
    if not download_hit or download_hit.get("error"):
        raise RuntimeError(
            "Firefox measured export download not complete: " + repr(download_hit))
    saved = Path(download_hit["filename"])
    if not saved.is_file():
        raise RuntimeError(
            "Firefox measured export file missing on disk: " + repr(download_hit))
    from_file = json.loads(saved.read_text(encoding="utf-8"))
    assert_measured_results_export_payload(from_file, {
        "keys": keys,
        "sampleText": sample_text,
    })
    # #61 / KE-46: assert store signing against the real export payload only.
    store_signing = assert_store_signing_disclosure_from_payload(
        payload, browser="Firefox")
    assert_store_signing_disclosure_from_payload(from_file, browser="Firefox")
    # Prove the click path stayed offline (no FastAPI / model fetch).
    if driver.execute_script("return navigator.onLine!==false;"):
        raise RuntimeError("Firefox measured export left the page online")
    report = build_measured_results_export_report(
        browser="firefox",
        keys=keys,
        sampleText=sample_text,
        statusConfirmed=True,
        downloadTriggered=True,
        fileContentsVerified=True,
    )
    assert_measured_results_export_report(report)
    report["storeSigningDisclosureAcceptance"] = store_signing
    return report


def _minimal_mp3_fixture_bytes():
    """Load the shared ffprobe-valid MP3 from the ESM helper (single source)."""
    scripts_dir = Path(__file__).resolve().parent
    probe = subprocess.run(
        [
            "node", "--input-type=module", "-e",
            "import { MINIMAL_MP3_BYTES } from "
            "'./fastapi-server-card-acceptance.mjs';"
            "process.stdout.write(Buffer.from(MINIMAL_MP3_BYTES));",
        ],
        cwd=str(scripts_dir),
        capture_output=True,
        check=False,
    )
    if probe.returncode != 0 or not probe.stdout:
        raise RuntimeError(
            "Cannot load shared MINIMAL_MP3_BYTES: " +
            (probe.stderr.decode("utf-8", "replace") if probe.stderr else
             "empty stdout"))
    if len(probe.stdout) < 400:
        raise RuntimeError(
            "Shared MP3 fixture too small for a complete frame: " +
            str(len(probe.stdout)))
    return probe.stdout


def _start_fastapi_speech_stub():
    """Loopback Kokoro-FastAPI stub for card + preference-honor paths."""
    mp3 = _minimal_mp3_fixture_bytes()
    hits = {"speech": 0}

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            path_only = self.path.split("?", 1)[0]
            if path_only.endswith("/models"):
                payload = b'{"data":[{"id":"kokoro","object":"model"}]}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(payload)
                return
            self.send_error(404)

        def do_POST(self):
            path_only = self.path.split("?", 1)[0]
            if path_only.endswith("/audio/speech"):
                hits["speech"] += 1
                length = int(self.headers.get("Content-Length") or 0)
                if length:
                    self.rfile.read(length)
                self.send_response(200)
                self.send_header("Content-Type", "audio/mpeg")
                self.send_header("Content-Length", str(len(mp3)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                # Delay the first body byte so streamed TTFB is measurable.
                # Hold a playable MP3 prefix open before the final write so
                # progressive MediaSource can fire `playing` before EOF.
                # Keep in sync with FASTAPI_STUB_* /
                # splitFastApiStubMp3ForProgressive in
                # fastapi-server-card-acceptance.mjs (Chromium dual requires
                # measured progressive TTFA; Firefox may still be unavailable).
                first_byte_delay_s = 0.1
                progressive_tail_hold_s = 2.0
                # 32 is a floor; shared fixture holds max(32, floor(len*0.4))
                # bytes (~4126 of 10315) so Chromium MSE can play mid-stream.
                progressive_tail_ratio = 0.4
                ratio_tail = int(len(mp3) * progressive_tail_ratio)
                tail_len = min(max(32, ratio_tail), max(1, len(mp3) - 1))
                first_len = max(1, len(mp3) - tail_len)
                first = mp3[:first_len]
                rest = mp3[first_len:]
                time.sleep(first_byte_delay_s)
                self.wfile.write(first)
                self.wfile.flush()
                time.sleep(progressive_tail_hold_s)
                if rest:
                    self.wfile.write(rest)
                return
            self.send_error(404)

        def log_message(self, *args):
            return

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    port = server.server_address[1]
    return server, f"http://127.0.0.1:{port}/v1/", hits


def accept_fastapi_server_card(driver, origin, api_url):
    """#61 / KE-27: Test server → playable MP3 → Use this backend → fastapi."""
    from firefox_fastapi_server_card_acceptance import (
        build_fastapi_server_card_report,
    )
    driver.get(origin + "/benchmark.html")
    WebDriverWait(driver, 30).until(
        lambda d: d.execute_script(
            "return Boolean(window.KokoroBenchmark)"))
    # testFastApi refuses unless the selected backend is already fastapi.
    seeded = driver.execute_async_script("""
        const apiUrl=arguments[0];
        const done=arguments[arguments.length-1];
        browser.storage.sync.set({ttsBackend:'fastapi', apiUrl}).then(
            ()=>done({ok:true}),
            e=>done({error:String(e)}));
    """, api_url)
    if seeded.get("error"):
        raise RuntimeError(
            "Cannot seed FastAPI sync settings: " + seeded["error"])

    sample = driver.execute_script(
        "return document.getElementById('benchmarkText')?.value||'';")
    if not str(sample or "").strip():
        driver.execute_script("""
            const text=document.getElementById('benchmarkText');
            text.value='FastAPI server card sample.';
            text.dispatchEvent(new Event('input',{bubbles:true}));
        """)

    driver.find_element(By.ID, "testServer").click()
    WebDriverWait(driver, 120).until(lambda d: d.execute_script("""
        const status=document.getElementById('serverStatus');
        const text=status?.textContent||'';
        const audio=document.getElementById('serverAudio');
        const choose=document.getElementById('chooseServer');
        const measured=
            status?.dataset?.mediasourceProgressiveTtfaMeasured==='true';
        const unavailable=
            status?.dataset?.mediasourceProgressiveTtfaUnavailable==='true';
        const p50Raw=status?.dataset?.mediasourceProgressiveTtfaP50Ms;
        const p50Trimmed=p50Raw==null?'':String(p50Raw).trim();
        // Reject blank/whitespace before Number() so '' never becomes 0.
        const p50Ok=p50Trimmed!==''&&Number.isFinite(Number(p50Trimmed));
        const progressiveOk = measured
            ? (text.includes('progressive MediaSource TTFA measured') && p50Ok)
            : (unavailable &&
                (text.includes('progressive MediaSource TTFA unavailable') ||
                    text.includes('MediaSource progressive TTFA not measured')) &&
                status?.dataset?.mediasourceProgressiveTtfaNotMeasured==='true');
        return text.includes('Server returned playable MP3') &&
            text.includes('First body byte (TTFB) p50') &&
            text.includes('playback start p50') &&
            text.includes('not MediaSource streaming TTFA') &&
            progressiveOk &&
            status?.dataset?.streamingFirstBodyByteMeasured==='true' &&
            status?.dataset?.playbackStartMeasured==='true' &&
            Number.isFinite(Number(status?.dataset?.firstBodyByteP50Ms)) &&
            Number.isFinite(Number(status?.dataset?.playbackStartP50Ms)) &&
            audio && !audio.hidden &&
            String(audio.src||'').startsWith('data:audio') &&
            choose && choose.disabled===false;
    """))
    # Prove the stub MP3 actually decodes (not just a data: URL prefix).
    audio_duration = driver.execute_async_script("""
        const done=arguments[arguments.length-1];
        (async () => {
            const audio=document.getElementById('serverAudio');
            if (!audio) throw Error('serverAudio missing after FastAPI test');
            if (audio.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
                await new Promise((resolve, reject) => {
                    const onReady=()=>{cleanup(); resolve();};
                    const onError=()=>{cleanup();
                        reject(Error('serverAudio failed to decode stub MP3'));};
                    const cleanup=()=>{
                        audio.removeEventListener('loadeddata', onReady);
                        audio.removeEventListener('error', onError);
                    };
                    audio.addEventListener('loadeddata', onReady, {once:true});
                    audio.addEventListener('error', onError, {once:true});
                    audio.load();
                });
            }
            if (!(audio.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) ||
                !(Number.isFinite(audio.duration) && audio.duration > 0)) {
                throw Error('Stub MP3 did not become decodeable: readyState=' +
                    audio.readyState + ' duration=' + audio.duration);
            }
            done(audio.duration);
        })().catch(e => done({error:String(e)}));
    """)
    if isinstance(audio_duration, dict) and audio_duration.get("error"):
        raise RuntimeError(audio_duration["error"])
    if not (isinstance(audio_duration, (int, float)) and audio_duration > 0):
        raise RuntimeError(
            "Firefox stub MP3 duration missing: " + repr(audio_duration))

    # Capture TTFB / playback-start / MediaSource disclosure BEFORE
    # chooseServer — selection replaces status text with "FastAPI selected."
    # (dataset still survives). Observed values only — never invent defaults.
    ttfb = driver.execute_script("""
        const status=document.getElementById('serverStatus');
        const text=status?.textContent||'';
        const measuredNeedle='progressive MediaSource TTFA measured';
        const unavailableNeedle='progressive MediaSource TTFA unavailable';
        const notMeasuredNeedle='MediaSource progressive TTFA not measured';
        const measuredRaw=status?.dataset?.mediasourceProgressiveTtfaMeasured;
        const notMeasuredRaw=
            status?.dataset?.mediasourceProgressiveTtfaNotMeasured;
        const unavailableRaw=
            status?.dataset?.mediasourceProgressiveTtfaUnavailable;
        const p50Raw=status?.dataset?.mediasourceProgressiveTtfaP50Ms;
        const measured=measuredRaw==='true';
        const unavailable=unavailableRaw==='true';
        let disclosure='';
        if (measured && text.includes(measuredNeedle)) {
            disclosure=measuredNeedle;
        } else if (unavailable && text.includes(unavailableNeedle)) {
            disclosure=unavailableNeedle;
        } else if (text.includes(notMeasuredNeedle)) {
            disclosure=notMeasuredNeedle;
        }
        return {
            streamingFirstBodyByteMeasured:
                status?.dataset?.streamingFirstBodyByteMeasured==='true',
            firstBodyByteP50Ms:Number(status?.dataset?.firstBodyByteP50Ms),
            synthesisP50Ms:Number(status?.dataset?.synthesisP50Ms),
            playbackStartMeasured:
                status?.dataset?.playbackStartMeasured==='true' &&
                text.includes('playback start p50') &&
                text.includes('not MediaSource streaming TTFA'),
            playbackStartP50Ms:Number(status?.dataset?.playbackStartP50Ms),
            mediasourceProgressiveTtfaMeasured: measuredRaw==='true'
                ? true
                : measuredRaw==='false' ? false : null,
            mediasourceProgressiveTtfaNotMeasured:
                notMeasuredRaw==='true',
            mediasourceProgressiveTtfaUnavailable: unavailable,
            // Raw dataset only — parse in Python/Node (NaN does not survive
            // JSON). Never drop leftovers; never Number('') → 0 in-page.
            mediasourceProgressiveTtfaP50Raw:
                p50Raw == null ? null : String(p50Raw),
            usedMediaSource: status?.dataset?.usedMediaSource==='true',
            mediasourceProgressiveTtfaDisclosure: disclosure,
        };
    """)

    # Switch away from fastapi so chooseServer must write the preference.
    before = driver.execute_async_script("""
        const backend=arguments[0];
        const done=arguments[arguments.length-1];
        browser.storage.sync.set({ttsBackend:backend}).then(
            ()=>browser.storage.sync.get({ttsBackend:'fastapi'}),
            e=>({error:String(e)})
        ).then(
            data=>done(data.error ? data : {backend:data.ttsBackend}),
            e=>done({error:String(e)}));
    """, "mediapipe")
    if before.get("error"):
        raise RuntimeError(
            "Cannot seed non-fastapi before chooseServer: " + before["error"])
    if before.get("backend") != "mediapipe":
        raise RuntimeError(
            "Could not seed non-fastapi before chooseServer: " +
            repr(before.get("backend")))

    driver.find_element(By.ID, "chooseServer").click()
    WebDriverWait(driver, 15).until(lambda d: d.execute_script("""
        const status=document.getElementById('serverStatus')?.textContent||'';
        return status.includes('FastAPI selected.');
    """))
    selected = driver.execute_async_script("""
        const done=arguments[arguments.length-1];
        browser.storage.sync.get({ttsBackend:'fastapi'}).then(
            data=>done({backend:data.ttsBackend}),
            e=>done({error:String(e)}));
    """)
    if selected.get("error"):
        raise RuntimeError(
            "Cannot inspect FastAPI selection: " + selected["error"])
    if selected.get("backend") != "fastapi":
        raise RuntimeError(
            "Firefox FastAPI Use this backend did not select fastapi: " +
            repr(selected.get("backend")))
    card = build_fastapi_server_card_report(
        api_url,
        backend_before_choose=before["backend"],
        choose_changed_backend=before["backend"] != selected["backend"],
        audio_duration_sec=float(audio_duration),
        streaming_first_body_byte_measured=bool(
            ttfb.get("streamingFirstBodyByteMeasured")),
        playback_start_measured=bool(ttfb.get("playbackStartMeasured")),
        first_body_byte_p50_ms=ttfb.get("firstBodyByteP50Ms"),
        synthesis_p50_ms=ttfb.get("synthesisP50Ms"),
        playback_start_p50_ms=ttfb.get("playbackStartP50Ms"),
        mediasource_progressive_ttfa_measured=ttfb.get(
            "mediasourceProgressiveTtfaMeasured"),
        mediasource_progressive_ttfa_not_measured=bool(
            ttfb.get("mediasourceProgressiveTtfaNotMeasured")),
        mediasource_progressive_ttfa_unavailable=bool(
            ttfb.get("mediasourceProgressiveTtfaUnavailable")),
        mediasource_progressive_ttfa_p50_raw=ttfb.get(
            "mediasourceProgressiveTtfaP50Raw"),
        mediasource_progressive_ttfa_p50_ms=ttfb.get(
            "mediasourceProgressiveTtfaP50Ms"),
        used_media_source=bool(ttfb.get("usedMediaSource")),
        mediasource_progressive_ttfa_disclosure=ttfb.get(
            "mediasourceProgressiveTtfaDisclosure") or "",
    )
    card["progressiveStreamingTtfaAcceptance"] = (
        assert_progressive_streaming_ttfa_measured(
            {
                "progressiveStreamingTtfaMeasured":
                    card.get("mediasourceProgressiveTtfaMeasured"),
                "trueMediaSourceTtfaMeasured":
                    card.get("mediasourceProgressiveTtfaMeasured") is True,
                "progressiveStreamingTtfaUnavailable":
                    card.get("mediasourceProgressiveTtfaUnavailable") is True,
                "progressiveStreamingTtfaP50Ms":
                    card.get("mediasourceProgressiveTtfaP50Ms"),
                "usedMediaSource": card.get("usedMediaSource") is True,
                "disclosureNeedle":
                    card.get("mediasourceProgressiveTtfaDisclosure") or "",
            },
            browser="Firefox"))
    return card


# In-frame MPEG probe — switch_to.frame like WAV acceptance (cross-origin
# contentDocument from the HTTP fixture is always null).
_OVERLAY_FASTAPI_MPEG_SCRIPT = """
const [storedState, done] = arguments;
(async () => {
    const audio = document.getElementById('audio');
    const status = document.getElementById('status');
    const spinner = document.getElementById('loadingSpinner');
    const audioUrl = audio?.src || '';
    if (!audioUrl.startsWith('data:audio') ||
        spinner?.style.display !== 'none' ||
        status?.textContent === 'Error playing audio.') {
        done(null);
        return;
    }
    done({
        mpegDataUrl: true,
        audioDataUrlPrefix: audioUrl.slice(0, 10),
        backend: storedState.pendingTtsBackend,
        serverUrl: storedState.pendingApiUrl,
        pendingText: storedState.pendingText || '',
        blockCount: Array.isArray(storedState.pendingContent)
            ? storedState.pendingContent.length : 0,
    });
})().catch(e => done({ error: String(e) }));
"""


def _fastapi_pending_ready(stored, expected_speech):
    if stored.get("pendingTtsBackend") != "fastapi":
        return False
    if "127.0.0.1" not in str(stored.get("pendingApiUrl") or ""):
        return False
    blocks = stored.get("pendingContent")
    speech_ok = isinstance(blocks, list) and any(
        isinstance(block, dict) and
        isinstance(block.get("content"), str) and
        expected_speech in block["content"]
        for block in blocks)
    text = stored.get("pendingText")
    text_ok = isinstance(text, str) and expected_speech in text
    return speech_ok or text_ok


def _read_overlay_fastapi_mpeg_frame(driver, stored, frame_css):
    frames = driver.find_elements(By.CSS_SELECTOR, frame_css)
    if not frames:
        return None
    driver.switch_to.frame(frames[0])
    try:
        snapshot = driver.execute_async_script(
            _OVERLAY_FASTAPI_MPEG_SCRIPT, stored)
    finally:
        driver.switch_to.default_content()
    if snapshot and snapshot.get("error"):
        raise RuntimeError(snapshot["error"])
    return snapshot


def _poll_overlay_fastapi_mpeg_once(driver, origin, expected_speech, mode,
                                    frame_css):
    stored = _read_article_pending_storage(driver, origin)
    if not _fastapi_pending_ready(stored, expected_speech):
        return None
    if mode:
        host_mode = driver.execute_script("""
            return document.getElementById('kokoro-overlay-container')
                ?.dataset.mode || null;
        """)
        if host_mode != mode:
            return None
    else:
        host_mode = None
    snapshot = _read_overlay_fastapi_mpeg_frame(driver, stored, frame_css)
    if not snapshot:
        return None
    return {"speech": expected_speech, "mode": host_mode, **snapshot}


def _wait_overlay_fastapi_mpeg(driver, origin, expected_speech, mode=None,
                               frame_css="#kokoro-overlay-container iframe"):
    """Poll storage + switch into overlay iframe for FastAPI data:audio MP3."""
    deadline = time.time() + 90
    last_error = None
    while time.time() < deadline:
        try:
            snapshot = _poll_overlay_fastapi_mpeg_once(
                driver, origin, expected_speech, mode, frame_css)
            if snapshot:
                return snapshot
        except Exception as exc:
            last_error = exc
        time.sleep(0.1)
    raise RuntimeError(
        "Timed out waiting for Firefox FastAPI overlay MP3 for " +
        expected_speech +
        ((": " + str(last_error)) if last_error else ""))


def _clear_firefox_pending_tts(driver, origin, fixture_url=None):
    script = """
        const [fixtureUrl, done] = arguments;
        (async () => {
            if (fixtureUrl) {
                const tab = await findArticleFixtureTab(fixtureUrl);
                await browser.tabs.sendMessage(
                    tab.id, { action: 'REMOVE_PLAYER' }).catch(() => {});
            }
            await browser.storage.local.remove([
                'pendingText', 'pendingContent', 'pendingVoice', 'pendingTitle',
                'pendingTtsBackend', 'pendingApiUrl', 'pendingAutoplay',
                'pendingReaderReloadRevision',
            ]);
            done({ ok: true });
        })().catch(e => done({ error: String(e) }));
    """
    if fixture_url:
        script = _ARTICLE_FIND_FIXTURE_TAB_JS + script
    cleared = _on_extension_page(driver, origin, script, fixture_url)
    if cleared.get("error"):
        raise RuntimeError(
            "Cannot clear Firefox pending TTS session: " + cleared["error"])


def _seed_firefox_fastapi_sync(driver, origin, api_url, extra=None):
    """Always seed sync from an extension page — never the HTTP fixture."""
    settings = {
        "ttsBackend": "fastapi",
        "apiUrl": api_url,
        "showFloatingButton": True,
    }
    if extra:
        settings.update(extra)
    seeded = _on_extension_page(driver, origin, """
        const [settings, done] = arguments;
        browser.storage.sync.set(settings).then(
            () => done({ok:true}),
            e => done({error:String(e)}));
    """, settings)
    if seeded.get("error"):
        raise RuntimeError(
            "Cannot seed FastAPI sync settings: " + seeded["error"])


def _click_firefox_floating_mic(driver, element_id):
    driver.execute_script("""
        const el = document.getElementById(arguments[0]);
        const range = document.createRange();
        range.selectNodeContents(el);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    """, element_id)
    WebDriverWait(driver, 15).until(
        lambda d: d.find_element(By.ID, "kokoro-float-btn").is_displayed())
    driver.find_element(By.ID, "kokoro-float-btn").click()


def _honor_firefox_selection(driver, origin, speech):
    _click_firefox_floating_mic(driver, "selection-sentence")
    snap = _wait_overlay_fastapi_mpeg(
        driver, origin, speech["selection"], "popup")
    if not snap.get("mpegDataUrl") or snap.get("backend") != "fastapi":
        raise RuntimeError(
            "Firefox selection did not honor FastAPI: " + json.dumps(snap))
    return snap


def _honor_firefox_article(driver, origin, fixture_url, speech):
    prepared = _prepare_firefox_read_article(driver, origin, fixture_url)
    _send_native_read_article_alt_a()
    armed_deadline = time.time() + 20
    armed = None
    while time.time() < armed_deadline:
        pending = _read_article_pending_storage(driver, origin)
        if (pending.get("pendingTtsBackend") == "fastapi" and
                isinstance(pending.get("pendingText"), str) and
                speech["articleFirst"] in pending["pendingText"]):
            armed = pending
            break
        time.sleep(0.1)
    if not armed:
        raise RuntimeError(
            "Native Alt+A did not arm Firefox FastAPI article storage: " +
            json.dumps({"prepared": prepared}))
    snap = _wait_overlay_fastapi_mpeg(
        driver, origin, speech["articleFirst"], "full")
    if not snap.get("mpegDataUrl") or snap.get("backend") != "fastapi":
        raise RuntimeError(
            "Firefox article did not honor FastAPI: " + json.dumps(snap))
    return snap


def _honor_firefox_download(driver, origin, api_url):
    # Keep one extension tab open for the whole download probe lifetime.
    # _on_extension_page closes the tab after each call, which disarms
    # downloads.onCreated (Devin #159).
    fixture_handle = driver.current_window_handle
    handles_before = set(driver.window_handles)
    driver.switch_to.new_window("tab")
    ext_handle = next(iter(set(driver.window_handles) - handles_before))
    try:
        driver.get(origin + "/benchmark.html")
        WebDriverWait(driver, 30).until(
            lambda d: d.execute_script(
                "return Boolean(window.KokoroBenchmark)"))
        download_seed = _extension_async(driver, """
            const [apiUrl, done] = arguments;
            browser.storage.sync.set({
                ttsBackend:'fastapi', apiUrl, mode:'download',
                showFloatingButton:true,
            }).then(
                () => browser.downloads.search({
                    orderBy:['-startTime'], limit:20,
                }),
                e => ({error:String(e)})
            ).then(
                items => Array.isArray(items)
                    ? done({ids: items.map(i => i.id)})
                    : done(items),
                e => done({error:String(e)}));
        """, api_url)
        if download_seed.get("error"):
            raise RuntimeError(
                "Cannot seed Firefox download mode: "
                + download_seed["error"])
        before_ids = download_seed.get("ids") or []
        _extension_async(driver, """
            const [done] = arguments;
            globalThis.__kokoroDownloadProbe = {
                ids: [],
                listener(item) {
                    globalThis.__kokoroDownloadProbe.ids.push(item.id);
                },
            };
            browser.downloads.onCreated.addListener(
                globalThis.__kokoroDownloadProbe.listener);
            done(true);
        """)
        driver.switch_to.window(fixture_handle)
        _click_firefox_floating_mic(driver, "download-sentence")
        download_deadline = time.time() + 30
        download_hit = None
        while time.time() < download_deadline:
            driver.switch_to.window(ext_handle)
            found = _extension_async(driver, """
                const [beforeIds, done] = arguments;
                const matchItem = (item) => {
                    const name = String(item?.filename || '').toLowerCase();
                    const url = String(item?.url || '').toLowerCase();
                    const mime = String(item?.mime || '').toLowerCase();
                    return name.endsWith('.mp3') ||
                        url.startsWith('data:audio') ||
                        url.startsWith('blob:') ||
                        url.includes('audio/mpeg') ||
                        mime.includes('audio/mpeg');
                };
                browser.downloads.search({
                    orderBy:['-startTime'], limit:20,
                }).then(async items => {
                    const fromSearch = items.find(item =>
                        !beforeIds.includes(item.id) && matchItem(item));
                    if (fromSearch) return done(fromSearch);
                    const armed = globalThis.__kokoroDownloadProbe?.ids || [];
                    for (const id of armed) {
                        if (beforeIds.includes(id)) continue;
                        const found = await browser.downloads.search({ id });
                        const item = found && found[0];
                        if (item && matchItem(item)) return done(item);
                    }
                    done(null);
                }, e => done({error:String(e)}));
            """, before_ids)
            driver.switch_to.window(fixture_handle)
            if isinstance(found, dict) and found.get("error"):
                raise RuntimeError(
                    "Firefox download search failed: " + found["error"])
            if found:
                download_hit = found
                break
            time.sleep(0.2)
        if not download_hit:
            driver.switch_to.window(ext_handle)
            diagnostics = _extension_async(driver, """
                const [beforeIds, done] = arguments;
                browser.downloads.search({
                    orderBy:['-startTime'], limit:5,
                }).then(items => done({
                    beforeIds,
                    armedIds: globalThis.__kokoroDownloadProbe?.ids || [],
                    recent: items.map(item => ({
                        id: item.id,
                        filename: item.filename || '',
                        urlPrefix: String(item.url || '').slice(0, 32),
                        mime: item.mime || '',
                        state: item.state || '',
                    })),
                }), e => done({error:String(e)}));
            """, before_ids)
            driver.switch_to.window(fixture_handle)
            raise RuntimeError(
                "Firefox FastAPI download mode did not create an MP3 download: "
                + json.dumps(diagnostics))
        return download_hit
    finally:
        with contextlib.suppress(Exception):
            driver.switch_to.window(ext_handle)
            _extension_async(driver, """
                const [done] = arguments;
                const probe = globalThis.__kokoroDownloadProbe;
                if (probe?.listener) {
                    browser.downloads.onCreated.removeListener(probe.listener);
                }
                delete globalThis.__kokoroDownloadProbe;
                done(true);
            """)
            driver.close()
        with contextlib.suppress(Exception):
            driver.switch_to.window(fixture_handle)


def _honor_firefox_reader(driver, origin, api_url, speech):
    _seed_firefox_fastapi_sync(driver, origin, api_url, {
        "mode": "stream", "autoplayReader": True,
    })
    _clear_firefox_pending_tts(driver, origin)
    driver.get(origin + "/reader.html")
    WebDriverWait(driver, 30).until(
        lambda d: d.find_element(By.ID, "fileInput"))
    tmp_txt = tempfile.NamedTemporaryFile(
        mode="w", suffix="-fastapi-preference.txt", delete=False,
        encoding="utf-8")
    try:
        tmp_txt.write(speech["reader"])
        tmp_txt.close()
        driver.find_element(By.ID, "fileInput").send_keys(tmp_txt.name)
        snap = _wait_overlay_fastapi_mpeg(
            driver, origin, speech["reader"], None,
            frame_css="#playerFrame")
        if not snap.get("mpegDataUrl") or snap.get("backend") != "fastapi":
            raise RuntimeError(
                "Firefox reader did not honor FastAPI: " + json.dumps(snap))
        return snap
    finally:
        with contextlib.suppress(Exception):
            Path(tmp_txt.name).unlink()


def accept_fastapi_preference_honor(driver, origin, api_url, speech_hits):
    """#61 / KE-29: selection/article/reader/download honor fastapi preference."""
    from firefox_fastapi_preference_honor_acceptance import (
        build_fastapi_preference_honor_report,
        preference_honor_fixture_html,
        preference_honor_speech,
    )
    speech = preference_honor_speech()
    html = preference_honor_fixture_html()
    fixture_server, fixture_url = _start_article_selection_fixture_server(html)
    article_block_count = 2
    try:
        _seed_firefox_fastapi_sync(driver, origin, api_url, {
            "mode": "stream", "autoplayReader": False,
        })
        _clear_firefox_pending_tts(driver, origin)
        driver.get(fixture_url)
        WebDriverWait(driver, 15).until(
            lambda d: d.find_element(By.ID, "selection-sentence") and
            d.find_element(By.ID, "article-first") and
            d.find_element(By.ID, "download-sentence"))
        _ensure_article_content_script(driver, origin, fixture_url)

        _honor_firefox_selection(driver, origin, speech)
        _clear_firefox_pending_tts(driver, origin, fixture_url)
        WebDriverWait(driver, 15).until(
            lambda d: d.execute_script(
                "return !document.getElementById('kokoro-overlay-container')"))

        article_snap = _honor_firefox_article(
            driver, origin, fixture_url, speech)
        article_block_count = article_snap.get("blockCount") or 2
        _clear_firefox_pending_tts(driver, origin, fixture_url)
        WebDriverWait(driver, 15).until(
            lambda d: d.execute_script(
                "return !document.getElementById('kokoro-overlay-container')"))

        _honor_firefox_download(driver, origin, api_url)
    finally:
        with contextlib.suppress(Exception):
            fixture_server.shutdown()

    _honor_firefox_reader(driver, origin, api_url, speech)
    return build_fastapi_preference_honor_report(
        api_url,
        article_block_count=article_block_count,
        speech_stub_hits=speech_hits.get("speech") if speech_hits else None,
    )


# Browser-side readiness poll kept as one string so CodeFactor scores the
# Python orchestration helpers, not the embedded Chromium-parity JS.
_EPUB_CHAPTER_READY_SCRIPT = """
const [title, previousRevision, previousAudioUrl, previousAudioSha256, backend,
    thirdBlocks, done] = arguments;
(async () => {
    // Keep in sync with reader_acceptance_epub.READER_ACCEPTANCE_SPEECH.
    const expectedSpeech = {
        'First Chapter': 'Hello first chapter.',
        'First Section': 'Hello first section.',
        'Second Chapter': 'Hello second chapter.',
        'Third Chapter': 'Hello third chapter.',
        'acceptance.txt': 'Hello plain text.',
    }[title];
    const expectedNav = (chapterTitle) => ({
        entries: chapterTitle === 'acceptance.txt' ? 1 : 4,
        prevDisabled: chapterTitle === 'First Chapter' ||
            chapterTitle === 'acceptance.txt',
        nextDisabled: chapterTitle === 'Third Chapter' ||
            chapterTitle === 'acceptance.txt',
    });
    const collectNav = () => {
        const active = document.querySelector('.playable-chapter.active');
        return {
            activeLabel: active?.querySelector('.chapter-label')?.textContent ?? null,
            activeHref: active?.dataset.href ?? null,
            entries: [...document.querySelectorAll('.playable-chapter')].map(el => ({
                label: el.querySelector('.chapter-label')?.textContent ?? null,
                href: el.dataset.href ?? null,
                active: el.classList.contains('active'),
            })),
            prevDisabled: document.getElementById('prevChapter').disabled,
            nextDisabled: document.getElementById('nextChapter').disabled,
        };
    };
    const navMatches = (chapterTitle) => {
        const expected = expectedNav(chapterTitle);
        const active = document.querySelector('.playable-chapter.active');
        const prev = document.getElementById('prevChapter');
        const next = document.getElementById('nextChapter');
        return document.querySelectorAll('.playable-chapter').length === expected.entries &&
            active?.querySelector('.chapter-label')?.textContent === chapterTitle &&
            prev?.disabled === expected.prevDisabled &&
            next?.disabled === expected.nextDisabled;
    };
    const pendingContentMatches = (stored) => {
        const blocks = stored.pendingContent;
        if (!Array.isArray(blocks)) return false;
        if (title === 'Third Chapter') {
            const expected = Array.isArray(thirdBlocks) ? thirdBlocks : [];
            return expected.length > 0 &&
                blocks.length === expected.length &&
                expected.every((text, i) => blocks[i]?.content === text);
        }
        return blocks.length === 1 && blocks[0].content === expectedSpeech;
    };
    const shellReady = (frame, audio, status, stored, revision, audioUrl) => [
        () => Boolean(frame && audio),
        () => document.getElementById('filePickerOverlay')?.style.display === 'none',
        () => navMatches(title),
        () => stored.pendingTitle === title && stored.pendingTtsBackend === backend,
        () => stored.pendingApiUrl === null || stored.pendingApiUrl === '',
        () => stored.pendingAutoplay === false,
        () => Number.isSafeInteger(revision) && revision > previousRevision,
        () => pendingContentMatches(stored),
        () => Boolean(audioUrl?.startsWith('blob:')),
        () => !previousAudioUrl || audioUrl !== previousAudioUrl,
        () => audio.paused,
        () => frame.getElementById('loadingSpinner')?.style.display === 'none',
        () => status?.textContent !== 'Error playing audio.',
        () => frame.getElementById('pageTitle')?.textContent === title,
        () => frame.querySelectorAll('.sentence').length >= 1,
        () => navigator.onLine === false,
    ].every(check => check());
    const stillStable = (frame, audio, audioUrl) => [
        () => audio.src === audioUrl,
        () => frame.getElementById('loadingSpinner')?.style.display === 'none',
        () => frame.getElementById('pageTitle')?.textContent === title,
        () => navMatches(title),
    ].every(check => check());
    const assertValidWav = (bytes, response, audioUrl, revision, wavBackend) => {
        const tag = (offset, count) =>
            String.fromCharCode(...bytes.subarray(offset, offset + count));
        const header = bytes.byteLength >= 44
            ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null;
        const audioBytes = header?.getUint32(40, true) ?? 0;
        if (tag(0, 4) === 'RIFF' && tag(8, 4) === 'WAVE' &&
            header?.getUint32(24, true) === 24000 && audioBytes >= 2 &&
            bytes.length === 44 + audioBytes) {
            return audioBytes;
        }
        throw Error('Real EPUB reader WAV mismatch: ' + JSON.stringify({
            title, revision, backend: wavBackend,
            sourceKind: audioUrl.split(':', 1)[0],
            mime: response.headers.get('content-type'),
            length: bytes.length, riff: tag(0, 4), wave: tag(8, 4),
            rate: header?.getUint32(24, true) ?? null,
            audioBytes, expectedLength: 44 + audioBytes,
            leadBytes: [...bytes.subarray(0, 12)],
        }));
    };
    const sha256Hex = async (bytes) => {
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        return [...new Uint8Array(digest)]
            .map(b => b.toString(16).padStart(2, '0')).join('');
    };
    const frame = document.getElementById('playerFrame')?.contentDocument;
    const audio = frame?.getElementById('audio');
    const status = frame?.getElementById('status');
    const stored = await browser.storage.local.get([
        'pendingTitle', 'pendingTtsBackend', 'pendingApiUrl',
        'pendingReaderReloadRevision', 'pendingContent', 'pendingAutoplay',
    ]);
    const revision = stored.pendingReaderReloadRevision;
    const audioUrl = audio?.src;
    if (!shellReady(frame, audio, status, stored, revision, audioUrl)) {
        done(false);
        return;
    }
    let response;
    let bytes;
    try {
        response = await frame.defaultView.fetch(audioUrl);
        if (!response.ok) { done(false); return; }
        bytes = new Uint8Array(await response.arrayBuffer());
    } catch {
        done(false);
        return;
    }
    const latest = await browser.storage.local.get([
        'pendingReaderReloadRevision', 'pendingTitle', 'pendingTtsBackend',
    ]);
    if (latest.pendingReaderReloadRevision !== revision ||
        latest.pendingTitle !== title || latest.pendingTtsBackend !== backend ||
        !stillStable(frame, audio, audioUrl)) {
        done(false);
        return;
    }
    const audioBytes = assertValidWav(
        bytes, response, audioUrl, revision, stored.pendingTtsBackend);
    const audioSha256 = await sha256Hex(bytes);
    if (previousAudioSha256 && audioSha256 === previousAudioSha256) {
        done(false);
        return;
    }
    done({
        title, revision, audioUrl, bytes: audioBytes, audioSha256,
        expectedSpeech, pendingContent: stored.pendingContent,
        blockCount: stored.pendingContent.length,
        backend: stored.pendingTtsBackend,
        serverUrl: stored.pendingApiUrl,
        paused: audio.paused,
        nav: collectNav(),
    });
})().catch(error => done({ __error: String(error) }));
"""


def _poll_real_epub_chapter_ready(driver, title, previous_revision, previous_audio_url,
                                  previous_audio_sha256=None, backend="onnx"):
    """Atomic reader+iframe WAV readiness poll (Firefox port of Chromium helper)."""
    return driver.execute_async_script(
        _EPUB_CHAPTER_READY_SCRIPT, title, previous_revision, previous_audio_url,
        previous_audio_sha256, backend, list(READER_ACCEPTANCE_THIRD_BLOCKS))


def _read_reader_nav_diagnostics(driver):
    return driver.execute_script("""
        const prev = document.getElementById('prevChapter');
        const next = document.getElementById('nextChapter');
        const active = document.querySelector('.playable-chapter.active');
        return {
            activeLabel: active?.querySelector('.chapter-label')?.textContent ?? null,
            activeHref: active?.dataset.href ?? null,
            entries: [...document.querySelectorAll('.playable-chapter')].map(el => ({
                label: el.querySelector('.chapter-label')?.textContent ?? null,
                href: el.dataset.href ?? null,
                active: el.classList.contains('active'),
            })),
            prevDisabled: prev?.disabled ?? null,
            nextDisabled: next?.disabled ?? null,
            prevAriaDisabled: prev?.getAttribute('aria-disabled') ?? null,
            nextAriaDisabled: next?.getAttribute('aria-disabled') ?? null,
            pageTitle: document.getElementById('playerFrame')?.contentDocument
                ?.getElementById('pageTitle')?.textContent ?? null,
            status: document.getElementById('playerFrame')?.contentDocument
                ?.getElementById('status')?.textContent ?? null,
            pickerVisible: document.getElementById('filePickerOverlay')?.style.display !== 'none',
        };
    """)


def _expected_nav_for_title(title):
    if title == "First Chapter":
        return {"prevDisabled": True, "nextDisabled": False}
    if title == "First Section":
        return {"prevDisabled": False, "nextDisabled": False}
    if title == "Second Chapter":
        return {"prevDisabled": False, "nextDisabled": False}
    if title == "Third Chapter":
        return {"prevDisabled": False, "nextDisabled": True}
    if title == "acceptance.txt":
        return {"prevDisabled": True, "nextDisabled": True}
    return None


def _assert_first_section_nested_under_first_chapter(driver):
    """Devin P2: First Section must sit in First Chapter's expanded group."""
    hierarchy = driver.execute_script("""
        const labels = [...document.querySelectorAll(
            '.playable-chapter .chapter-label')];
        const sectionLabel = labels.find(
            (el) => el.textContent.trim() === 'First Section');
        if (!sectionLabel) {
            return {ok: false, reason: 'First Section playable label missing'};
        }
        const sectionButton = sectionLabel.closest('.playable-chapter');
        const sectionGroup = sectionButton &&
            sectionButton.closest('.chapter-group');
        const subItems = sectionGroup && sectionGroup.parentElement;
        if (!subItems || !subItems.classList.contains('sub-items')) {
            return {ok: false, reason: 'First Section not inside .sub-items'};
        }
        const parentGroup = subItems.parentElement;
        if (!parentGroup || !parentGroup.classList.contains('chapter-group')) {
            return {ok: false, reason: 'parent .chapter-group missing'};
        }
        if (!parentGroup.classList.contains('expanded')) {
            return {ok: false, reason: 'First Chapter group not expanded'};
        }
        const parentLabel = parentGroup.querySelector(
            ':scope > .chapter-item .chapter-label');
        const parentText = parentLabel ? parentLabel.textContent.trim() : '';
        if (parentText !== 'First Chapter') {
            return {
                ok: false,
                reason: 'parent label is not First Chapter: ' + parentText,
            };
        }
        return {
            ok: true,
            parentExpanded: true,
            parentLabel: parentText,
            sectionInSubItems: true,
        };
    """)
    if not isinstance(hierarchy, dict) or hierarchy.get("ok") is not True:
        raise RuntimeError(
            "EPUB nested TOC hierarchy assert failed: " +
            json.dumps(hierarchy))
    return hierarchy


def _click_toc_chapter(driver, label):
    """Click a publisher TOC playable chapter by exact label text."""
    if label == "First Section":
        _assert_first_section_nested_under_first_chapter(driver)
    buttons = driver.find_elements(By.CSS_SELECTOR, ".playable-chapter")
    for button in buttons:
        chapter_label = button.find_element(
            By.CSS_SELECTOR, ".chapter-label").text
        if chapter_label == label:
            button.click()
            return
    raise RuntimeError(
        "EPUB TOC chapter not found for label: " + label + "; nav=" +
        json.dumps(_safe_reader_nav_diagnostics(driver)))


def _safe_reader_nav_diagnostics(driver):
    try:
        return _read_reader_nav_diagnostics(driver)
    except Exception:
        return None


def _epub_chapter_poll_result(driver, title, previous_revision, previous_audio_url,
                              previous_audio_sha256=None, backend="onnx"):
    """Return a ready snapshot, raise on WAV mismatch, else None to retry."""
    snapshot = _poll_real_epub_chapter_ready(
        driver, title, previous_revision, previous_audio_url,
        previous_audio_sha256, backend)
    if isinstance(snapshot, dict) and snapshot.get("__error"):
        message = snapshot["__error"]
        if "Real EPUB reader WAV mismatch" in message:
            raise RuntimeError(
                "Reader chapter readiness failed for " + title + ": " +
                message + "; nav=" +
                json.dumps(_safe_reader_nav_diagnostics(driver)))
        return None, message
    if (isinstance(snapshot, dict) and snapshot.get("title") == title and
            snapshot.get("nav")):
        return snapshot, None
    return None, None


def _wait_for_epub_chapter(driver, title, previous_revision=0, previous_audio_url=None,
                           previous_audio_sha256=None, backend="onnx"):
    # Drive the async storage+WAV poll from Python: Selenium's until() cannot
    # await browser.storage, and a falsy snapshot must retry.
    deadline = time.time() + 180
    last_error = None
    while time.time() < deadline:
        try:
            snapshot, poll_error = _epub_chapter_poll_result(
                driver, title, previous_revision, previous_audio_url,
                previous_audio_sha256, backend)
            if snapshot is not None:
                return snapshot
            if poll_error is not None:
                last_error = poll_error
        except RuntimeError:
            raise
        except Exception as error:
            last_error = error
        time.sleep(0.1)
    raise RuntimeError(
        "Reader chapter readiness failed for " + title + ": " +
        str(last_error or "timeout") + "; nav=" +
        json.dumps(_safe_reader_nav_diagnostics(driver)))


def _epub_button_nav_matches(nav, expected, expected_label):
    return (nav.get("prevDisabled") == expected["prevDisabled"] and
            nav.get("nextDisabled") == expected["nextDisabled"] and
            nav.get("activeLabel") == expected_label)


def _epub_nav_matches(snapshot, expected_label, previous_audio_url=None,
                      previous_audio_sha256=None, require_single_entry=False):
    expected = _expected_nav_for_title(snapshot.get("title"))
    nav = snapshot.get("nav")
    if expected is None or nav is None:
        return False
    if not _epub_button_nav_matches(nav, expected, expected_label):
        return False
    if previous_audio_url is not None and snapshot.get("audioUrl") == previous_audio_url:
        return False
    if (previous_audio_sha256 is not None and
            snapshot.get("audioSha256") == previous_audio_sha256):
        return False
    if snapshot.get("expectedSpeech") != READER_ACCEPTANCE_SPEECH.get(expected_label):
        return False
    if require_single_entry and len(nav.get("entries") or []) != 1:
        return False
    return True


def _epub_nav_failure_message(expected_label):
    if expected_label == "First Chapter":
        return "EPUB first chapter navigation controls incorrect: "
    if expected_label == "First Section":
        return "EPUB nested First Section TOC navigation failed: "
    if expected_label == "Second Chapter":
        return ("EPUB navigation failed to replace audio or update "
                "chapter controls: ")
    if expected_label == "Third Chapter":
        return ("EPUB third-chapter navigation failed to replace audio "
                "or update controls: ")
    return "TXT document replacement retained stale EPUB audio or navigation: "


def _assert_epub_chapter_nav(driver, snapshot, expected_label, previous_audio_url=None,
                             previous_audio_sha256=None, require_single_entry=False):
    if _epub_nav_matches(
            snapshot, expected_label, previous_audio_url, previous_audio_sha256,
            require_single_entry):
        return
    detail = {
        "expected": _expected_nav_for_title(snapshot.get("title")),
        "snapshot": snapshot, "nav": snapshot.get("nav"),
        "previousAudioUrl": previous_audio_url,
        "previousAudioSha256": previous_audio_sha256,
        "live": _safe_reader_nav_diagnostics(driver),
    }
    raise RuntimeError(
        _epub_nav_failure_message(expected_label) + json.dumps(detail))


def _open_firefox_reader_for_backend(driver, origin, backend):
    config = reader_storage_config(backend)
    variant = epub_backend_variant(backend)
    configured = driver.execute_async_script("""
        const [stored, done] = arguments;
        browser.storage.sync.set(stored).then(
            () => done({ success: true }),
            e => done({ success: false, error: String(e) }));
    """, config)
    if not configured.get("success"):
        raise RuntimeError(
            "Cannot configure Firefox " + backend + " reader backend: " +
            str(configured))
    driver.get(origin + "/reader.html")
    WebDriverWait(driver, 30).until(lambda d: d.execute_script("""
        return Boolean(document.querySelector('#fileInput') &&
            document.querySelector('#playerFrame')?.contentDocument?.getElementById('status'));
    """))
    return variant


def _assert_reader_backend_unchanged(driver, backend):
    selected = driver.execute_async_script("""
        const done = arguments[arguments.length - 1];
        browser.storage.sync.get({ ttsBackend: 'fastapi' }).then(
            stored => done(stored.ttsBackend),
            e => done({ error: String(e) }));
    """)
    if selected != backend:
        raise RuntimeError(
            "Reader silently switched local TTS backend: expected " +
            backend + ", got " + str(selected))


def _return_to_benchmark_for_model_remove(driver, origin, backend):
    variant = epub_backend_variant(backend)
    selector = '[data-variant="' + variant + '"] .model-remove'
    driver.get(origin + "/benchmark.html")
    WebDriverWait(driver, 30).until(
        lambda d: d.execute_script("return Boolean(window.KokoroBenchmark)") and
        d.find_element(By.CSS_SELECTOR, selector).is_enabled()
    )


def _read_document_progress_record(driver, progress_key):
    return driver.execute_async_script("""
        const [key, done] = arguments;
        browser.storage.local.get([key]).then((all) => done(all[key] || null));
    """, progress_key)


def _read_bookmark_snapshot(driver, bookmarks_key, document_id):
    store = driver.execute_async_script("""
        const [key, done] = arguments;
        browser.storage.local.get([key]).then((all) => done(all));
    """, bookmarks_key)
    return bookmark_snapshot_from_store(store, document_id)


def _read_highlighted_sentence(driver):
    return driver.execute_script("""
        const frame = document.getElementById('playerFrame')?.contentDocument;
        return frame?.querySelector('.sentence.highlight')?.textContent || '';
    """)


def _read_add_bookmark_enabled(driver):
    return driver.execute_script(
        "return document.getElementById('addBookmark')?.disabled === false;")


def _wait_for_progress_record(
        driver, progress_key, block_index, href_needle=None, timeout=15):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        last = _read_document_progress_record(driver, progress_key)
        if (last and last.get("blockIndex") == block_index and
                (not href_needle or
                 href_needle in str(last.get("chapterHref") or ""))):
            return last
        time.sleep(0.1)
    raise RuntimeError(
        "Timed out waiting for durable progress: " +
        json.dumps({
            "progressKey": progress_key, "blockIndex": block_index,
            "hrefNeedle": href_needle, "last": last,
        }))


def _wait_for_progress_cleared_or_first(driver, progress_key, timeout=15):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        last = _read_document_progress_record(driver, progress_key)
        if last is None:
            return None
        if (last.get("blockIndex") == 0 and
                "first.xhtml" in str(last.get("chapterHref") or "")):
            return last
        time.sleep(0.1)
    raise RuntimeError(
        "Timed out waiting for cleared/first progress: " +
        json.dumps({"progressKey": progress_key, "last": last}))


def _reopen_acceptance_epub(driver, epub_path):
    driver.find_element(By.ID, "openAnotherDocument").click()
    driver.find_element(By.ID, "fileInput").send_keys(str(epub_path))


def _set_firefox_autoplay_reader(driver, enabled):
    driver.execute_async_script("""
        const [enabled, done] = arguments;
        browser.storage.sync.set({ autoplayReader: enabled }).then(() => done(true));
    """, bool(enabled))


def _seek_third_block_and_wait(driver, progress_key, saved_block, block_two_text):
    driver.switch_to.frame(driver.find_element(By.ID, "playerFrame"))
    driver.find_element(By.ID, "seekFwd").click()
    driver.switch_to.default_content()
    WebDriverWait(driver, 30).until(
        lambda d: block_two_text in (_read_highlighted_sentence(d) or ""))
    _wait_for_progress_record(
        driver, progress_key, saved_block, href_needle="third.xhtml")


def _wait_for_progress_save_settle(driver, delivered_at_ms):
    # Cover scheduleProgressSave debounce + in-flight flush so a wrongly
    # accepted stale write cannot hide behind an immediate post-delivery read.
    if not isinstance(delivered_at_ms, (int, float)) or not math.isfinite(delivered_at_ms):
        raise RuntimeError(
            "_wait_for_progress_save_settle requires a finite delivered_at_ms, got: " +
            json.dumps(delivered_at_ms))
    settle_ms = (
        READER_PROGRESS_SAVE_DEBOUNCE_MS + READER_PROGRESS_SAVE_SETTLE_BUFFER_MS)
    WebDriverWait(driver, 5).until(
        lambda d: d.execute_script("""
            const deliveredAt = arguments[0];
            const settleMs = arguments[1];
            if (!Number.isFinite(deliveredAt)) return false;
            if (Date.now() - deliveredAt < settleMs) return false;
            if (window.__kokoroProgressSaveTimerPending) return false;
            return (Number(window.__kokoroProgressSaveInFlight) || 0) === 0;
        """, delivered_at_ms, settle_ms))


def _assert_stale_progress_fenced(
        driver, progress_key, bookmarks_key, document_id, prior_revision,
        saved_block, stale_block):
    before = _read_document_progress_record(driver, progress_key)
    bookmarks_before = _read_bookmark_snapshot(
        driver, bookmarks_key, document_id)
    add_before = _read_add_bookmark_enabled(driver)
    handled_before = driver.execute_script(
        "return Number(window.__kokoroReadingProgressHandled) || 0;")
    driver.switch_to.frame(driver.find_element(By.ID, "playerFrame"))
    driver.execute_script("""
        const staleRevision = arguments[0];
        const blockIndex = arguments[1];
        window.parent.postMessage({
            type: 'KOKORO_READING_PROGRESS',
            blockIndex,
            revision: staleRevision,
        }, window.location.origin);
    """, prior_revision, stale_block)
    driver.switch_to.default_content()

    def _delivery(d):
        return d.execute_script("""
            const before = arguments[0];
            const handled = Number(window.__kokoroReadingProgressHandled) || 0;
            if (!(handled > before)) return null;
            return { at: Date.now(), handled };
        """, handled_before)

    WebDriverWait(driver, 5).until(lambda d: _delivery(d) is not None)
    delivery = _delivery(driver)
    _wait_for_progress_save_settle(driver, delivery["at"])
    after = _read_document_progress_record(driver, progress_key)
    bookmarks_after = _read_bookmark_snapshot(
        driver, bookmarks_key, document_id)
    add_after = _read_add_bookmark_enabled(driver)
    assert_stale_progress_snapshots_unchanged(
        progress_before=before,
        progress_after=after,
        bookmarks_before=bookmarks_before,
        bookmarks_after=bookmarks_after,
        add_before=add_before,
        add_after=add_after,
        saved_block=saved_block,
    )


def _add_bookmark_at_saved_block(
        driver, bookmarks_key, document_id, saved_block):
    driver.find_element(By.ID, "addBookmark").click()
    WebDriverWait(driver, 15).until(
        lambda d: len(d.find_elements(By.CSS_SELECTOR, "#bookmarkList li")) >= 1)
    snapshot = _read_bookmark_snapshot(driver, bookmarks_key, document_id)
    if snapshot.get("blockIndex") != saved_block:
        raise RuntimeError(
            "Bookmark did not capture nonzero block: " + json.dumps(snapshot))
    return snapshot


def _bookmark_go_suppress_autoplay(
        driver, after_leave, backend, saved_block, block_two_text):
    _set_firefox_autoplay_reader(driver, True)
    driver.find_element(By.CSS_SELECTOR, "#bookmarkList .bookmark-go").click()
    restored = _wait_for_epub_chapter(
        driver, "Third Chapter", after_leave["revision"], after_leave["audioUrl"],
        after_leave["audioSha256"], backend=backend)
    if restored.get("title") != "Third Chapter":
        raise RuntimeError(
            "Bookmark go-to did not restore Third Chapter: " +
            json.dumps(restored))
    pending_autoplay = driver.execute_async_script("""
        const done = arguments[arguments.length - 1];
        browser.storage.local.get(['pendingAutoplay']).then((data) => {
            done(data.pendingAutoplay);
        });
    """)
    assert_bookmark_jump_did_not_autoplay(pending_autoplay)
    assert_highlighted_block(_read_highlighted_sentence(driver), block_two_text)
    start_index = driver.execute_async_script("""
        const done = arguments[arguments.length - 1];
        browser.storage.local.get(['pendingStartIndex']).then((data) => {
            done(data.pendingStartIndex);
        });
    """)
    if start_index != saved_block:
        raise RuntimeError(
            "Bookmark go-to did not seek saved block: " +
            json.dumps({"startIndex": start_index, "savedBlock": saved_block}))
    _set_firefox_autoplay_reader(driver, False)
    return restored


def _resume_then_start_over(
        driver, epub_path, progress_key, prior_chapter, backend, saved_block,
        block_zero_text, block_two_text):
    _reopen_acceptance_epub(driver, epub_path)
    WebDriverWait(driver, 60).until(
        lambda d: d.execute_script(
            "return document.getElementById('resumeBanner')?.hidden === false;"))
    assert_resume_banner_visible(driver.execute_script(
        "return document.getElementById('resumeBanner')?.hidden === true;"))
    progress_at_banner = _read_document_progress_record(driver, progress_key)
    if not progress_at_banner or progress_at_banner.get("blockIndex") != saved_block:
        raise RuntimeError(
            "Resume banner without durable Third Chapter block progress: " +
            json.dumps(progress_at_banner))

    # Reopen loads the saved chapter at block 0 while the banner is up. Capture
    # that preview revision so Resume cannot pass on the earlier bookmark jump.
    preview = _wait_for_epub_chapter(
        driver, "Third Chapter", prior_chapter["revision"],
        prior_chapter["audioUrl"], prior_chapter["audioSha256"], backend=backend)
    assert_highlighted_block(_read_highlighted_sentence(driver), block_zero_text)
    preview_start = driver.execute_async_script("""
        const done = arguments[arguments.length - 1];
        browser.storage.local.get(['pendingStartIndex']).then((data) => {
            done(data.pendingStartIndex);
        });
    """)
    if preview_start != 0:
        raise RuntimeError(
            "Resume preview must start at block 0: " +
            json.dumps({"previewStart": preview_start}))

    driver.find_element(By.ID, "resumeReading").click()
    resumed = _wait_for_epub_chapter(
        driver, "Third Chapter", preview["revision"], preview["audioUrl"],
        preview["audioSha256"], backend=backend)
    if (resumed.get("title") != "Third Chapter" or
            not (resumed.get("revision") > preview["revision"])):
        raise RuntimeError(
            "Resume did not publish a newer Third Chapter reload: " +
            json.dumps({
                "resumed": resumed, "previewRevision": preview.get("revision"),
            }))
    assert_highlighted_block(_read_highlighted_sentence(driver), block_two_text)
    resume_start = driver.execute_async_script("""
        const done = arguments[arguments.length - 1];
        browser.storage.local.get(['pendingStartIndex']).then((data) => {
            done(data.pendingStartIndex);
        });
    """)
    if resume_start != saved_block:
        raise RuntimeError(
            "Resume did not seek saved block: " +
            json.dumps({"resumeStart": resume_start, "savedBlock": saved_block}))
    if not driver.execute_script("""
        const audio = document.getElementById('playerFrame')
            ?.contentDocument?.getElementById('audio');
        return Boolean(audio?.paused);
    """):
        raise RuntimeError("Resume must keep playback paused until Play")

    _reopen_acceptance_epub(driver, epub_path)
    WebDriverWait(driver, 60).until(
        lambda d: d.execute_script(
            "return document.getElementById('resumeBanner')?.hidden === false;"))
    driver.find_element(By.ID, "startOverReading").click()
    WebDriverWait(driver, 15).until(
        lambda d: d.execute_script(
            "return document.getElementById('resumeBanner')?.hidden !== false;"))
    first_after_clear = _wait_for_epub_chapter(
        driver, "First Chapter", resumed["revision"], resumed["audioUrl"],
        resumed["audioSha256"], backend=backend)
    if first_after_clear.get("title") != "First Chapter":
        raise RuntimeError(
            "Start over did not return to First Chapter: " +
            json.dumps(first_after_clear))
    assert_progress_cleared_or_first_chapter(
        _wait_for_progress_cleared_or_first(driver, progress_key), "first.xhtml")
    return resumed


def accept_reader_progress_and_bookmarks(
        driver, epub_path, third, prior_revision, backend):
    """#196 LockManager, nonzero bookmark seek, fencing, Resume, Start over."""
    # Nested helpers keep CodeFactor method complexity under the gate.
    saved_block = 1
    stale_block = 2
    block_zero_text = READER_ACCEPTANCE_THIRD_BLOCKS[0]
    block_two_text = READER_ACCEPTANCE_THIRD_BLOCKS[saved_block]
    document_id = "sha256:" + hashlib.sha256(
        Path(epub_path).read_bytes()).hexdigest()
    progress_key = "readerProgress:" + document_id
    bookmarks_key = "readerBookmarks:" + document_id
    locks_available = driver.execute_script(
        "return typeof navigator.locks !== 'undefined' && "
        "typeof navigator.locks.request === 'function';")
    assert_lock_manager_available(locks_available)

    pending = third.get("pendingContent")
    if not isinstance(pending, list) or len(pending) < 3:
        raise RuntimeError(
            "Third Chapter fixture must expose multiple blocks: " +
            json.dumps(pending))
    if (not isinstance(prior_revision, int) or
            prior_revision >= third["revision"]):
        raise RuntimeError(
            "prior_revision must be a prior chapter reload revision: " +
            json.dumps({
                "priorRevision": prior_revision,
                "thirdRevision": third.get("revision"),
            }))

    WebDriverWait(driver, 60).until(
        lambda d: d.find_element(By.ID, "addBookmark").is_enabled())
    _seek_third_block_and_wait(
        driver, progress_key, saved_block, block_two_text)
    _assert_stale_progress_fenced(
        driver, progress_key, bookmarks_key, document_id, prior_revision,
        saved_block, stale_block)
    _add_bookmark_at_saved_block(
        driver, bookmarks_key, document_id, saved_block)

    _click_toc_chapter(driver, "Second Chapter")
    after_leave = _wait_for_epub_chapter(
        driver, "Second Chapter", third["revision"], third["audioUrl"],
        third["audioSha256"], backend=backend)
    restored = _bookmark_go_suppress_autoplay(
        driver, after_leave, backend, saved_block, block_two_text)

    driver.find_element(By.CSS_SELECTOR, "#bookmarkList .bookmark-remove").click()
    WebDriverWait(driver, 15).until(
        lambda d: len(d.find_elements(By.CSS_SELECTOR, "#bookmarkList li")) == 0)
    _wait_for_progress_record(
        driver, progress_key, saved_block, href_needle="third.xhtml")
    _resume_then_start_over(
        driver, epub_path, progress_key, restored, backend, saved_block,
        block_zero_text, block_two_text)

    return build_progress_acceptance_report(
        locks_available=True,
        bookmark_added=True,
        bookmark_block_index=saved_block,
        bookmark_go_restored_chapter="Third Chapter",
        bookmark_go_restored_block=saved_block,
        bookmark_go_suppressed_autoplay=True,
        bookmark_removed=True,
        stale_progress_fenced=True,
        resume_banner_after_reopen=True,
        resume_restored_chapter="Third Chapter",
        resume_restored_block=saved_block,
        resume_paused=True,
        progress_cleared_from_storage=True,
        resume_cleared=True,
    )


def accept_real_epub_reader(driver, origin, backend):
    """Real Firefox file picker → EPUB.js → chapter nav → overlay → offline WAV."""
    require_epub_backend(backend)
    _open_firefox_reader_for_backend(driver, origin, backend)
    with tempfile.TemporaryDirectory(prefix="kokoro-firefox-epub-") as tmp:
        epub_path = Path(tmp) / "offline-reader-acceptance.epub"
        txt_path = Path(tmp) / "acceptance.txt"
        build_reader_acceptance_epub(epub_path)
        txt_path.write_text(
            READER_ACCEPTANCE_SPEECH["acceptance.txt"], encoding="utf-8")

        driver.find_element(By.ID, "fileInput").send_keys(str(epub_path))
        first = _wait_for_epub_chapter(
            driver, "First Chapter", backend=backend)
        _assert_epub_chapter_nav(driver, first, "First Chapter")

        _click_toc_chapter(driver, "First Section")
        first_section = _wait_for_epub_chapter(
            driver, "First Section", first["revision"], first["audioUrl"],
            first["audioSha256"], backend=backend)
        _assert_epub_chapter_nav(
            driver, first_section, "First Section",
            previous_audio_url=first["audioUrl"],
            previous_audio_sha256=first["audioSha256"])

        driver.find_element(By.ID, "nextChapter").click()
        second = _wait_for_epub_chapter(
            driver, "Second Chapter", first_section["revision"],
            first_section["audioUrl"], first_section["audioSha256"],
            backend=backend)
        _assert_epub_chapter_nav(
            driver, second, "Second Chapter",
            previous_audio_url=first_section["audioUrl"],
            previous_audio_sha256=first_section["audioSha256"])

        driver.find_element(By.ID, "nextChapter").click()
        third = _wait_for_epub_chapter(
            driver, "Third Chapter", second["revision"], second["audioUrl"],
            second["audioSha256"], backend=backend)
        _assert_epub_chapter_nav(
            driver, third, "Third Chapter",
            previous_audio_url=second["audioUrl"],
            previous_audio_sha256=second["audioSha256"])
        if (third.get("audioUrl") == first.get("audioUrl") or
                third.get("audioSha256") == first.get("audioSha256") or
                third.get("audioUrl") == first_section.get("audioUrl") or
                third.get("audioSha256") == first_section.get("audioSha256")):
            raise RuntimeError(
                "EPUB third-chapter audio collided with earlier chapter: " +
                json.dumps({
                    "firstAudioUrl": first.get("audioUrl"),
                    "firstSectionAudioUrl": first_section.get("audioUrl"),
                    "thirdAudioUrl": third.get("audioUrl"),
                    "firstAudioSha256": first.get("audioSha256"),
                    "firstSectionAudioSha256": first_section.get("audioSha256"),
                    "thirdAudioSha256": third.get("audioSha256"),
                }))

        progress_acceptance = accept_reader_progress_and_bookmarks(
            driver, epub_path, third, second["revision"], backend)

        driver.find_element(By.ID, "openAnotherDocument").click()
        driver.find_element(By.ID, "fileInput").send_keys(str(txt_path))
        plain_text = _wait_for_epub_chapter(
            driver, "acceptance.txt", third["revision"], third["audioUrl"],
            third["audioSha256"], backend=backend)
        _assert_epub_chapter_nav(
            driver, plain_text, "acceptance.txt",
            previous_audio_url=third["audioUrl"],
            previous_audio_sha256=third["audioSha256"],
            require_single_entry=True)

    _assert_reader_backend_unchanged(driver, backend)
    assert_distinct_chapter_audio_hashes(
        first["audioSha256"], first_section["audioSha256"],
        second["audioSha256"], third["audioSha256"],
        plain_text["audioSha256"])
    return {
        "success": True, "browser": "Firefox", "backend": backend,
        "epubFileSelectedThroughUi": True, "chapterCount": 4,
        "first": {"title": first["title"], "revision": first["revision"],
                  "audioBytes": first["bytes"],
                  "audioSha256": first["audioSha256"],
                  "speech": first["expectedSpeech"]},
        "firstSection": {"title": first_section["title"],
                         "revision": first_section["revision"],
                         "audioBytes": first_section["bytes"],
                         "audioSha256": first_section["audioSha256"],
                         "speech": first_section["expectedSpeech"]},
        "second": {"title": second["title"], "revision": second["revision"],
                   "audioBytes": second["bytes"],
                   "audioSha256": second["audioSha256"],
                   "speech": second["expectedSpeech"]},
        "third": {"title": third["title"], "revision": third["revision"],
                  "audioBytes": third["bytes"],
                  "audioSha256": third["audioSha256"],
                  "speech": third["expectedSpeech"]},
        "txtReplacement": {"title": plain_text["title"],
                           "revision": plain_text["revision"],
                           "audioBytes": plain_text["bytes"],
                           "audioSha256": plain_text["audioSha256"],
                           "speech": plain_text["expectedSpeech"]},
        "local24kHzWav": True, "differentAudioPerChapter": True,
        "offline": True, "noServerFallback": True, "autoplayDisabled": True,
        "userBackendUnchanged": True,
        "progressAcceptance": progress_acceptance,
    }


def run_offline_epub_reader_acceptance(driver, origin, result, backend):
    """Opt-in EPUB/TXT reader stage for onnx or mediapipe; restores manager UI."""
    result["stage"] = "offline-real-epub-chapters-and-txt-reader"
    report = accept_real_epub_reader(driver, origin, backend)
    # Removal still uses the model-manager UI on benchmark.html.
    _return_to_benchmark_for_model_remove(driver, origin, backend)
    return report


def _set_firefox_network_offline(driver, offline):
    """Force Firefox offline/online via chrome-privileged Services.io."""
    driver.set_context("chrome")
    try:
        return driver.execute_script("""
            Services.io.manageOfflineStatus = false;
            Services.io.offline = arguments[0];
            return Services.io.offline;
        """, bool(offline))
    finally:
        driver.set_context("content")


def _start_article_selection_fixture_server(html):
    """Loopback HTTP fixture for Readability + floating-mic acceptance."""
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path.split("?", 1)[0] in ("/", "/article.html"):
                body = html.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_error(404)

        def log_message(self, *args):
            return

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    port = server.server_address[1]
    return server, f"http://127.0.0.1:{port}/article.html"


def _extension_async(driver, script, *args):
    """Run an async browser.* script while the driver is on an extension page."""
    return driver.execute_async_script(script, *args)


def _on_extension_page(driver, origin, script, *args):
    """Open benchmark.html briefly so browser.* APIs are available, then restore."""
    fixture_handle = driver.current_window_handle
    handles_before = set(driver.window_handles)
    driver.switch_to.new_window("tab")
    new_handles = set(driver.window_handles) - handles_before
    ext_handle = next(iter(new_handles))
    try:
        driver.get(origin + "/benchmark.html")
        WebDriverWait(driver, 30).until(
            lambda d: d.execute_script("return Boolean(window.KokoroBenchmark)"))
        return _extension_async(driver, script, *args)
    finally:
        driver.close()
        driver.switch_to.window(fixture_handle)


# Firefox match patterns cannot include ports, so tabs.query({url: exactUrl})
# with http://127.0.0.1:PORT/... finds nothing. Resolve via host patterns.
_ARTICLE_FIND_FIXTURE_TAB_JS = """
async function findArticleFixtureTab(fixtureUrl) {
    const target = String(fixtureUrl || '').split('#')[0];
    const patterns = ['http://127.0.0.1/*', 'http://localhost/*'];
    let tabs = await browser.tabs.query({ url: patterns });
    let tab = tabs.find(entry => (entry.url || '').split('#')[0] === target);
    if (!tab) {
        tabs = await browser.tabs.query({});
        tab = tabs.find(entry => (entry.url || '').split('#')[0] === target);
    }
    if (!tab) {
        throw Error(
            'Fixture tab not found for ' + target + '; seen=' +
            JSON.stringify(tabs.map(entry => entry.url || null)));
    }
    return tab;
}
"""


def _seed_article_selection_storage(driver, origin, backend):
    storage = article_selection_storage_config(backend)
    seeded = _on_extension_page(driver, origin, """
        const [stored, done] = arguments;
        (async () => {
            await browser.storage.sync.set(stored);
            await browser.storage.local.remove([
                'pendingText', 'pendingContent', 'pendingVoice', 'pendingTitle',
                'pendingTtsBackend', 'pendingApiUrl', 'pendingAutoplay',
            ]);
            done({ success: true });
        })().catch(e => done({ success: false, error: String(e) }));
    """, storage)
    if not seeded.get("success"):
        raise RuntimeError(
            "Cannot seed Firefox article/selection storage: " + str(seeded))


def _ensure_article_content_script(driver, origin, fixture_url):
    ensured = _on_extension_page(driver, origin, _ARTICLE_FIND_FIXTURE_TAB_JS + """
        const [fixtureUrl, done] = arguments;
        (async () => {
            const tab = await findArticleFixtureTab(fixtureUrl);
            const tabId = tab.id;
            try {
                await browser.tabs.sendMessage(tabId, { action: 'PING' });
            } catch {
                await browser.scripting.executeScript({
                    target: { tabId },
                    files: [
                        'browser-polyfill.min.js', 'readability.js',
                        'overlay-position.js', 'content.js',
                    ],
                });
                await new Promise(r => setTimeout(r, 150));
                await browser.tabs.sendMessage(tabId, { action: 'PING' });
            }
            await browser.tabs.update(tabId, { active: true });
            done({ success: true, tabId });
        })().catch(e => done({ success: false, error: String(e) }));
    """, fixture_url)
    if not ensured.get("success"):
        raise RuntimeError(
            "Cannot ensure Firefox content script on fixture: " + str(ensured))
    return ensured["tabId"]


# Overlay iframe WAV probe kept as one string so CodeFactor scores the
# Python poll loop, not the embedded Chromium-parity JS.
_ARTICLE_OVERLAY_WAV_SCRIPT = """
const [storedState, excludeSha, done] = arguments;
(async () => {
    const audio = document.getElementById('audio');
    const status = document.getElementById('status');
    const spinner = document.getElementById('loadingSpinner');
    const audioUrl = audio?.src;
    if (!audioUrl?.startsWith('blob:') ||
        spinner?.style.display !== 'none' ||
        status?.textContent === 'Error playing audio.' ||
        navigator.onLine !== false) {
        done(null);
        return;
    }
    let response;
    let bytes;
    try {
        response = await fetch(audioUrl);
        if (!response.ok) { done(null); return; }
        bytes = new Uint8Array(await response.arrayBuffer());
    } catch {
        done(null);
        return;
    }
    if (audio.src !== audioUrl ||
        document.getElementById('loadingSpinner')?.style.display !== 'none') {
        done(null);
        return;
    }
    const tag = (offset, count) => String.fromCharCode(
        ...bytes.subarray(offset, offset + count));
    const header = bytes.byteLength >= 44
        ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : null;
    const audioBytes = header?.getUint32(40, true) ?? 0;
    if (tag(0, 4) !== 'RIFF' || tag(8, 4) !== 'WAVE' ||
        header?.getUint32(24, true) !== 24000 ||
        audioBytes < 2 ||
        bytes.length !== 44 + audioBytes) {
        throw Error(
            'Firefox article/selection overlay WAV mismatch: ' +
            JSON.stringify({
                length: bytes.length, riff: tag(0, 4), wave: tag(8, 4),
                rate: header?.getUint32(24, true) ?? null, audioBytes,
            }));
    }
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const audioSha256 = [...new Uint8Array(digest)]
        .map(b => b.toString(16).padStart(2, '0')).join('');
    if (excludeSha && audioSha256 === excludeSha) {
        done(null);
        return;
    }
    done({
        audioBytes, audioSha256,
        backend: storedState.pendingTtsBackend,
        serverUrl: storedState.pendingApiUrl,
        pendingText: storedState.pendingText || '',
        blockCount: Array.isArray(storedState.pendingContent)
            ? storedState.pendingContent.length : 0,
        autoplay: storedState.pendingAutoplay === true,
        offline: navigator.onLine === false,
    });
})().catch(e => done({ error: String(e) }));
"""


def _article_pending_includes_speech(stored, expected_speech):
    blocks = stored.get("pendingContent")
    return isinstance(blocks, list) and any(
        isinstance(block, dict) and
        isinstance(block.get("content"), str) and
        expected_speech in block["content"]
        for block in blocks)


def _read_article_pending_storage(driver, origin):
    stored = _on_extension_page(driver, origin, """
        const done = arguments[arguments.length - 1];
        browser.storage.local.get([
            'pendingText', 'pendingContent', 'pendingTtsBackend',
            'pendingApiUrl', 'pendingAutoplay',
        ]).then(done, e => done({ error: String(e) }));
    """)
    if stored.get("error"):
        raise RuntimeError(stored["error"])
    return stored


def _read_article_overlay_frame_wav(driver, stored, exclude_audio_sha256):
    frames = driver.find_elements(
        By.CSS_SELECTOR, "#kokoro-overlay-container iframe")
    if not frames:
        return None
    driver.switch_to.frame(frames[0])
    try:
        snapshot = driver.execute_async_script(
            _ARTICLE_OVERLAY_WAV_SCRIPT, stored, exclude_audio_sha256)
    finally:
        driver.switch_to.default_content()
    if snapshot and snapshot.get("error"):
        raise RuntimeError(snapshot["error"])
    return snapshot


def _poll_article_overlay_once(driver, origin, expected_speech, mode,
                               exclude_audio_sha256):
    stored = _read_article_pending_storage(driver, origin)
    if not _article_pending_includes_speech(stored, expected_speech):
        return None
    host_mode = driver.execute_script("""
        return document.getElementById('kokoro-overlay-container')
            ?.dataset.mode || null;
    """)
    if mode and host_mode != mode:
        return None
    snapshot = _read_article_overlay_frame_wav(
        driver, stored, exclude_audio_sha256)
    if not snapshot:
        return None
    return {"speech": expected_speech, "mode": host_mode, **snapshot}


def _wait_article_overlay_wav(driver, origin, expected_speech, mode,
                              exclude_audio_sha256=None, timeout=180):
    """Poll extension storage + overlay iframe for a valid offline 24 kHz WAV."""
    deadline = time.time() + timeout
    last_error = None
    while time.time() < deadline:
        try:
            snapshot = _poll_article_overlay_once(
                driver, origin, expected_speech, mode, exclude_audio_sha256)
            if snapshot:
                return snapshot
        except Exception as exc:
            if "WAV mismatch" in str(exc):
                raise
            last_error = exc
        time.sleep(0.1)
    raise RuntimeError(
        "Timed out waiting for Firefox article/selection overlay WAV for " +
        expected_speech +
        ((": " + str(last_error)) if last_error else ""))


def _accept_firefox_floating_mic(driver, origin, fixture_url, backend, speech):
    driver.execute_script("""
        const el = document.getElementById('selection-sentence');
        const range = document.createRange();
        range.selectNodeContents(el);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    """)
    WebDriverWait(driver, 15).until(
        lambda d: d.find_element(By.ID, "kokoro-float-btn").is_displayed())
    driver.find_element(By.ID, "kokoro-float-btn").click()
    selection_snap = _wait_article_overlay_wav(
        driver, origin, speech["selection"], "popup")
    if (selection_snap.get("backend") != backend or
            (selection_snap.get("serverUrl") not in (None, ""))):
        raise RuntimeError(
            "Selection overlay left local backend: " + json.dumps(selection_snap))
    removed = _on_extension_page(driver, origin, _ARTICLE_FIND_FIXTURE_TAB_JS + """
        const [fixtureUrl, done] = arguments;
        (async () => {
            const tab = await findArticleFixtureTab(fixtureUrl);
            const tabId = tab.id;
            await browser.tabs.sendMessage(tabId, { action: 'REMOVE_PLAYER' })
                .catch(() => {});
            await browser.storage.local.remove([
                'pendingText', 'pendingContent', 'pendingVoice', 'pendingTitle',
                'pendingTtsBackend', 'pendingApiUrl', 'pendingAutoplay',
            ]);
            await browser.tabs.update(tabId, { active: true });
            done({ success: true });
        })().catch(e => done({ success: false, error: String(e) }));
    """, fixture_url)
    if not removed.get("success"):
        raise RuntimeError(
            "Cannot clear Firefox selection player: " + str(removed))
    WebDriverWait(driver, 15).until(
        lambda d: d.execute_script(
            "return !document.getElementById('kokoro-overlay-container')"))
    return selection_snap


def _probe_firefox_parse_article(driver, origin, fixture_url, speech):
    probed = _on_extension_page(driver, origin, _ARTICLE_FIND_FIXTURE_TAB_JS + """
        const [fixtureUrl, done] = arguments;
        (async () => {
            const tab = await findArticleFixtureTab(fixtureUrl);
            const parsed = await browser.tabs.sendMessage(
                tab.id, { action: 'PARSE_ARTICLE' });
            if (!parsed?.text || !Array.isArray(parsed.content)) {
                throw Error('PARSE_ARTICLE failed: ' + JSON.stringify(parsed));
            }
            done({
                success: true,
                text: parsed.text,
                blockCount: parsed.content.length,
            });
        })().catch(e => done({ success: false, error: String(e) }));
    """, fixture_url)
    if not probed.get("success"):
        raise RuntimeError("Firefox PARSE_ARTICLE probe failed: " + str(probed))
    if (speech["articleFirst"] not in probed["text"] or
            speech["articleSecond"] not in probed["text"]):
        raise RuntimeError(
            "Article extract missed fixture paragraphs: " + json.dumps(probed))
    return probed


def _native_x11_python():
    """Prefer clean host Python for ctypes X11 — not the Selenium venv."""
    configured = (os.environ.get("KOKORO_NATIVE_PYTHON") or "").strip()
    if configured and Path(configured).is_file():
        return configured
    return sys.executable


def _send_native_read_article_alt_a():
    """Real X11 Alt+A — Selenium keys do not reach browser.commands.onCommand.

    Run native-firefox-keys.py in a **separate** process with
    KOKORO_NATIVE_PYTHON (fallback: sys.executable) + fixed argv. In-process
    ctypes X11 alongside Selenium/Firefox on the same DISPLAY aborted CI with
    munmap_chunk; Selenium-venv Python also aborted the child. Chromium uses
    the same env via Node execFileSync. Child focuses Firefox/Navigator then
    plays Alt+A.
    """
    helper = Path(__file__).resolve().parent / "native-firefox-keys.py"
    argv = [_native_x11_python(), str(helper), "Alt_L", "a"]
    try:
        completed = subprocess.run(
            argv, check=True, capture_output=True, text=True, timeout=15)
        native_alt_a = json.loads(completed.stdout.strip())
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError) as exc:
        detail = ""
        if isinstance(exc, subprocess.CalledProcessError) and exc.stderr:
            detail = ": " + exc.stderr.strip()[:400]
        raise RuntimeError(
            "Cannot send native Alt+A for Firefox read-article: " +
            str(exc) + detail)
    if (native_alt_a.get("x11XTest") is not True or
            native_alt_a.get("nativeKeys") != "Alt_L a"):
        raise RuntimeError(
            "Native X11 input did not confirm Alt+A: " + json.dumps(native_alt_a))
    return native_alt_a


def _prepare_firefox_read_article(driver, origin, fixture_url):
    WebDriverWait(driver, 15).until(
        lambda d: d.execute_script(
            "return !document.getElementById('kokoro-overlay-container')"))
    prepared = _on_extension_page(driver, origin, _ARTICLE_FIND_FIXTURE_TAB_JS + """
        const [fixtureUrl, done] = arguments;
        (async () => {
            const tab = await findArticleFixtureTab(fixtureUrl);
            const tabId = tab.id;
            let playerActive = false;
            try {
                const response = await browser.tabs.sendMessage(tabId, {
                    action: 'CHECK_PLAYER_ACTIVE',
                });
                playerActive = Boolean(response?.active);
            } catch {
                playerActive = false;
            }
            if (playerActive) {
                throw Error('Selection player still active before native Alt+A');
            }
            await browser.storage.local.remove([
                'pendingText', 'pendingContent', 'pendingVoice', 'pendingTitle',
                'pendingTtsBackend', 'pendingApiUrl', 'pendingAutoplay',
            ]);
            await browser.tabs.update(tabId, { active: true });
            const commands = await browser.commands.getAll();
            const bindings = commands.map(entry => ({
                name: entry.name, shortcut: entry.shortcut || '',
            }));
            const readArticle = bindings.find(entry => entry.name === 'read-article');
            done({
                success: true,
                bindings,
                shortcut: readArticle?.shortcut || '',
            });
        })().catch(e => done({ success: false, error: String(e) }));
    """, fixture_url)
    if not prepared.get("success"):
        raise RuntimeError(
            "Cannot prepare Firefox read-article: " + str(prepared))
    if not prepared.get("shortcut"):
        raise RuntimeError(
            "read-article command has no registered shortcut: " +
            json.dumps(prepared.get("bindings")))
    return prepared


def _wait_firefox_read_article_armed(driver, origin, backend, article_first):
    deadline = time.time() + 20
    while time.time() < deadline:
        armed = _on_extension_page(driver, origin, """
            const done = arguments[arguments.length - 1];
            browser.storage.local.get([
                'pendingText', 'pendingContent', 'pendingTtsBackend',
            ]).then(done, e => done({ error: String(e) }));
        """)
        if (isinstance(armed.get("pendingText"), str) and
                article_first in armed["pendingText"] and
                armed.get("pendingTtsBackend") == backend):
            return armed
        time.sleep(0.1)
    return None


def _assert_firefox_article_overlay_snap(article_snap, backend, speech):
    if (article_snap.get("backend") != backend or
            (article_snap.get("serverUrl") not in (None, ""))):
        raise RuntimeError(
            "Article overlay left local backend: " + json.dumps(article_snap))
    pending = article_snap.get("pendingText", "")
    if (speech["articleFirst"] not in pending or
            speech["articleSecond"] not in pending):
        raise RuntimeError(
            "read-article command did not store extracted article text: " +
            json.dumps({
                "pendingText": article_snap.get("pendingText"),
                "blockCount": article_snap.get("blockCount"),
            }))
    if article_snap.get("blockCount", 0) < 1:
        raise RuntimeError("read-article command stored empty pendingContent")


def _accept_firefox_read_article_command(
        driver, origin, fixture_url, backend, speech, exclude_audio_sha256=None):
    prepared = _prepare_firefox_read_article(driver, origin, fixture_url)
    driver.find_element(By.TAG_NAME, "body").click()
    time.sleep(0.3)
    native_alt_a = _send_native_read_article_alt_a()
    armed = _wait_firefox_read_article_armed(
        driver, origin, backend, speech["articleFirst"])
    if not armed:
        leftover = _on_extension_page(driver, origin, """
            const done = arguments[arguments.length - 1];
            browser.storage.local.get([
                'pendingText', 'pendingContent', 'pendingTtsBackend',
            ]).then(done, e => done({ error: String(e) }));
        """)
        raise RuntimeError(
            "Native Alt+A did not arm Firefox read-article storage: " +
            json.dumps({
                "nativeAltA": native_alt_a,
                "shortcut": prepared.get("shortcut"),
                "storageAfter": leftover,
            }))
    article_snap = _wait_article_overlay_wav(
        driver, origin, speech["articleFirst"], "full",
        exclude_audio_sha256=exclude_audio_sha256)
    _assert_firefox_article_overlay_snap(article_snap, backend, speech)
    return {
        "articleSnap": article_snap,
        "shortcut": prepared["shortcut"],
        "nativeAltA": native_alt_a,
    }


def accept_real_article_and_selection(driver, origin, backend):
    """Real webpage selection + Alt+A read-article against a loopback fixture."""
    require_article_selection_backend(backend)
    fixture = load_article_selection_fixture()
    html = fixture["html"]
    speech = fixture["speech"]
    server, fixture_url = _start_article_selection_fixture_server(html)
    try:
        _seed_article_selection_storage(driver, origin, backend)
        # Services.io.offline blocks loopback; briefly go online for page.goto.
        _set_firefox_network_offline(driver, False)
        driver.get(fixture_url)
        WebDriverWait(driver, 30).until(
            lambda d: d.execute_script(
                "return Boolean(document.getElementById('selection-sentence') && "
                "document.getElementById('article-first'))"))
        _ensure_article_content_script(driver, origin, fixture_url)
        offline = _set_firefox_network_offline(driver, True)
        if not offline or driver.execute_script("return navigator.onLine !== false"):
            raise RuntimeError(
                "Firefox did not re-enter offline mode before article/selection TTS")

        selection_snap = _accept_firefox_floating_mic(
            driver, origin, fixture_url, backend, speech)
        article_extract = _probe_firefox_parse_article(
            driver, origin, fixture_url, speech)
        article_path = _accept_firefox_read_article_command(
            driver, origin, fixture_url, backend, speech,
            exclude_audio_sha256=selection_snap.get("audioSha256"))
        article_snap = article_path["articleSnap"]
        assert_distinct_article_selection_audio_hashes(
            selection_snap["audioSha256"], article_snap["audioSha256"])

        _on_extension_page(driver, origin, _ARTICLE_FIND_FIXTURE_TAB_JS + """
            const [fixtureUrl, done] = arguments;
            (async () => {
                try {
                    const tab = await findArticleFixtureTab(fixtureUrl);
                    await browser.tabs.sendMessage(
                        tab.id, { action: 'REMOVE_PLAYER' }).catch(() => {});
                } catch {
                    /* fixture may already be gone during teardown */
                }
                done({ success: true });
            })().catch(e => done({ success: false, error: String(e) }));
        """, fixture_url)

        return {
            "success": True,
            "browser": "Firefox",
            "backend": backend,
            "fixtureUrl": fixture_url,
            "selection": {
                "path": "floating-mic",
                "mode": selection_snap.get("mode"),
                "speech": speech["selection"],
                "audioBytes": selection_snap.get("audioBytes"),
                "audioSha256": selection_snap.get("audioSha256"),
            },
            "article": {
                "path": "read-article-command-native-x11",
                "shortcut": article_path["shortcut"],
                "nativeKeys": article_path["nativeAltA"].get("nativeKeys"),
                "mode": article_snap.get("mode"),
                "speech": speech["articleFirst"],
                "extractedTextIncludesBothParagraphs": True,
                "parseArticleProbeBlockCount": article_extract["blockCount"],
                "blockCount": article_snap.get("blockCount"),
                "audioBytes": article_snap.get("audioBytes"),
                "audioSha256": article_snap.get("audioSha256"),
            },
            "local24kHzWav": True,
            "differentAudioPerPath": True,
            "offline": True,
            "noServerFallback": True,
            "userBackendUnchanged": True,
        }
    finally:
        # Best-effort fixture teardown; do not mask the acceptance error.
        with contextlib.suppress(OSError, RuntimeError):
            server.shutdown()
        with contextlib.suppress(OSError, RuntimeError):
            server.server_close()


def run_offline_article_selection_acceptance(driver, origin, result, backend):
    """Opt-in article/selection stage for Firefox ONNX origin; restores manager UI."""
    result["stage"] = "offline-real-article-and-selection"
    report = accept_real_article_and_selection(driver, origin, backend)
    _return_to_benchmark_for_model_remove(driver, origin, backend)
    return report


def _wait_firefox_long_form_overlay_ready(driver, index, timeout_s=180):
    WebDriverWait(driver, timeout_s).until(lambda d: d.execute_script("""
        const [idx, count] = arguments;
        const spans = document.querySelectorAll('.sentence');
        return spans.length >= count &&
            spans[idx]?.classList.contains('highlight') &&
            document.getElementById('audio')?.src.startsWith('blob:') &&
            document.getElementById('loadingSpinner')?.style.display === 'none' &&
            typeof window.__kokoroAudioManagerStats === 'function';
    """, index, LONG_FORM_SENTENCE_COUNT))


def _read_firefox_long_form_stats(driver):
    return driver.execute_script("return window.__kokoroAudioManagerStats();")


def _read_firefox_long_form_heap(driver):
    return driver.execute_script("""
        const mem = performance.memory;
        return mem && Number.isFinite(mem.usedJSHeapSize)
            ? mem.usedJSHeapSize : null;
    """)


def _read_firefox_long_form_wav_meta(driver):
    # Fetch WAV in-page; decode PCM16 via shared Node helper (Jest + Chromium).
    meta = driver.execute_async_script("""
        const done = arguments[arguments.length - 1];
        (async () => {
            const audio = document.getElementById('audio');
            const bytes = new Uint8Array(await (await fetch(audio.src)).arrayBuffer());
            const digest = await crypto.subtle.digest('SHA-256', bytes);
            const audioSha256 = [...new Uint8Array(digest)]
                .map(b => b.toString(16).padStart(2, '0')).join('');
            let binary = '';
            const chunk = 0x8000;
            for (let i = 0; i < bytes.length; i += chunk) {
                binary += String.fromCharCode.apply(
                    null, bytes.subarray(i, i + chunk));
            }
            done({
                wavBase64: btoa(binary),
                audioSha256,
                paused: audio.paused,
                offline: navigator.onLine === false,
            });
        })().catch(e => done({ error: String(e) }));
    """)
    if meta.get("error"):
        raise RuntimeError("Firefox long-form WAV read failed: " + str(meta))
    metrics = decode_long_form_wav_pcm16_metrics(meta["wavBase64"])
    return {
        "audioBytes": metrics["audioBytes"],
        "sampleRateHz": metrics["sampleRateHz"],
        "rms": metrics["rms"],
        "durationSec": metrics["durationSec"],
        "audioSha256": meta["audioSha256"],
        "paused": meta["paused"],
        "offline": meta["offline"],
    }


def _seed_firefox_long_form_overlay(driver, origin, storage):
    seeded = _on_extension_page(driver, origin, """
        const [cfg, done] = arguments;
        browser.storage.local.set(cfg).then(
            () => done({ success: true }),
            e => done({ success: false, error: String(e) }));
    """, storage)
    if not seeded.get("success"):
        raise RuntimeError(
            "Cannot seed Firefox long-form overlay: " + str(seeded))
    _open_firefox_player(driver, origin, storage)
    _wait_firefox_long_form_overlay_ready(
        driver, 0, timeout_s=240)


def _walk_firefox_long_form_sentences(driver, visit_indexes):
    max_cache = 0
    max_urls = 0
    samples = []
    for index in visit_indexes:
        if index > 0:
            driver.execute_script("""
                document.querySelectorAll('.sentence')[arguments[0]].click();
            """, index)
            _wait_firefox_long_form_overlay_ready(driver, index)
        time.sleep(0.25)
        stats = _read_firefox_long_form_stats(driver)
        assert_bounded_audio_manager_stats(stats)
        max_cache = max(max_cache, stats["cacheSize"])
        max_urls = max(max_urls, stats["objectUrlCount"])
        if should_sample_long_form_waveform(index, visit_indexes):
            samples.append({
                "index": index,
                **_read_firefox_long_form_wav_meta(driver),
                **stats,
            })
    return {
        "maxCacheSize": max_cache,
        "maxObjectUrlCount": max_urls,
        "samples": samples,
    }


def _jump_firefox_long_form_across_windows(driver, bounds):
    last_index = LONG_FORM_SENTENCE_COUNT - 1
    driver.execute_script(
        "document.querySelectorAll('.sentence')[0].click();")
    _wait_firefox_long_form_overlay_ready(driver, 0)
    time.sleep(0.25)
    at_zero = _read_firefox_long_form_stats(driver)
    assert_bounded_audio_manager_stats(at_zero)
    assert_long_form_cache_window_near(at_zero, 0)
    zero_wav = _read_firefox_long_form_wav_meta(driver)

    driver.execute_script(
        "document.querySelectorAll('.sentence')[arguments[0]].click();",
        last_index)
    _wait_firefox_long_form_overlay_ready(driver, last_index)
    time.sleep(0.25)
    jump = _read_firefox_long_form_stats(driver)
    assert_bounded_audio_manager_stats(jump)
    assert_long_form_cache_window_near(jump, last_index)
    final_wav = _read_firefox_long_form_wav_meta(driver)
    if final_wav["audioSha256"] == zero_wav["audioSha256"]:
        raise RuntimeError(
            "Distant jump WAV hash matched index-0 hash: " +
            json.dumps({"zero": zero_wav["audioSha256"],
                        "last": final_wav["audioSha256"]}))
    if (jump["window"]["first"] == at_zero["window"]["first"] and
            jump["window"]["last"] == at_zero["window"]["last"]):
        raise RuntimeError(
            "Distant jump did not move cache window: " +
            json.dumps({"atZero": at_zero["window"], "jump": jump["window"]}))
    return {
        "maxCacheSize": max(
            bounds["maxCacheSize"], at_zero["cacheSize"], jump["cacheSize"]),
        "maxObjectUrlCount": max(
            bounds["maxObjectUrlCount"], at_zero["objectUrlCount"],
            jump["objectUrlCount"]),
        "jumpCacheSize": jump["cacheSize"],
        "returnToZeroCacheSize": at_zero["cacheSize"],
        "windowAfterReturn": at_zero["window"],
        "windowAfterJump": jump["window"],
        "zeroAudioSha256": zero_wav["audioSha256"],
        "jumpAudioSha256": final_wav["audioSha256"],
        "finalWav": final_wav,
        "samples": [
            {"index": 0, "phase": "return-before-jump",
             **zero_wav, **at_zero},
            {"index": last_index, "phase": "distant-jump",
             **final_wav, **jump},
        ],
    }


def _read_firefox_sync_tts_backend(driver, origin):
    return _on_extension_page(driver, origin, """
        const done = arguments[arguments.length - 1];
        browser.storage.sync.get({ ttsBackend: 'fastapi' }).then(
            data => done({ success: true, ttsBackend: data.ttsBackend }),
            e => done({ success: false, error: String(e) }));
    """)


def accept_firefox_long_form_memory(driver, origin, backend):
    """Walk many overlay sentences; probe proves cache/URL window stays bounded."""
    require_long_form_backend(backend)
    fixture = load_long_form_fixture(backend)
    sync_before = _read_firefox_sync_tts_backend(driver, origin)
    if not sync_before.get("success"):
        raise RuntimeError(
            "Cannot read sync ttsBackend before long-form: " + str(sync_before))
    sync_before_backend = sync_before["ttsBackend"]

    _seed_firefox_long_form_overlay(driver, origin, fixture["storage"])
    heap_before = _read_firefox_long_form_heap(driver)
    walk = _walk_firefox_long_form_sentences(driver, fixture["visits"])
    jump = _jump_firefox_long_form_across_windows(driver, walk)
    walk["samples"].extend(jump["samples"])

    heap_after = _read_firefox_long_form_heap(driver)
    heap = None
    if heap_before is not None and heap_after is not None:
        heap = assert_long_form_heap_delta(heap_before, heap_after)

    privacy = driver.execute_async_script("""
        const done = arguments[arguments.length - 1];
        browser.storage.local.get([
            'pendingTtsBackend', 'pendingApiUrl', 'apiUrl',
        ]).then(done, e => done({ error: String(e) }));
    """)
    if privacy.get("error"):
        raise RuntimeError(
            "Cannot read long-form privacy storage: " + str(privacy))
    if privacy.get("pendingTtsBackend") != backend:
        raise RuntimeError(
            "pendingTtsBackend drifted from seeded onnx session: " +
            json.dumps(privacy))
    if privacy.get("pendingApiUrl") or privacy.get("apiUrl"):
        raise RuntimeError(
            "Long-form acceptance saw a server URL: " + json.dumps(privacy))
    if jump["finalWav"].get("offline") is not True:
        raise RuntimeError("Long-form overlay was not offline at end")

    # Overlay page may not expose sync; read via extension page after walk.
    sync_after = _read_firefox_sync_tts_backend(driver, origin)
    if not sync_after.get("success"):
        raise RuntimeError(
            "Cannot read sync ttsBackend after long-form: " + str(sync_after))
    if sync_after["ttsBackend"] != sync_before_backend:
        raise RuntimeError(
            "chrome.storage.sync ttsBackend changed during long-form: " +
            json.dumps({"syncBefore": sync_before_backend,
                        "syncAfter": sync_after["ttsBackend"]}))

    return finalize_long_form_memory_acceptance_report({
        "success": True,
        "browser": "Firefox",
        "backend": backend,
        "sentenceCount": LONG_FORM_SENTENCE_COUNT,
        "visitedCount": len(fixture["visits"]),
        "maxCacheSize": jump["maxCacheSize"],
        "maxObjectUrlCount": jump["maxObjectUrlCount"],
        "jumpCacheSize": jump["jumpCacheSize"],
        "returnToZeroCacheSize": jump["returnToZeroCacheSize"],
        "windowAfterReturn": jump["windowAfterReturn"],
        "windowAfterJump": jump["windowAfterJump"],
        "zeroAudioSha256": jump["zeroAudioSha256"],
        "jumpAudioSha256": jump["jumpAudioSha256"],
        "distantJumpChangedWindow": True,
        "local24kHzWav": True,
        "offline": True,
        "noServerFallback": True,
        "acceptanceProbe": True,
        "heap": heap,
        "samples": walk["samples"],
        "syncTtsBackend": sync_after["ttsBackend"],
        "userBackendUnchanged":
            sync_after["ttsBackend"] == sync_before_backend,
    })


def run_offline_long_form_memory_acceptance(driver, origin, result, backend):
    """Opt-in long-form memory stage for Firefox onnx/mediapipe origin; restores manager UI."""
    result["stage"] = "offline-real-long-form-memory"
    report = accept_firefox_long_form_memory(driver, origin, backend)
    _return_to_benchmark_for_model_remove(driver, origin, backend)
    return report


def main():
    if os.environ.get("KOKORO_LIVE_DOWNLOAD") != "1":
        raise RuntimeError("Explicit model download opt-in is required")
    if os.environ.get("KOKORO_FIREFOX_QUOTA_ACCEPTANCE") == "1":
        run_firefox_quota_acceptance()
        return
    if os.environ.get("KOKORO_FIREFOX_PERSISTENT_RESTART") == "1":
        run_permanent_addon_restart_acceptance()
        return
    provider = os.environ.get("KOKORO_FIREFOX_PROVIDER", "onnx")
    origin_download = os.environ.get("KOKORO_FIREFOX_ORIGIN_DOWNLOAD") == "1"
    dual_comparison = os.environ.get("KOKORO_FIREFOX_DUAL_COMPARISON") == "1"
    if origin_download and provider not in ("mediapipe", "onnx"):
        raise ValueError("Official-origin Firefox acceptance requires MediaPipe CPU or ONNX q8")
    if provider not in ("onnx", "mediapipe", "dictionary", "both"):
        raise ValueError("KOKORO_FIREFOX_PROVIDER must be onnx, mediapipe, dictionary, or both")
    if dual_comparison != (provider == "both") or (dual_comparison and origin_download):
        raise ValueError("Firefox both-provider comparison requires explicit dual opt-in and verified local preload")
    output = Path("dist/runtime-acceptance/firefox.json")
    output.parent.mkdir(parents=True, exist_ok=True)
    result = {"status": "started", "browser": "Firefox MV3",
              "originDownload": origin_download, "provider": provider}
    driver = None
    server = None
    with tempfile.TemporaryDirectory(prefix="kokoro-firefox-") as tmp:
        root = Path(tmp)
        try:
            manifests = pinned_manifest(provider)
            files = {}
            if not origin_download:
                for manifest in manifests:
                    files.update(verified_assets(manifest, root))
            state = {"origin": None}
            if not origin_download:
                token = secrets.token_hex(32)
                class Server(http.server.BaseHTTPRequestHandler):
                    def do_GET(self):
                        from urllib.parse import parse_qs, urlsplit
                        parts = urlsplit(self.path)
                        origin = self.headers.get("Origin")
                        if (parse_qs(parts.query).get("token") != [token] or
                            (origin and origin != state["origin"]) or
                            state["origin"] is None or
                            self.client_address[0] != "127.0.0.1"):
                            self.send_error(403)
                            return
                        file = files.get(parts.path.removeprefix("/"))
                        if not file:
                            self.send_error(404)
                            return
                        self.send_response(200)
                        self.send_header("Access-Control-Allow-Origin", state["origin"])
                        self.send_header("Vary", "Origin")
                        self.send_header("Content-Type", "application/octet-stream")
                        self.send_header("Content-Length", str(file.stat().st_size))
                        self.end_headers()
                        with file.open("rb") as stream:
                            while block := stream.read(1024 * 1024):
                                self.wfile.write(block)
                    def log_message(self, *args):
                        return
                server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Server)
                threading.Thread(target=server.serve_forever, daemon=True).start()
            options = Options()
            options.binary_location = os.environ["FIREFOX_BINARY"]
            # Headed under Xvfb so native X11 Alt+A reaches browser.commands
            # (article/selection). Keep -headless only when no DISPLAY is set.
            if not os.environ.get("DISPLAY"):
                options.add_argument("-headless")
            options.set_preference("xpinstall.signatures.required", False)
            options.set_preference("extensions.experiments.enabled", True)
            # Without this, Alt focuses the menu bar and steals Alt+A before
            # browser.commands.onCommand (XTest reports success, storage stays empty).
            options.set_preference("ui.key.menuAccessKeyFocuses", False)
            options.set_preference("ui.key.menuAccessKey", 0)
            driver = webdriver.Firefox(options=options)
            driver.set_script_timeout(250)
            package_version = json.loads(Path("package.json").read_text(encoding="utf-8"))["version"]
            addon_path = (Path("dist/package") /
                          f"kokoro-extension-firefox-{package_version}.zip").resolve()
            if not addon_path.is_file():
                raise FileNotFoundError(f"Packaged Firefox extension not found: {addon_path}")
            addon_id = driver.install_addon(str(addon_path), temporary=True)
            driver.set_context("chrome")
            pref = driver.execute_script(
                "return Services.prefs.getStringPref('extensions.webextensions.uuids', '{}');"
            )
            driver.set_context("content")
            id_map = json.loads(pref)
            uuid = id_map.get(addon_id)
            if not uuid:
                raise RuntimeError(f"Firefox did not expose a temporary extension origin for {addon_id}; keys={list(id_map)}")
            state["origin"] = "moz-extension://" + uuid
            driver.get(state["origin"] + "/benchmark.html")
            WebDriverWait(driver, 20).until(
                lambda d: d.execute_script("return Boolean(window.KokoroBenchmark)")
            )
            dictionary_cache_acceptance = None
            dictionary_reload_acceptance = None
            dictionary_ui_acceptance = None
            origin_model_acceptance = None
            preflight = driver.execute_async_script("""
                const done=arguments[arguments.length-1];
                window.KokoroBenchmark.inspectCapabilities().then(done, e=>done({error:String(e)}));
            """)
            if not preflight.get("wasmCompilation"):
                raise RuntimeError("Firefox MV3 extension-page WASM compilation unavailable: " + str(preflight))

            # Check real pinned dictionary CORS/SRI download in the packaged
            # extension itself. Weight preload is loopback only in legacy mode.
            dictionary_cache_acceptance = driver.execute_async_script("""
                const done=arguments[arguments.length-1];
                (async()=>{
                    const [{ModelDataStore},{dictionaryManifest}]=await Promise.all([
                        import('./model-data-store.js'),import('./model-catalog.js')]);
                    const manifest=dictionaryManifest();
                    let networkFetches=0,reportedBytes=0;
                    const store=new ModelDataStore({
                        origin:browser.runtime.getURL('/'),cacheStorage:caches,
                        fetchImpl:(...args)=>{networkFetches++;return fetch(...args)},
                        responseClass:Response,streamClass:TransformStream});
                    await store.remove(manifest);
                    if((await store.status(manifest)).ready)
                        throw Error('Dictionary persisted after explicit removal');
                    await store.install(manifest,{onProgress:({completedBytes})=>{
                        reportedBytes=completedBytes;
                    }});
                    const verified=await store.verifyAndPruneCorrupt(manifest);
                    if(!verified.ready||verified.removedAssets!==0||
                        reportedBytes!==manifest.assets[0].bytes||networkFetches!==1)
                        throw Error('Pinned dictionary CORS/SRI download or SHA-256 failed');
                    await store.install(manifest);
                    if(networkFetches!==1)
                        throw Error('Checksum-matching retry fetched again');
                    // Keep this entry for the extension-page reload probe.
                    return {success:true,provider:'dictionary',byteCount:reportedBytes,
                        directOfficialHttpsFetches:networkFetches,verifiedSha256:true,
                        cachedRetryWithoutFetch:true,retainedForPageReload:true};
                })().then(done,e=>done({success:false,error:String(e)}));
            """)
            if not dictionary_cache_acceptance.get("success"):
                raise RuntimeError("Firefox direct dictionary cache acceptance failed: " +
                                   str(dictionary_cache_acceptance))
            # Temporary Firefox add-ons are not retained across browser
            # restarts. Exercise a fresh extension document instead; never
            # mislabel this as browser-process persistence acceptance.
            driver.refresh()
            WebDriverWait(driver, 20).until(
                lambda d: d.execute_script("return Boolean(window.KokoroBenchmark)")
            )
            # First require the fresh UI to observe the retained dictionary.
            WebDriverWait(driver, 30).until(
                lambda d: "Installed" in d.find_element(
                    By.CSS_SELECTOR,
                    '[data-variant="dictionary-english"] .model-status'
                ).text and d.find_element(
                    By.CSS_SELECTOR,
                    '[data-variant="dictionary-english"] .model-remove'
                ).is_enabled()
            )
            dictionary_reload_acceptance = driver.execute_async_script("""
                const done=arguments[arguments.length-1];
                (async()=>{
                    const [{ModelDataStore},{dictionaryManifest}]=await Promise.all([
                        import('./model-data-store.js'),import('./model-catalog.js')]);
                    const manifest=dictionaryManifest();
                    let fetches=0;
                    const store=new ModelDataStore({
                        origin:browser.runtime.getURL('/'),cacheStorage:caches,
                        fetchImpl:(...args)=>{fetches++;return fetch(...args)},
                        responseClass:Response,streamClass:TransformStream});
                    if(!(await store.status(manifest)).ready)
                        throw Error('Dictionary missing after extension page reload');
                    const verified=await store.verifyAndPruneCorrupt(manifest);
                    if(!verified.ready||verified.removedAssets||fetches)
                        throw Error('Dictionary integrity lost on page reload');
                    const cache=await caches.open('kokoro-model-data-v1');
                    if(!await cache.delete(store.key(manifest,manifest.assets[0])))
                        throw Error('Unable to simulate dictionary eviction');
                    if((await store.status(manifest)).ready||fetches)
                        throw Error('Evicted dictionary not detected or fetched implicitly');
                    // Leave dictionary evicted until the real manager Recheck
                    // button has observed its missing state.
                    return {success:true,extensionPageReloaded:true,
                        browserProcessRestarted:false,
                        dictionarySha256Retained:true,simulatedEvictionDetected:true};
                })().then(done,e=>done({success:false,error:String(e)}));
            """)
            if not dictionary_reload_acceptance.get("success"):
                raise RuntimeError("Firefox dictionary reload/eviction acceptance failed: " +
                                   str(dictionary_reload_acceptance))
            # The packaged extension UI must first observe the missing
            # dictionary. Explicit repair happens only after this transition.
            WebDriverWait(driver, 20).until(
                lambda d: d.find_element(By.ID, "refreshModelCache").is_enabled()
            )
            row = '[data-variant="dictionary-english"]'
            driver.find_element(By.ID, "refreshModelCache").click()
            WebDriverWait(driver, 30).until(
                lambda d: "Cached model data is missing" in
                d.find_element(By.CSS_SELECTOR, row + " .model-status").text
                and not d.find_element(By.CSS_SELECTOR, row + " .model-remove").is_enabled()
                and d.find_element(By.CSS_SELECTOR, row + " .model-download").is_enabled()
            )
            repair = driver.execute_async_script("""
                const done=arguments[arguments.length-1];
                (async()=>{
                    const [{ModelDataStore},{dictionaryManifest}]=await Promise.all([
                        import('./model-data-store.js'),import('./model-catalog.js')]);
                    const manifest=dictionaryManifest();
                    let fetches=0;
                    const store=new ModelDataStore({
                        origin:browser.runtime.getURL('/'),cacheStorage:caches,
                        fetchImpl:(...args)=>{fetches++;return fetch(...args)},
                        responseClass:Response,streamClass:TransformStream});
                    if((await store.status(manifest)).ready)
                        throw Error('Dictionary unexpectedly restored before opt-in');
                    await store.install(manifest);
                    if(fetches!==1||(await store.verifyAndPruneCorrupt(manifest)).ready!==true)
                        throw Error('Explicit dictionary repair failed');
                    return {success:true,explicitRepairFetches:fetches};
                })().then(done,e=>done({success:false,error:String(e)}));
            """)
            if not repair.get("success"):
                raise RuntimeError("Firefox explicit dictionary repair failed: " + str(repair))
            dictionary_reload_acceptance.update(repair)
            # The manager binds window.fetch when its handlers construct
            # ModelDataStore. Block/record unexpected model URL requests.
            driver.execute_script("""
                // Marionette executes each call in a new sandbox. Store the
                // hook on the real page window, not sandbox globalThis.
                const page=window.wrappedJSObject||window;
                const original=page.fetch;
                page.__modelManagerOriginalFetch=original;
                page.__modelManagerAssetFetches=0;
                const guarded=(...args)=>{
                    const url=String(args[0]?.url||args[0]);
                    if(url.startsWith('https://huggingface.co/')||
                        url.startsWith('https://raw.githubusercontent.com/')){
                        page.__modelManagerAssetFetches++;
                        throw Error('Unexpected model fetch by manager UI');
                    }
                    return original.apply(page,args);
                };
                if(typeof exportFunction==='function'){
                    exportFunction(guarded,page,{defineAs:'fetch'});
                }else{
                    page.fetch=guarded;
                }
                if(typeof page.fetch!=='function')
                    throw Error('Could not install page-window fetch guard');
            """)
            driver.find_element(By.ID, "refreshModelCache").click()
            WebDriverWait(driver, 30).until(
                lambda d: d.find_element(By.CSS_SELECTOR, row + " .model-remove").is_enabled()
                and "Installed" in d.find_element(By.CSS_SELECTOR, row + " .model-status").text
            )
            driver.find_element(By.CSS_SELECTOR, row + " .model-remove").click()
            WebDriverWait(driver, 30).until(
                lambda d: "Not installed" in
                d.find_element(By.CSS_SELECTOR, row + " .model-status").text
                and not d.find_element(By.CSS_SELECTOR, row + " .model-remove").is_enabled()
                and d.find_element(By.CSS_SELECTOR, row + " .model-download").is_enabled()
            )
            after_ui_removal = driver.execute_async_script("""
                const done=arguments[arguments.length-1];
                (async()=>{
                    const [{ModelDataStore},{dictionaryManifest}]=await Promise.all([
                        import('./model-data-store.js'),import('./model-catalog.js')]);
                    const store=new ModelDataStore({
                        origin:browser.runtime.getURL('/'),cacheStorage:caches,
                        fetchImpl:()=>{throw Error('Unexpected removal fetch')},
                        responseClass:Response,streamClass:TransformStream});
                    const page=window.wrappedJSObject||window;
                    return {...(await store.status(dictionaryManifest())),
                        pageModelFetches:page.__modelManagerAssetFetches};
                })().then(done,e=>done({error:String(e)}));
            """)
            if (after_ui_removal.get("ready") or after_ui_removal.get("storedBytes") != 0
                    or after_ui_removal.get("pageModelFetches") != 0):
                raise RuntimeError("Firefox manager cache or fetch check failed: " +
                                   str(after_ui_removal))
            dictionary_reload_acceptance.update({
                "modelManagerRecheckClicked": True,
                "modelManagerRemoveClicked": True,
                "uiEvictionObservedBeforeRepair": True,
                "noUiModelFetches": True,
                "uiRemovalVerifiedInCache": True,
            })
            # Restore the original fetch before exercising the real packaged
            # ONNX/MediaPipe runtime in this same temporary Firefox page.
            driver.execute_script("""
                const page=window.wrappedJSObject||window;
                if(typeof page.__modelManagerOriginalFetch!=='function')
                    throw Error('Missing original Firefox page fetch');
                page.fetch=page.__modelManagerOriginalFetch;
                delete page.__modelManagerOriginalFetch;
            """)
            # Validate Download/Cancel/Retry through the real packaged
            # Firefox UI, not a direct ModelDataStore.install() call.
            try:
                dictionary_ui_acceptance = run_dictionary_ui_acceptance(driver)
            except Exception as exc:
                dictionary_ui_acceptance = {"success": False, "error": str(exc)}
                raise
            if provider == "dictionary":
                result = {
                    "status": "passed",
                    "browser": driver.capabilities.get("browserVersion"),
                    "extensionId": addon_id,
                    "preflight": preflight,
                    "provider": "dictionary",
                    "dictionaryCacheAcceptance": dictionary_cache_acceptance,
                    "dictionaryReloadAcceptance": dictionary_reload_acceptance,
                    "dictionaryUiDownloadAcceptance": dictionary_ui_acceptance,
                    "offlineAttempted": False, "offlineInference": False,
                    "scope": "Firefox temporary MV3 addon dictionary-only UI and "
                             "integrity acceptance; no model-backed inference",
                }
                print("FIREFOX DICTIONARY UI ACCEPTANCE", json.dumps(result), flush=True)
                return
            # The explicit origin path clicks the actual model-manager
            # Download button rather than transferring verified runner bytes.
            if origin_download:
                if provider == "onnx":
                    # The dictionary UI regression deliberately removed its
                    # model data; request it again from the user's control.
                    dictionary_reinstalled = restore_onnx_dictionary_from_real_ui(driver)
                origin_model_acceptance = run_model_origin_ui_acceptance(
                    driver, manifests[0])
                if provider == "onnx":
                    origin_model_acceptance["dictionaryReinstalledThroughUi"] = (
                        dictionary_reinstalled)
            else:
                # Existing loopback bootstrap is retained only for the
                # non-origin model inference acceptance mode.
                cache_result = driver.execute_async_script("""
                const [manifests,port,token,done]=arguments;
                (async()=>{
                    const {ModelDataStore}=await import('./model-data-store.js');
                    const store=new ModelDataStore({origin:browser.runtime.getURL('/'),
                        cacheStorage:caches,fetchImpl:fetch,
                        responseClass:Response,streamClass:TransformStream});
                    const cache=await caches.open('kokoro-model-data-v1');
                    for(const manifest of manifests)for(const asset of manifest.assets){
                        const raw=Uint8Array.from(atob(asset.integrity.slice(7)),c=>c.charCodeAt(0));
                        const hex=Array.from(raw).map(b=>b.toString(16).padStart(2,'0')).join('');
                        const response=await fetch('http://127.0.0.1:'+port+'/'+hex+'?token='+token);
                        if(!response.ok)throw Error('Browser model handoff HTTP '+response.status);
                        await cache.put(store.key(manifest,asset),new Response(response.body,{headers:{
                            'x-kokoro-integrity':asset.integrity,
                            'x-kokoro-bytes':String(asset.bytes)}}));
                    }
                    for(const manifest of manifests){
                        if(!(await store.status(manifest)).ready)throw Error('Browser cache not ready: '+manifest.provider);
                    }
                    done({success:true});
                })().catch(e=>done({success:false,error:String(e)}));
                """, manifests, server.server_port, token)
                if not cache_result.get("success"):
                    raise RuntimeError("Firefox extension cache preload failed: " + str(cache_result))
            # Optional catalogued voices (af_bella) are not part of onnx-q8.
            # Install them via the real model-manager UI while online, with the
            # pinned-fetch allowlist widened to those voice URLs only.
            if origin_download and provider == "onnx":
                result["stage"] = "online-optional-onnx-voice-install"
                optional_voices = driver.execute_async_script("""
                    const done=arguments[arguments.length-1];
                    (async()=>{
                        const {
                            listOnnxVoiceAssets, manifestForOnnxVoiceAsset,
                        }=await import('./model-catalog.js');
                        return listOnnxVoiceAssets()
                            .filter(entry=>entry?.voiceVariant)
                            .map(entry=>{
                                const voiceManifest=manifestForOnnxVoiceAsset(entry.path);
                                return {
                                    path:entry.path,
                                    variant:entry.voiceVariant,
                                    key:'onnx-'+entry.voiceVariant,
                                    urls:voiceManifest.assets.map(asset=>asset.url),
                                };
                            });
                    })().then(done,e=>done({success:false,error:String(e)}));
                """)
                if isinstance(optional_voices, dict) and optional_voices.get("success") is False:
                    raise RuntimeError(
                        "Firefox optional ONNX voice catalog probe failed: " +
                        json.dumps(optional_voices))
                installed_voices = []
                for voice in optional_voices:
                    row = f'[data-variant="{voice["key"]}"]'
                    ready = driver.execute_async_script("""
                        const [variant,done]=arguments;
                        (async()=>{
                            const {ModelDataStore}=await import('./model-data-store.js');
                            const {manifestForVariant}=await import('./model-catalog.js');
                            const store=new ModelDataStore({
                                origin:browser.runtime.getURL('/'),
                                cacheStorage:caches,
                                fetchImpl:()=>{throw Error('Unexpected fetch during optional voice status')},
                                responseClass:Response, streamClass:TransformStream});
                            return (await store.status(manifestForVariant('onnx', variant))).ready;
                        })().then(done,e=>done({success:false,error:String(e)}));
                    """, voice["variant"])
                    if ready is True:
                        installed_voices.append({
                            "path": voice["path"], "alreadyReady": True,
                        })
                        continue
                    if isinstance(ready, dict) and ready.get("success") is False:
                        raise RuntimeError(
                            "Firefox optional ONNX voice status failed: " +
                            json.dumps(ready))
                    driver.execute_script("""
                        const page=window.wrappedJSObject||window;
                        const expected=new Set(arguments[0]);
                        const original=page.__originModelOriginalFetch;
                        if(typeof original!=='function')
                            throw Error('Pinned fetch original missing before optional voice install');
                        const stats={requests:[],bytesByUrl:{},completed:[],unexpected:[]};
                        const snapshot=()=>JSON.stringify(stats);
                        if(typeof exportFunction==='function')
                            exportFunction(snapshot,page,{defineAs:'__originOptionalVoiceStatsJson'});
                        else page.__originOptionalVoiceStatsJson=snapshot;
                        const counted=async(input,options)=>{
                            const url=String(input?.url||input);
                            if(/^https?:/i.test(url)&&!expected.has(url)){
                                stats.unexpected.push(url);
                                throw Error('Unpinned HTTP(S) model fetch: '+url);
                            }
                            if(!expected.has(url))return original.apply(page,[input,options]);
                            stats.requests.push(url);
                            const response=await original.apply(page,[input,options]);
                            if(!response.ok||!response.body)return response;
                            stats.bytesByUrl[url]=0;
                            const body=response.body.pipeThrough(new page.TransformStream({
                                transform(chunk,controller){
                                    stats.bytesByUrl[url]+=chunk.byteLength;
                                    controller.enqueue(chunk);
                                },
                                flush(){stats.completed.push(url)}
                            }));
                            return new page.Response(body,{status:response.status,
                                statusText:response.statusText,headers:response.headers});
                        };
                        if(typeof exportFunction==='function')
                            exportFunction(counted,page,{defineAs:'fetch'});
                        else page.fetch=counted;
                    """, voice["urls"])
                    WebDriverWait(driver, 30).until(
                        lambda d, selector=row: d.find_element(
                            By.CSS_SELECTOR, selector + " .model-download").is_enabled()
                    )
                    driver.find_element(
                        By.CSS_SELECTOR, row + " .model-download").click()
                    WebDriverWait(driver, 360).until(
                        lambda d, selector=row: (
                            ("Installed" in d.find_element(
                                By.CSS_SELECTOR, selector + " .model-status").text
                             and d.find_element(
                                By.CSS_SELECTOR,
                                selector + " .model-download-progress").get_attribute(
                                    "value") == "100")
                            or any(word in d.find_element(
                                By.CSS_SELECTOR, selector + " .model-status").text.lower()
                                for word in ("permission was denied", "permission failed",
                                             "cannot request", "download failed"))
                        )
                    )
                    voice_ui = driver.find_element(
                        By.CSS_SELECTOR, row + " .model-status").text
                    if "Installed" not in voice_ui:
                        raise RuntimeError(
                            "Firefox optional ONNX voice UI install failed for " +
                            voice["path"] + ": " + voice_ui)
                    installed_voices.append({
                        "path": voice["path"], "alreadyReady": False, "uiStatus": voice_ui,
                    })
                result["optionalOnnxVoiceInstall"] = {
                    "success": True, "installed": installed_voices,
                }
            # Require the actual packaged Firefox extension to load cached
            # executable assets, weights, and dictionary while Firefox is
            # offline. Geckodriver commands remain local browser automation.
            driver.set_context("chrome")
            try:
                browser_offline = driver.execute_script("""
                    Services.io.manageOfflineStatus = false;
                    Services.io.offline = true;
                    return Services.io.offline;
                """)
            finally:
                driver.set_context("content")
            if not browser_offline or not driver.execute_script("return navigator.onLine === false;"):
                raise RuntimeError("Firefox did not enter offline mode before inference")
            if dual_comparison:
                # #61 / KE-41a: adapter presence ≠ offered/measured GPU inference.
                result["stage"] = "gpu-execution-disclosure"
                gpu_execution_disclosure = assert_gpu_execution_disclosure(
                    preflight, browser="Firefox")
                result["gpuExecutionDisclosureAcceptance"] = (
                    gpu_execution_disclosure)
                # #57 / #61 / KE-53: only onnx-q8 + MediaPipe CPU accepted.
                result["stage"] = "model-variants-disclosure"
                model_variants_disclosure = assert_model_variants_disclosure(
                    driver, state["origin"], browser="Firefox")
                result["modelVariantsDisclosureAcceptance"] = (
                    model_variants_disclosure)
                # #61 / KE-55: multi-lang / long-form G2P not measured.
                result["stage"] = "broader-g2p-disclosure"
                broader_g2p_disclosure = assert_broader_g2p_disclosure(
                    driver, state["origin"], browser="Firefox")
                result["broaderG2pDisclosureAcceptance"] = (
                    broader_g2p_disclosure)
                result["stage"] = "popup-test-tts-cta"
                popup_cta = accept_popup_test_tts_cta(driver, state["origin"])
                result["popupTestTtsCtaAcceptance"] = popup_cta
                result["stage"] = "offline-two-provider-same-page-benchmark"
                comparison = accept_two_backend_comparison(driver, state["origin"])
                result["dualComparisonAcceptance"] = comparison
                # #61 / KE-46: store signing must come from verified measured export.
                result["stage"] = "store-signing-disclosure"
                store_signing_disclosure = (
                    (comparison or {}).get("measuredResultsExport") or {}
                ).get("storeSigningDisclosureAcceptance")
                if (not store_signing_disclosure or
                        store_signing_disclosure.get("assertedFromExport") is not True or
                        store_signing_disclosure.get("success") is not True):
                    raise RuntimeError(
                        "Store signing disclosure missing verified export evidence: " +
                        repr(store_signing_disclosure))
                result["storeSigningDisclosureAcceptance"] = (
                    store_signing_disclosure)
                # #57 / #61: dual previously skipped AudioManager idle teardown.
                result["stage"] = "local-idle-release-dual"
                if not driver.execute_script("return navigator.onLine===false;"):
                    raise RuntimeError(
                        "Firefox must stay offline for dual idle-release")
                idle_probes = []
                for backend in ("onnx", "mediapipe"):
                    probe_src = subprocess.run(
                        ["node", "--input-type=module", "-e",
                         "import {probeLocalProviderIdleRelease} from "
                         "'./scripts/local-provider-idle-probe.mjs';"
                         "process.stdout.write("
                         "probeLocalProviderIdleRelease.toString());"],
                        check=True, capture_output=True, text=True,
                    ).stdout
                    idle = driver.execute_async_script(
                        "const done=arguments[arguments.length-1]; (" +
                        probe_src +
                        ")(arguments[0]).then(done,"
                        "e=>done({success:false,error:String(e)}));",
                        {"backend": backend, "apiName": "browser"},
                    )
                    idle_probes.append(idle)
                idle_assert = subprocess.run(
                    [
                        "node", "--input-type=module", "-e",
                        "import { assertLocalIdleReleaseDual, "
                        "buildLocalIdleReleaseDualReport } from "
                        "'./local-idle-release-acceptance.mjs';"
                        "const backends = " + json.dumps(idle_probes) + ";"
                        "const report = buildLocalIdleReleaseDualReport({"
                        "browser: 'Firefox',"
                        "backends,"
                        "assertedFromDual: true,"
                        "});"
                        "assertLocalIdleReleaseDual(report);"
                        "console.log(JSON.stringify(report));",
                    ],
                    cwd=str(Path(__file__).resolve().parent),
                    capture_output=True,
                    text=True,
                    check=False,
                )
                if idle_assert.returncode != 0:
                    raise RuntimeError(
                        "Firefox dual local idle-release assert failed: " +
                        (idle_assert.stderr or idle_assert.stdout or
                         "unknown error"))
                result["localIdleReleaseAcceptance"] = json.loads(
                    idle_assert.stdout.strip())
                # Local dual leaves server untested; FastAPI card needs online.
                result["stage"] = "fastapi-server-card"
                _set_firefox_network_offline(driver, False)
                if not driver.execute_script("return navigator.onLine===true;"):
                    raise RuntimeError(
                        "Firefox did not restore online before FastAPI card")
                speech_server, api_url, speech_hits = _start_fastapi_speech_stub()
                try:
                    fastapi_card = accept_fastapi_server_card(
                        driver, state["origin"], api_url)
                    progressive_ttfa = (
                        fastapi_card or {}).get(
                        "progressiveStreamingTtfaAcceptance")
                    progressive_measured = (
                        progressive_ttfa and
                        progressive_ttfa.get(
                            "progressiveStreamingTtfaMeasured") is True and
                        isinstance(
                            progressive_ttfa.get(
                                "progressiveStreamingTtfaP50Ms"),
                            (int, float)) and
                        progressive_ttfa.get("usedMediaSource") is True)
                    progressive_unavailable = (
                        progressive_ttfa and
                        progressive_ttfa.get(
                            "progressiveStreamingTtfaUnavailable") is True and
                        progressive_ttfa.get(
                            "progressiveStreamingTtfaMeasured") is False and
                        progressive_ttfa.get(
                            "progressiveStreamingTtfaP50Ms") is None)
                    if (not progressive_ttfa or
                            progressive_ttfa.get("assertedFromServerCard")
                            is not True or
                            progressive_ttfa.get("success") is not True or
                            not (progressive_measured or
                                 progressive_unavailable)):
                        raise RuntimeError(
                            "Progressive MediaSource TTFA measured/"
                            "unavailable acceptance missing verified "
                            "server-card evidence: " + repr(progressive_ttfa))
                    result["progressiveStreamingTtfaAcceptance"] = (
                        progressive_ttfa)
                    result["stage"] = "fastapi-preference-honor"
                    fastapi_honor = accept_fastapi_preference_honor(
                        driver, state["origin"], api_url, speech_hits)
                finally:
                    speech_server.shutdown()
                result.update({
                    "status": "passed",
                    "browser": driver.capabilities.get("browserVersion"),
                    "extensionId": addon_id,
                    "preflight": preflight,
                    "dictionaryCacheAcceptance": dictionary_cache_acceptance,
                    "dictionaryReloadAcceptance": dictionary_reload_acceptance,
                    "dictionaryUiDownloadAcceptance": dictionary_ui_acceptance,
                    "gpuExecutionDisclosureAcceptance": gpu_execution_disclosure,
                    "modelVariantsDisclosureAcceptance": model_variants_disclosure,
                    "broaderG2pDisclosureAcceptance": broader_g2p_disclosure,
                    "storeSigningDisclosureAcceptance": store_signing_disclosure,
                    "progressiveStreamingTtfaAcceptance": (
                        result.get("progressiveStreamingTtfaAcceptance")),
                    "popupTestTtsCtaAcceptance": popup_cta,
                    "dualComparisonAcceptance": comparison,
                    "fastapiServerCardAcceptance": fastapi_card,
                    "fastapiPreferenceHonorAcceptance": fastapi_honor,
                    "offlineAttempted": True,
                    "offlineInference": True,
                    "cachePopulation": "two models and dictionary SHA-256 verified from pinned official sources; authenticated loopback preload, offline same-page synthesis, then loopback FastAPI card + preference honor",
                    "scope": "Firefox/Linux MV3 popup Test TTS CTA + dual local backends + FastAPI server card + preference honor on selection/article/reader/download",
                })
                print("FIREFOX DUAL BENCHMARK ACCEPTANCE", json.dumps(result), flush=True)
                return
            metrics = driver.execute_async_script("""
                const provider=arguments[0];
                const done=arguments[arguments.length-1];
                (async()=>{
                    let engine;
                    try{
                        const sdk=provider==='mediapipe'
                            ? await import('./mediapipe-provider.js')
                            : await import('./onnx-provider.js');
                        engine=provider==='mediapipe'
                            ? new sdk.MediaPipeKokoroProvider({variant:'cpu'})
                            : new sdk.OnnxKokoroProvider({variant:'q8'});
                        const start=performance.now();
                        await engine.initialize();
                        const initMs=performance.now()-start;
                        const samples=[];
                        let audio;
                        for(let i=0;i<3;i++){
                            const t=performance.now();
                            audio=provider==='mediapipe'
                                ? await engine.synthesize('Hello from Kokoro running on this device.')
                                : await engine.synthesizePhonemes('hɛˈloʊ.');
                            samples.push(performance.now()-t);
                        }
                        let englishText=null;
                        if(provider==='onnx'){
                            // Keep the dictionary-text check separate from IPA timings.
                            const words=await engine.synthesize('Hello world.');
                            const englishRms=Math.sqrt(words.samples.reduce(
                                (s,v)=>s+v*v,0)/words.samples.length);
                            if(!(englishRms>0.0001)||words.sampleRateHz!==24000||
                                !words.samples.every(Number.isFinite))
                                throw Error('Invalid ONNX English dictionary PCM');
                            englishText={input:'Hello world.',rms:englishRms,
                                durationSec:words.samples.length/words.sampleRateHz};
                        }
                        const rms=Math.sqrt(audio.samples.reduce((s,v)=>s+v*v,0)/audio.samples.length);
                        const durationSec=audio.samples.length/audio.sampleRateHz;
                        if(!(rms>0.0001)||audio.sampleRateHz!==24000||
                            !audio.samples.every(Number.isFinite)||
                            !(durationSec>=0.2 && durationSec<=30))
                            throw Error('Invalid or silent PCM');
                        done({success:true,provider,initMs,warmSynthesisMs:samples,
                            durationSec,sampleRateHz:audio.sampleRateHz,rms,englishText});
                    }catch(e){done({success:false,provider,error:String(e),stack:String(e.stack||'')});}
                    finally{try{await engine?.close()}catch{}}
                })().catch(e=>done({success:false,provider,error:String(e)}));
            """, provider)

            # ONNX has passed the isolated engine check. Exercise the *actual*
            # AudioManager route as a separate opt-in, offline browser gate:
            # ordinary English -> serialized ONNX q8 -> locally generated WAV.
            # Unsupported English must fail closed rather than contact FastAPI.
            if origin_download and metrics.get("success"):
                result["stage"] = "offline-local-provider-idle-release"
                probe = subprocess.run(
                    ["node", "--input-type=module", "-e",
                     "import {probeLocalProviderIdleRelease} from "
                     "'./scripts/local-provider-idle-probe.mjs';"
                     "process.stdout.write(probeLocalProviderIdleRelease.toString());"],
                    check=True, capture_output=True, text=True,
                ).stdout
                idle = driver.execute_async_script(
                    "const done=arguments[arguments.length-1]; (" + probe +
                    ")(arguments[0]).then(done,e=>done({success:false,error:String(e)}));",
                    {"backend": provider, "apiName": "browser"},
                )
                if (idle.get("success") is not True or
                        idle.get("offline") is not True):
                    raise RuntimeError("Firefox local provider idle release failed: " +
                                       json.dumps(idle))
                metrics["idleReleaseAcceptance"] = idle

            if origin_download and provider == "onnx" and metrics.get("success"):
                result["stage"] = "offline-onnx-long-sentence-chunks"
                probe = subprocess.run(
                    ["node", "--input-type=module", "-e",
                     "import {probeOnnxLongText} from './scripts/onnx-long-text-probe.mjs';"
                     "process.stdout.write(probeOnnxLongText.toString());"],
                    check=True, capture_output=True, text=True,
                ).stdout
                long_text = driver.execute_async_script(
                    "const done=arguments[arguments.length-1]; (" + probe +
                    ")(arguments[0]).then(done,e=>done({success:false,error:String(e)}));",
                    {"apiName": "browser"},
                )
                if (long_text.get("success") is not True or
                        long_text.get("offline") is not True):
                    raise RuntimeError("Firefox ONNX long-text synthesis failed: " +
                                       json.dumps(long_text))
                metrics["longTextAcceptance"] = long_text

                result["stage"] = "offline-onnx-voice-change"
                voice_paths = subprocess.run(
                    ["node", "--input-type=module", "-e",
                     "import {ONNX_VOICE_CHANGE_ASSETS, ONNX_VOICE_CHANGE_PROBE_TEXT} from "
                     "'./scripts/onnx-voice-change-acceptance.mjs';"
                     "process.stdout.write(JSON.stringify({"
                     "voicePaths:[...ONNX_VOICE_CHANGE_ASSETS],"
                     "probeText:ONNX_VOICE_CHANGE_PROBE_TEXT}));"],
                    check=True, capture_output=True, text=True,
                ).stdout
                voice_probe = driver.execute_async_script("""
                    const done=arguments[arguments.length-1];
                    const opts=arguments[0];
                    (async()=>{
                        const {
                            listOnnxVoiceAssets, manifestForOnnxVoiceAsset,
                        }=await import('./model-catalog.js');
                        const {ModelDataStore}=await import('./model-data-store.js');
                        const {OnnxKokoroProvider}=await import('./onnx-provider.js');
                        const store=new ModelDataStore({
                            origin:browser.runtime.getURL('/'),
                            cacheStorage:caches, fetchImpl:fetch,
                            responseClass:Response, streamClass:TransformStream,
                        });
                        // Voices must already be cached from the online install stage.
                        for (const path of opts.voicePaths) {
                            const entry=listOnnxVoiceAssets().find(item=>item.path===path);
                            if (!entry?.voiceVariant) continue;
                            const voiceManifest=manifestForOnnxVoiceAsset(path);
                            if (!(await store.status(voiceManifest)).ready) {
                                throw Error('Optional ONNX voice missing offline: '+path);
                            }
                        }
                        const voices=[];
                        for (const voiceAssetPath of opts.voicePaths) {
                            const provider=new OnnxKokoroProvider({
                                variant:'q8', voiceAssetPath,
                            });
                            try {
                                const synth=await provider.synthesize(opts.probeText);
                                let sumSq=0;
                                for (let i=0;i<synth.samples.length;i++) {
                                    sumSq+=synth.samples[i]*synth.samples[i];
                                }
                                const rms=Math.sqrt(sumSq/synth.samples.length);
                                const digest=await crypto.subtle.digest(
                                    'SHA-256', synth.samples.buffer.slice(
                                        synth.samples.byteOffset,
                                        synth.samples.byteOffset+synth.samples.byteLength));
                                const sha256Hex=[...new Uint8Array(digest)]
                                    .map(b=>b.toString(16).padStart(2,'0')).join('');
                                voices.push({
                                    voiceAssetPath, sampleRateHz:synth.sampleRateHz,
                                    sampleCount:synth.samples.length, rms, sha256Hex,
                                });
                            } finally {
                                await provider.close();
                            }
                        }
                        return {voices};
                    })().then(done,e=>done({success:false,error:String(e),stack:String(e.stack||'')}));
                """, json.loads(voice_paths))
                if voice_probe.get("success") is False or voice_probe.get("error"):
                    raise RuntimeError("Firefox ONNX voice-change probe failed: " +
                                       json.dumps(voice_probe))
                assert_mod = subprocess.run(
                    ["node", "--input-type=module", "-e",
                     "import {assertOnnxVoiceChange, buildOnnxVoiceChangeReport, "
                     "markOnnxVoiceChangeSuccess} from "
                     "'./scripts/onnx-voice-change-acceptance.mjs';"
                     "const probe=JSON.parse(process.argv[1]);"
                     "const report=buildOnnxVoiceChangeReport(probe.voices);"
                     "markOnnxVoiceChangeSuccess(report);"
                     "assertOnnxVoiceChange(report);"
                     "process.stdout.write(JSON.stringify(report));",
                     json.dumps(voice_probe)],
                    check=False, capture_output=True, text=True,
                )
                if assert_mod.returncode != 0:
                    raise RuntimeError(
                        "Firefox ONNX voice-change assert failed: " +
                        (assert_mod.stderr or assert_mod.stdout or "unknown"))
                metrics["voiceChangeAcceptance"] = json.loads(assert_mod.stdout)
            playback_acceptance = None
            if origin_download and provider == "onnx" and metrics.get("success"):
                playback_acceptance = driver.execute_async_script("""
                    const done=arguments[arguments.length-1];
                    (async()=>{
                        const {AudioManager}=await import('./audio-manager.js');
                        const page=window.wrappedJSObject||window;
                        const counters=()=>{
                            if(typeof page.__originModelStatsJson!=='function')
                                throw Error('Missing official-origin fetch counters');
                            return JSON.parse(page.__originModelStatsJson()).requests.length;
                        };
                        const requestsBefore=counters();
                        const manager=new AudioManager();
                        try{
                            await browser.storage.local.set({pendingTtsBackend:'onnx',pendingApiUrl:''});
                            manager.setSentences([
                                {text:'Hello world.'},
                                {text:'zzzzqwertyword.'},
                                {text:'Hello 大阪.'},
                            ]);
                            const url=await manager.getAudio(0);
                            if(!url.startsWith('blob:'))throw Error('ONNX did not create a local WAV Blob');
                            const response=await fetch(url);
                            if(!response.ok)throw Error('Unable to read local WAV Blob');
                            const bytes=new Uint8Array(await response.arrayBuffer());
                            if(bytes.length<46)throw Error('WAV audio was empty');
                            const h=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
                            const tag=(offset,length)=>String.fromCharCode(
                                ...bytes.subarray(offset,offset+length));
                            const sampleRateHz=h.getUint32(24,true);
                            const audioBytes=h.getUint32(40,true);
                            if(tag(0,4)!=='RIFF'||tag(8,4)!=='WAVE'||
                                sampleRateHz!==24000||audioBytes<2||
                                bytes.length!==44+audioBytes)
                                throw Error('Invalid generated ONNX WAV header/data');
                            // The player spells an unknown word (#213). Without that option
                            // it is rejected, and another script is rejected in the player too.
                            if(!(await manager.getAudio(1)).startsWith('blob:'))
                                throw Error('ONNX unknown word was not spelled');
                            const failure=async run=>{
                                try{await run()}catch(e){return String(e)}
                                return 'no error';
                            };
                            const unknown=await failure(
                                ()=>manager.localProvider.synthesize('zzzzqwertyword.'));
                            const symbol=await failure(()=>manager.getAudio(2));
                            if(!/Missing English pronunciation/.test(unknown)||
                                !/Unsupported English text/.test(symbol))
                                throw Error('ONNX unknown text did not fail closed: '+unknown+'; '+symbol);
                            const requestsAfter=counters();
                            if(requestsAfter!==requestsBefore)
                                throw Error('ONNX playback unexpectedly fetched model data');
                            return {
                                success:true,engine:'onnx',backend:'onnx',
                                sampleRateHz,audioBytes,
                                unknownWordsSpelled:true,unknownWordsRejected:true,remoteFallback:false,
                                modelFetchesDuringPlayback:requestsAfter-requestsBefore,
                                networkOffline:navigator.onLine===false,
                            };
                        }finally{
                            manager.clear();
                            if(manager.localProvider)await manager.localProvider.close();
                        }
                    })().then(done,e=>done({success:false,error:String(e),stack:String(e.stack||'')}));
                """)
                if (not playback_acceptance.get("success") or
                        not playback_acceptance.get("networkOffline") or
                        playback_acceptance.get("modelFetchesDuringPlayback") != 0 or
                        not playback_acceptance.get("unknownWordsRejected")):
                    raise RuntimeError("Firefox ONNX AudioManager offline playback acceptance failed: " +
                                       str(playback_acceptance))

            overlay_acceptance = None
            mediapipe_overlay_acceptance = None
            if origin_download and provider == "onnx" and metrics.get("success"):
                overlay_acceptance = run_offline_overlay_controls_acceptance(
                    driver, state["origin"], "onnx")
                # Remove must still be driven by the existing manager UI.
                driver.get(state["origin"] + "/benchmark.html")
                WebDriverWait(driver, 30).until(
                    lambda d: d.execute_script("return Boolean(window.KokoroBenchmark)") and
                    d.find_element(By.CSS_SELECTOR, '[data-variant="onnx-q8"] .model-remove').is_enabled()
                )
            if origin_download and provider == "mediapipe" and metrics.get("success"):
                mediapipe_overlay_acceptance = (
                    run_offline_overlay_controls_acceptance(
                        driver, state["origin"], "mediapipe"))
                driver.get(state["origin"] + "/benchmark.html")
                WebDriverWait(driver, 30).until(
                    lambda d: d.execute_script("return Boolean(window.KokoroBenchmark)") and
                    d.find_element(
                        By.CSS_SELECTOR,
                        '[data-variant="mediapipe-cpu"] .model-remove').is_enabled()
                )

            benchmark_acceptance = None
            if origin_download and metrics.get("success"):
                # Exercise the actual benchmark comparison UI with cached
                # official-origin model bytes and no network access.
                benchmark_acceptance = accept_local_benchmark_ui(
                    driver, state["origin"], provider)

            # Real packaged reader: file picker → EPUB.js chapters → overlay WAV,
            # then TXT replacement. Must run while the origin model is still
            # cached and before Remove. Mirrors Chromium onnx/mediapipe stages.
            epub_reader_acceptance = None
            if origin_epub_stage_enabled(
                    origin_download, provider, metrics.get("success")):
                epub_reader_acceptance = run_offline_epub_reader_acceptance(
                    driver, state["origin"], result, provider)

            # Real webpage floating-mic selection + native Alt+A read-article.
            article_selection_acceptance = None
            if origin_article_selection_stage_enabled(
                    origin_download, provider, metrics.get("success")):
                article_selection_acceptance = (
                    run_offline_article_selection_acceptance(
                        driver, state["origin"], result, provider))

            # Real overlay long-form memory bounds (onnx/mediapipe origin).
            long_form_memory_acceptance = None
            if origin_long_form_memory_stage_enabled(
                    origin_download, provider, metrics.get("success")):
                long_form_memory_acceptance = (
                    run_offline_long_form_memory_acceptance(
                        driver, state["origin"], result, provider))

            if origin_download and metrics.get("success"):
                # Close the active engine before Remove; no re-download may
                # occur and other-provider assets must not be modified.
                model_variant = "q8" if provider == "onnx" else "cpu"
                model_row = f'[data-variant="{provider}-{model_variant}"]'
                driver.find_element(
                    By.CSS_SELECTOR, model_row + " .model-remove").click()
                WebDriverWait(driver, 30).until(
                    lambda d: "Not installed" in d.find_element(
                        By.CSS_SELECTOR, model_row + " .model-status").text
                    and not d.find_element(
                        By.CSS_SELECTOR, model_row + " .model-remove").is_enabled()
                    and d.find_element(
                        By.CSS_SELECTOR, model_row + " .model-download").is_enabled()
                )
                removal = driver.execute_async_script("""
                    const [provider,variant,done]=arguments;
                    (async()=>{
                        if(navigator.onLine!==false)
                            throw Error('Firefox unexpectedly online during removal');
                        const [{ModelDataStore},{manifestForVariant,dictionaryManifest}]=
                            await Promise.all([
                                import('./model-data-store.js'),
                                import('./model-catalog.js')]);
                        const store=new ModelDataStore({
                            origin:browser.runtime.getURL('/'),cacheStorage:caches,
                            fetchImpl:()=>{throw Error('Removal must not fetch model data')},
                            responseClass:Response,streamClass:TransformStream});
                        const model=await store.status(manifestForVariant(provider,variant));
                        const otherProvider=provider==='onnx'?'mediapipe':'onnx';
                        const variants=provider==='onnx'?['cpu','gpu']:['q8'];
                        const otherStatus=await Promise.all(variants.map(
                            async v=>({variant:v,...await store.status(
                                manifestForVariant(otherProvider,v))})));
                        const dictionary=provider==='onnx'
                            ? await store.verifyAndPruneCorrupt(dictionaryManifest()):null;
                        return {model,otherProvider:otherStatus,networkOffline:true,
                            dictionaryStillVerified:dictionary?
                                dictionary.ready&&dictionary.removedAssets===0&&
                                dictionary.missingAssets===0:null};
                    })().then(done,e=>done({error:String(e)}));
                """, provider, model_variant)
                if (removal.get("error") or
                        removal.get("model", {}).get("ready") or
                        removal.get("model", {}).get("storedBytes") != 0 or
                        removal.get("otherProvider") !=
                        origin_model_acceptance["otherProviderBefore"] or
                        (provider == "onnx" and not
                         removal.get("dictionaryStillVerified"))):
                    raise RuntimeError("Firefox offline " + provider +
                                       " Remove affected other caches or left bytes: " +
                                       str(removal))
                origin_model_acceptance["offlineUiRemoval"] = removal
            result = {"status": "passed" if metrics.get("success") else "failed",
                "browser": driver.capabilities.get("browserVersion"), "extensionId": addon_id,
                "preflight": preflight, "provider": provider, provider: metrics,
                "dictionaryCacheAcceptance": dictionary_cache_acceptance,
                "dictionaryReloadAcceptance": dictionary_reload_acceptance,
                "dictionaryUiDownloadAcceptance": dictionary_ui_acceptance,
                "originDownload": origin_download,
                "originModelAcceptance": origin_model_acceptance,
                "onnxPlaybackAcceptance": playback_acceptance,
                "onnxOverlayAcceptance": overlay_acceptance,
                "mediapipeOverlayAcceptance": mediapipe_overlay_acceptance,
                "localBenchmarkAcceptance": benchmark_acceptance,
                "epubReaderAcceptance": epub_reader_acceptance,
                "articleSelectionAcceptance": article_selection_acceptance,
                "longFormMemoryAcceptance": long_form_memory_acceptance,
                "offlineAttempted": True,
                "offlineInference": metrics.get("success") is True,
                "cachePopulation": (
                    provider + " model downloaded through real Firefox UI from pinned HTTPS origin; no loopback preload"
                    if origin_download else
                    "model weights preloaded over authenticated loopback; dictionary tested with pinned HTTPS CORS/SRI and real Download/Cancel/Retry/Remove UI"),
                "scope": "Firefox/Linux MV3 offline " + provider +
                         " CPU synthesis; no subjective audio-quality acceptance"}
            print("FIREFOX REAL INFERENCE", json.dumps(result), flush=True)
            if not metrics.get("success"):
                raise RuntimeError("Firefox model-backed " + provider + " inference failed")
        except Exception as exc:
            result["status"] = "failed"
            result["error"] = str(exc)
            if isinstance(exc, FirefoxOriginModelVerificationError):
                # Preserve full typed cache-verifier results even if the
                # high-level model origin acceptance gate rejects the run.
                result["originModelAcceptance"] = {
                    **exc.report, "acceptancePassed": False}
            if "dictionary_cache_acceptance" in locals():
                result["dictionaryCacheAcceptance"] = dictionary_cache_acceptance
            if "dictionary_reload_acceptance" in locals():
                result["dictionaryReloadAcceptance"] = dictionary_reload_acceptance
            if "dictionary_ui_acceptance" in locals():
                result["dictionaryUiDownloadAcceptance"] = dictionary_ui_acceptance
            if "origin_model_acceptance" in locals() and origin_model_acceptance is not None:
                result["originModelAcceptance"] = origin_model_acceptance
            if "playback_acceptance" in locals() and playback_acceptance is not None:
                result["onnxPlaybackAcceptance"] = playback_acceptance
            if "overlay_acceptance" in locals() and overlay_acceptance is not None:
                result["onnxOverlayAcceptance"] = overlay_acceptance
            if ("mediapipe_overlay_acceptance" in locals() and
                    mediapipe_overlay_acceptance is not None):
                result["mediapipeOverlayAcceptance"] = mediapipe_overlay_acceptance
            if "benchmark_acceptance" in locals() and benchmark_acceptance is not None:
                result["localBenchmarkAcceptance"] = benchmark_acceptance
            if "epub_reader_acceptance" in locals() and epub_reader_acceptance is not None:
                result["epubReaderAcceptance"] = epub_reader_acceptance
            if ("article_selection_acceptance" in locals() and
                    article_selection_acceptance is not None):
                result["articleSelectionAcceptance"] = article_selection_acceptance
            if ("long_form_memory_acceptance" in locals() and
                    long_form_memory_acceptance is not None):
                result["longFormMemoryAcceptance"] = long_form_memory_acceptance
            raise
        finally:
            output.write_text(json.dumps(result, indent=2), encoding="utf-8")
            if driver:
                # The isolated temporary browser is discarded; no need to
                # restore network state or mask an underlying test failure.
                driver.quit()
            if server:
                server.shutdown()


if __name__ == "__main__":
    main()
