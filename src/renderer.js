// Takes screenshots with one shared headless Chrome.
//
// Every render gets its own browser context, which is always closed in a
// `finally`. If closing hangs, or a render does not stop within 5 s of its
// deadline or client disconnect, the whole Chrome process group is killed and a
// fresh Chrome starts with the next render.

const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const puppeteer = require("puppeteer-core");
const {startProxy} = require("./net-guard");

const CHROME_PATH = process.env.CHROME_PATH || "/usr/bin/chromium";
const USER_AGENT = "Webrender.co Bot";
// Restart Chrome after this many renders to stop slow memory growth.
const RENDERS_PER_BROWSER = 50;
// Full-page screenshots are cut off at this height in CSS pixels, or earlier
// so the image stays within MAX_PIXELS.
const MAX_PAGE_HEIGHT = 8000;
const MAX_PIXELS = 16_000_000;
// Larger images are refused rather than written to disk.
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

let proxyPort = null;
// The browser new renders go to. Each entry tracks one Chrome process:
// {promise, browser, active, renders, dead}. A retired entry is no longer
// `current` and is killed once its last active render finishes.
let current = null;

async function launchBrowser(entry) {
    if (proxyPort === null) proxyPort = await startProxy();
    const browser = await puppeteer.launch({
        executablePath: CHROME_PATH,
        headless: true,
        // Upper bound for any single DevTools call, so a stuck Chrome makes
        // calls fail instead of hanging for puppeteer's default 3 minutes.
        protocolTimeout: 45_000,
        args: [
            // The container is the sandbox; see the README for why.
            "--no-sandbox",
            "--disable-dev-shm-usage",
            "--disable-gpu",
            "--disable-extensions",
            "--disable-background-networking",
            "--disable-sync",
            "--no-first-run",
            "--mute-audio",
            `--proxy-server=http://127.0.0.1:${proxyPort}`,
            // Chrome skips the proxy for localhost by default; send it through
            // the proxy too so it gets refused there.
            "--proxy-bypass-list=<-loopback>",
            // UDP can't go through the proxy: no QUIC (this also stops
            // WebTransport). WebRTC is limited by chromium-policy.json.
            "--disable-quic",
        ],
    });
    entry.browser = browser;
    // Losing the DevTools connection does not stop Chrome, so kill it.
    browser.on("disconnected", () => killEntry(entry));
    if (entry.dead) killEntry(entry);
    return browser;
}

function getEntry() {
    if (!current) {
        const entry = {browser: null, active: 0, renders: 0, dead: false};
        entry.promise = launchBrowser(entry).catch((e) => {
            killEntry(entry);
            throw e;
        });
        current = entry;
    }
    return current;
}

function killEntry(entry) {
    entry.dead = true;
    if (current === entry) current = null;
    const proc = entry.browser && entry.browser.process();
    if (proc && proc.exitCode === null && proc.signalCode === null) {
        // Puppeteer starts Chrome in its own process group; kill the whole
        // group so renderer and helper processes go too.
        try {
            process.kill(-proc.pid, "SIGKILL");
        } catch (e) {
            proc.kill("SIGKILL");
        }
    }
}

// Renders `url` once per size and writes the images to `outDir`.
// `signal` aborts the render (client disconnect or deadline).
// Returns [{name, bytes}] in the order of `opts.sizes`.
async function render(url, opts, outDir, signal) {
    const entry = getEntry();
    entry.active++;
    entry.renders++;
    // Send later renders to a fresh Chrome; this one is killed when idle.
    if (entry.renders >= RENDERS_PER_BROWSER && current === entry) current = null;

    let context = null;
    let graceTimer = null;
    const onAbort = () => {
        if (context) context.close().catch(() => {});
        // If the render does not wind down within 5 s, Chrome is stuck.
        graceTimer = setTimeout(() => killEntry(entry), 5000);
    };
    signal.addEventListener("abort", onAbort, {once: true});
    try {
        const browser = await entry.promise;
        context = await browser.createBrowserContext();
        const files = [];
        for (const size of opts.sizes) {
            signal.throwIfAborted();
            files.push(await renderSize(context, url, size, opts, outDir, signal));
        }
        return files;
    } finally {
        signal.removeEventListener("abort", onAbort);
        clearTimeout(graceTimer);
        if (context) {
            const closed = await Promise.race([
                context.close().then(() => true, () => true),
                new Promise((r) => setTimeout(() => r(false), 5000)),
            ]);
            if (!closed) killEntry(entry);
        }
        entry.active--;
        if (entry.active === 0 && current !== entry) killEntry(entry);
    }
}

async function renderSize(context, url, size, opts, outDir, signal) {
    const page = await context.newPage();
    await page.setUserAgent(USER_AGENT);
    await page.setViewport({width: size.width, height: size.height, deviceScaleFactor: opts.scale});
    page.setDefaultTimeout(opts.timeoutMs);

    const response = await page.goto(url, {waitUntil: "networkidle2", timeout: opts.timeoutMs});
    if (!response) throw new Error("No response");

    if (opts.delay > 0) {
        await new Promise((resolve, reject) => {
            const onAbort = () => {
                clearTimeout(t);
                reject(signal.reason);
            };
            const t = setTimeout(() => {
                signal.removeEventListener("abort", onAbort);
                resolve();
            }, opts.delay * 1000);
            signal.addEventListener("abort", onAbort, {once: true});
        });
    }

    if (opts.hide.length > 0) {
        await page.addStyleTag({
            content: opts.hide.map((s) => `${s}{visibility:hidden !important}`).join("\n"),
        }).catch(() => {});
    }

    const screenshotOptions = {
        type: opts.format,
        omitBackground: opts.transparent && opts.format !== "jpeg",
        captureBeyondViewport: false,
    };

    let target = page;
    if (opts.selector && opts.selector !== "html") {
        target = await page.$(opts.selector);
        if (!target) throw new UserError(`Selector not found: ${opts.selector}`);
        const box = await target.boundingBox();
        if (!box || box.width < 1 || box.height < 1) {
            throw new UserError(`Selected element is not visible: ${opts.selector}`);
        }
        // Capture the whole element, not just the part inside the viewport, but
        // within the same limits as full-page screenshots. The clip is relative
        // to the element.
        const width = Math.min(Math.ceil(box.width), MAX_PAGE_HEIGHT);
        screenshotOptions.clip = {
            x: 0, y: 0, width,
            height: Math.min(Math.ceil(box.height), MAX_PAGE_HEIGHT,
                Math.floor(MAX_PIXELS / (width * opts.scale * opts.scale))),
        };
        screenshotOptions.captureBeyondViewport = true;
    } else if (!opts.crop) {
        const height = await page.evaluate(() => Math.max(
            document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0));
        screenshotOptions.clip = {
            x: 0, y: 0, width: size.width,
            height: Math.min(Math.max(height, size.height), MAX_PAGE_HEIGHT,
                Math.floor(MAX_PIXELS / (size.width * opts.scale * opts.scale))),
        };
        screenshotOptions.captureBeyondViewport = true;
    }

    const buffer = await target.screenshot(screenshotOptions);
    if (buffer.length > MAX_IMAGE_BYTES) throw new UserError("Rendered image is too large");
    const ext = opts.format === "jpeg" ? "jpg" : opts.format;
    const name = `${Date.now()}_${crypto.randomBytes(6).toString("hex")}-${size.width}x${size.height}.${ext}`;
    await fs.writeFile(path.join(outDir, name), buffer, {mode: 0o644});
    await page.close().catch(() => {});
    return {name, bytes: buffer.length};
}

// Errors caused by the request (bad selector etc.), reported to the client.
class UserError extends Error {
}

function shutdown() {
    if (current) killEntry(current);
}

module.exports = {render, shutdown, UserError, MAX_PIXELS};
