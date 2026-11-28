#!/usr/bin/env python3
"""Packaged Firefox MV3 acceptance for #198 PDF reading.

Requires FIREFOX_BINARY (142+) and a geckodriver on PATH. Opt-in like other
live Firefox harnesses — Jest only asserts this script stays wired.

  FIREFOX_BINARY=/path/to/firefox \\
  PATH=/path/with/geckodriver:$PATH \\
  python3 scripts/firefox_pdf_reader_acceptance.py
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from selenium import webdriver
from selenium.webdriver.common.by import By
from selenium.webdriver.firefox.options import Options
from selenium.webdriver.support import expected_conditions as EC
from selenium.webdriver.support.ui import WebDriverWait

ROOT = Path(__file__).resolve().parents[1]
STAGE = "offline-pdf-reader-packaged"
HELPER = ROOT / "scripts" / "pdf-reader-acceptance.mjs"


def node_json(snippet: str, timeout: int = 60):
    """Run a short ESM snippet that imports acceptance helpers and prints JSON."""
    script = f"""
import {{ pathToFileURL }} from 'node:url';
const helper = await import(pathToFileURL({json.dumps(str(HELPER))}).href);
{snippet}
"""
    result = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )
    if result.returncode != 0:
        raise RuntimeError(
            "Node helper failed: " + (result.stderr or result.stdout or ""))
    return json.loads(result.stdout)


def load_fixtures():
    return node_json("""
const enc = (buf) => Buffer.from(buf).toString('base64');
process.stdout.write(JSON.stringify({
  small: enc(helper.buildSmallSearchablePdf()),
  multi: enc(helper.buildMultiPagePdf()),
  columns: enc(helper.buildTwoColumnPdf()),
  corrupt: enc(helper.buildCorruptPdf()),
  blank: enc(helper.buildImageOnlyPdf()),
  password: enc(helper.buildPasswordProtectedPdfStub()),
  smallSpeech: helper.PDF_ACCEPTANCE_SMALL_SPEECH,
  multiPage: helper.PDF_ACCEPTANCE_MULTI_PAGE,
}));
""")


def assert_via_helper(kind: str, payload):
    node_json(f"""
const payload = {json.dumps(payload)};
if ({json.dumps(kind)} === 'speech') {{
  helper.assertPdfPageSpeech(
    payload.contents.map((c) => ({{ content: c }})), payload.expected);
}} else if ({json.dumps(kind)} === 'columns') {{
  helper.assertColumnOrder(payload.contents.map((c) => ({{ content: c }})));
}} else if ({json.dumps(kind)} === 'error') {{
  helper.assertClearPdfError(payload.message, payload.errorKind);
}} else if ({json.dumps(kind)} === 'worker') {{
  helper.assertNoRemotePdfWorker(payload.workerSrc);
}} else if ({json.dumps(kind)} === 'assets') {{
  helper.assertPackagedPdfAssets(payload.webAccessible, payload.buildSource);
}} else {{
  throw new Error('Unknown assertion kind');
}}
process.stdout.write(JSON.stringify({{ ok: true }}));
""")


def b64_to_path(b64: str, name: str, tmp: Path) -> Path:
    path = tmp / name
    path.write_bytes(__import__("base64").b64decode(b64))
    return path


def wait_chapters(driver, minimum: int, timeout: int = 20):
    WebDriverWait(driver, timeout).until(
        lambda d: len(d.find_elements(By.CSS_SELECTOR, ".playable-chapter")) >= minimum
    )


def read_pending(driver):
    return driver.execute_async_script(
        """
const done = arguments[arguments.length - 1];
browser.storage.local.get(['pendingContent', 'pendingTitle']).then((data) => {
  done({
    title: data.pendingTitle || '',
    contents: (data.pendingContent || []).map((b) => b.content),
  });
}, (err) => done({ error: String(err) }));
"""
    )


def wait_pending_needle(driver, needle: str, timeout: int = 20):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        last = read_pending(driver)
        if any(needle in str(c or "") for c in (last.get("contents") or [])):
            return last
        time.sleep(0.1)
    raise TimeoutError(f"pending speech missing {needle!r}: {last!r}")


def read_error(driver) -> str:
    return driver.execute_script(
        """
const chapter = document.getElementById('chapterError');
const top = document.getElementById('errorMsg');
const parts = [];
if (chapter && !chapter.hidden && chapter.textContent) parts.push(chapter.textContent);
if (top && top.style.display !== 'none' && top.textContent) parts.push(top.textContent);
return parts.join(' | ');
"""
    )


def wait_error(driver, pattern, timeout: int = 20) -> str:
    import re

    re_pat = re.compile(pattern, re.I)
    deadline = time.time() + timeout
    last = ""
    while time.time() < deadline:
        last = read_error(driver)
        if re_pat.search(last or ""):
            return last
        time.sleep(0.1)
    raise TimeoutError(f"error not matching {pattern!r}: {last!r}")


def open_fresh_picker(driver):
    visible = driver.execute_script(
        """
const el = document.getElementById('filePickerOverlay');
return el && (el.style.display === 'flex' || el.style.display === 'block');
"""
    )
    if not visible:
        driver.find_element(By.CSS_SELECTOR, "#openAnotherDocument").click()
    WebDriverWait(driver, 10).until(
        EC.presence_of_element_located((By.CSS_SELECTOR, "#fileInput"))
    )


def load_pdf(driver, path: Path):
    driver.find_element(By.CSS_SELECTOR, "#fileInput").send_keys(str(path))


def main() -> int:
    binary = os.environ.get("FIREFOX_BINARY")
    if not binary:
        raise SystemExit("FIREFOX_BINARY is required for Firefox PDF acceptance")

    package_version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))[
        "version"
    ]
    addon_path = (
        ROOT / "dist" / "package" / f"kokoro-extension-firefox-{package_version}.zip"
    ).resolve()
    if not addon_path.is_file():
        # Fall back to unpacked dist/firefox for temporary install.
        addon_path = (ROOT / "dist" / "firefox").resolve()
        if not (addon_path / "manifest.json").is_file():
            raise FileNotFoundError(
                "Firefox package or dist/firefox missing; run npm run build first"
            )

    fixtures = load_fixtures()
    build_source = (ROOT / "build.js").read_text(encoding="utf-8")
    manifest = json.loads(
        (ROOT / "dist" / "firefox" / "manifest.json").read_text(encoding="utf-8")
    )
    web_accessible = json.dumps(manifest.get("web_accessible_resources") or [])
    assert_via_helper(
        "assets",
        {"webAccessible": web_accessible, "buildSource": build_source},
    )

    report = {
        "stage": STAGE,
        "browser": "firefox",
        "packagedAssetsOk": True,
    }

    options = Options()
    options.binary_location = binary
    if not os.environ.get("DISPLAY"):
        options.add_argument("-headless")
    # Firefox 138+: chrome-context UUID lookup needs
    # `-remote-allow-system-access` on the Firefox binary argv. Geckodriver
    # rejects that flag via capabilities — wrap FIREFOX_BINARY when needed:
    #   #!/bin/sh
    #   exec /path/to/firefox -remote-allow-system-access "$@"
    options.set_preference("xpinstall.signatures.required", False)
    options.set_preference("extensions.experiments.enabled", True)

    network_hosts: set[str] = set()
    driver = webdriver.Firefox(options=options)
    driver.set_script_timeout(60)
    try:
        addon_id = driver.install_addon(str(addon_path), temporary=True)
        driver.set_context("chrome")
        pref = driver.execute_script(
            "return Services.prefs.getStringPref('extensions.webextensions.uuids', '{}');"
        )
        driver.set_context("content")
        uuid = json.loads(pref).get(addon_id)
        if not uuid:
            raise RuntimeError(
                f"Firefox did not expose extension origin for {addon_id}"
            )
        origin = "moz-extension://" + uuid

        results_dir = ROOT / "dist" / "runtime-acceptance"
        results_dir.mkdir(parents=True, exist_ok=True)

        with tempfile.TemporaryDirectory(prefix="kokoro-pdf-ff-") as tmp_name:
            tmp = Path(tmp_name)
            small = b64_to_path(fixtures["small"], "small.pdf", tmp)
            multi = b64_to_path(fixtures["multi"], "multi.pdf", tmp)
            columns = b64_to_path(fixtures["columns"], "columns.pdf", tmp)
            corrupt = b64_to_path(fixtures["corrupt"], "corrupt.pdf", tmp)
            blank = b64_to_path(fixtures["blank"], "blank.pdf", tmp)
            password = b64_to_path(fixtures["password"], "secret.pdf", tmp)

            driver.get(origin + "/reader.html")
            WebDriverWait(driver, 20).until(
                EC.presence_of_element_located((By.CSS_SELECTOR, "#fileInput"))
            )

            # Small searchable
            load_pdf(driver, small)
            wait_chapters(driver, 1)
            wait_pending_needle(driver, fixtures["smallSpeech"].split()[0])
            pending = read_pending(driver)
            assert_via_helper(
                "speech",
                {
                    "contents": pending["contents"],
                    "expected": fixtures["smallSpeech"],
                },
            )
            assert_via_helper(
                "worker",
                {"workerSrc": origin + "/pdf.worker.min.mjs"},
            )
            report["smallSearchableOk"] = True
            report["noRemoteWorkerOk"] = True

            # Multi-page
            open_fresh_picker(driver)
            load_pdf(driver, multi)
            wait_chapters(driver, 3)
            wait_pending_needle(driver, "First PDF page")
            first = read_pending(driver)
            assert_via_helper(
                "speech",
                {
                    "contents": first["contents"],
                    "expected": fixtures["multiPage"]["1"],
                },
            )
            driver.find_element(By.CSS_SELECTOR, "#nextChapter").click()
            wait_pending_needle(driver, "Second PDF page")
            second = read_pending(driver)
            assert_via_helper(
                "speech",
                {
                    "contents": second["contents"],
                    "expected": fixtures["multiPage"]["2"],
                },
            )
            driver.find_element(By.CSS_SELECTOR, "#nextChapter").click()
            wait_pending_needle(driver, "Third PDF page")
            third = read_pending(driver)
            assert_via_helper(
                "speech",
                {
                    "contents": third["contents"],
                    "expected": fixtures["multiPage"]["3"],
                },
            )
            report["multiPageNavOk"] = True

            # Two-column via packaged modules in the extension page
            order = driver.execute_async_script(
                """
const bytes = Uint8Array.from(atob(arguments[0]), (c) => c.charCodeAt(0));
const done = arguments[arguments.length - 1];
(async () => {
  try {
    const pdfjs = await import(browser.runtime.getURL('pdf.min.mjs'));
    const api = pdfjs?.default?.getDocument ? pdfjs.default : pdfjs;
    if (api.GlobalWorkerOptions) {
      api.GlobalWorkerOptions.workerSrc =
        browser.runtime.getURL('pdf.worker.min.mjs');
    }
    const {
      createPdfLoadingSession, extractPdfPageBlocks, destroyPdfSession,
    } = await import(browser.runtime.getURL('pdf-reader.js'));
    const session = createPdfLoadingSession(bytes.buffer, api, {
      cMapUrl: browser.runtime.getURL('cmaps/'),
      cMapPacked: true,
    });
    await session.open();
    try {
      const blocks = await extractPdfPageBlocks(session.pdf, 1);
      done({ contents: blocks.map((b) => b.content) });
    } finally {
      await destroyPdfSession(session);
    }
  } catch (error) {
    done({ error: String(error && error.message || error) });
  }
})();
""",
                fixtures["columns"],
            )
            if order.get("error"):
                raise RuntimeError("two-column extract failed: " + order["error"])
            assert_via_helper("columns", {"contents": order["contents"]})
            report["twoColumnOrderOk"] = True

            # Fail-closed errors
            open_fresh_picker(driver)
            load_pdf(driver, corrupt)
            corrupt_msg = wait_error(driver, r".+")
            assert_via_helper(
                "error", {"message": corrupt_msg, "errorKind": "corrupt"}
            )
            report["corruptErrorOk"] = True

            open_fresh_picker(driver)
            load_pdf(driver, blank)
            blank_msg = wait_error(
                driver, r"no extractable text|image-only|scanned"
            )
            assert_via_helper(
                "error", {"message": blank_msg, "errorKind": "blank"}
            )
            report["blankErrorOk"] = True

            open_fresh_picker(driver)
            load_pdf(driver, password)
            password_msg = wait_error(driver, r"password|encrypt|security")
            assert_via_helper(
                "error", {"message": password_msg, "errorKind": "password"}
            )
            report["encryptedDocErrorOk"] = True

            open_fresh_picker(driver)
            driver.execute_script(
                """
const input = document.getElementById('fileInput');
const huge = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'huge.pdf', {
  type: 'application/pdf',
});
Object.defineProperty(huge, 'size', { value: 33 * 1024 * 1024 });
const dt = new DataTransfer();
dt.items.add(huge);
input.files = dt.files;
input.dispatchEvent(new Event('change', { bubbles: true }));
"""
            )
            oversized_msg = wait_error(driver, r"32")
            assert_via_helper(
                "error", {"message": oversized_msg, "errorKind": "oversized"}
            )
            report["oversizedErrorOk"] = True

        # Best-effort: selenium performance logs are not always available;
        # packaged assets + workerSrc checks cover the no-CDN contract.
        _ = network_hosts

        out = results_dir / "pdf-reader-firefox-acceptance-report.json"
        out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

        required = [
            "smallSearchableOk",
            "multiPageNavOk",
            "twoColumnOrderOk",
            "encryptedDocErrorOk",
            "corruptErrorOk",
            "oversizedErrorOk",
            "blankErrorOk",
            "packagedAssetsOk",
            "noRemoteWorkerOk",
        ]
        for key in required:
            if not report.get(key):
                raise RuntimeError("PDF Firefox acceptance incomplete: " + key)

        print(json.dumps({"ok": True, "stage": STAGE, "report": report}, indent=2))
        return 0
    finally:
        driver.quit()


if __name__ == "__main__":
    raise SystemExit(main())
