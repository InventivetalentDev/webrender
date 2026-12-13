const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const {resolveAllowed} = require("./src/net-guard");
const renderer = require("./src/renderer");

const PORT = Number(process.env.PORT) || 3026;
const RENDERS_DIR = path.resolve(process.env.RENDERS_DIR || path.join(__dirname, "renders"));
// Base URL the rendered images are served from (by a separate static server).
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "https://img.webrender.co/").replace(/\/?$/, "/");
// How many renders run at once, and how many more may wait for a slot.
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT) || 2;
const MAX_QUEUED = Number(process.env.MAX_QUEUED) || 4;
// Hard limit for a whole request, all sizes included.
const RENDER_TIMEOUT_MS = Number(process.env.RENDER_TIMEOUT_MS) || 30_000;
// Rendered images are deleted after this long, or sooner (oldest first) when
// the renders directory grows past RENDERS_MAX_BYTES.
const RENDER_MAX_AGE_MS = 60 * 60 * 1000;
const RENDERS_MAX_BYTES = (Number(process.env.RENDERS_MAX_MB) || 2048) * 1024 * 1024;

const LIMITS = {
    maxSizes: 3,
    minDimension: 100,
    maxDimension: 2560,
    maxDelay: 5,
    minScale: 0.5,
    maxScale: 2,
    maxHide: 10,
    maxSelectorLength: 200,
    maxUrlLength: 2048,
};
const FORMATS = {png: "png", jpg: "jpeg", jpeg: "jpeg", webp: "webp"};
const DEFAULT_SIZE = "1280x800";

fs.mkdirSync(RENDERS_DIR, {recursive: true});

class BadRequest extends Error {
}

function parseOptions(raw) {
    let input = raw ?? {};
    if (typeof input === "string") {
        try {
            input = JSON.parse(input);
        } catch (e) {
            throw new BadRequest("options is not valid JSON");
        }
    }
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
        throw new BadRequest("options must be an object");
    }

    const delay = Number(input.delay ?? 1);
    if (!Number.isFinite(delay) || delay < 0 || delay > LIMITS.maxDelay) {
        throw new BadRequest(`delay must be between 0 and ${LIMITS.maxDelay}`);
    }
    const scale = Number(input.scale ?? 1);
    if (!Number.isFinite(scale) || scale < LIMITS.minScale || scale > LIMITS.maxScale) {
        throw new BadRequest(`scale must be between ${LIMITS.minScale} and ${LIMITS.maxScale}`);
    }
    // Own properties only: inherited ones such as "constructor" would pass a
    // plain lookup and produce files that cleanup() doesn't recognise.
    const formatKey = String(input.format ?? "png").toLowerCase();
    const format = Object.hasOwn(FORMATS, formatKey) ? FORMATS[formatKey] : null;
    if (!format) throw new BadRequest(`format must be one of ${Object.keys(FORMATS).join(", ")}`);

    const selector = String(input.selector ?? "html");
    if (selector.length > LIMITS.maxSelectorLength) throw new BadRequest("selector is too long");

    const hide = input.hide == null ? [] : (Array.isArray(input.hide) ? input.hide : [input.hide]).map(String);
    if (hide.length > LIMITS.maxHide || hide.some((s) => s.length > LIMITS.maxSelectorLength)) {
        throw new BadRequest(`hide takes at most ${LIMITS.maxHide} selectors`);
    }

    let sizes = input.sizes;
    if (sizes == null || sizes === "") {
        sizes = input.width && input.height ? [`${input.width}x${input.height}`] : [DEFAULT_SIZE];
    }
    if (!Array.isArray(sizes)) sizes = [sizes];
    if (sizes.length === 0 || sizes.length > LIMITS.maxSizes) {
        throw new BadRequest(`sizes takes 1 to ${LIMITS.maxSizes} entries`);
    }
    sizes = sizes.map((s) => {
        const m = String(s).match(/^(\d{2,5})x(\d{2,5})$/);
        if (!m) throw new BadRequest(`Invalid size "${s}", expected WIDTHxHEIGHT such as ${DEFAULT_SIZE}`);
        const width = Number(m[1]), height = Number(m[2]);
        for (const d of [width, height]) {
            if (d < LIMITS.minDimension || d > LIMITS.maxDimension) {
                throw new BadRequest(`Size dimensions must be between ${LIMITS.minDimension} and ${LIMITS.maxDimension}`);
            }
        }
        if (width * height * scale * scale > renderer.MAX_PIXELS) {
            throw new BadRequest(`Size ${s} at scale ${scale} is too large`);
        }
        return {width, height};
    });

    return {
        delay,
        scale,
        format,
        selector,
        hide,
        sizes,
        crop: Boolean(input.crop),
        transparent: Boolean(input.transparent),
    };
}

async function checkUrl(raw) {
    if (typeof raw !== "string" || raw.length === 0) throw new BadRequest("Missing URL");
    if (raw.length > LIMITS.maxUrlLength) throw new BadRequest("URL is too long");
    let url;
    try {
        url = new URL(raw);
    } catch (e) {
        throw new BadRequest("Invalid URL");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new BadRequest("Invalid URL");
    try {
        await resolveAllowed(url.hostname);
    } catch (e) {
        // Same answer for "blocked" and "does not resolve", so the API can't be
        // used to probe which internal hostnames exist.
        throw new BadRequest("URL is not reachable");
    }
    return url.href;
}

// Counting semaphore with a bounded wait queue. A waiting request that is
// aborted leaves the queue straight away.
let running = 0;
const waiting = [];

function acquireSlot(signal) {
    if (running < MAX_CONCURRENT) {
        running++;
        return Promise.resolve();
    }
    if (waiting.length >= MAX_QUEUED) return null;
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            const i = waiting.indexOf(grant);
            if (i >= 0) waiting.splice(i, 1);
            reject(signal.reason);
        };
        const grant = () => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        };
        signal.addEventListener("abort", onAbort, {once: true});
        waiting.push(grant);
    });
}

function releaseSlot() {
    const next = waiting.shift();
    if (next) next();
    else running--;
}

const app = express();
app.disable("x-powered-by");

app.use((req, res, next) => {
    res.header("Access-Control-Allow-Origin", "*");
    if (req.method === "OPTIONS") {
        res.header("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
        res.header("Access-Control-Allow-Headers", "X-Requested-With, Accept, Content-Type, Origin");
        return res.sendStatus(204);
    }
    next();
});
app.use(express.urlencoded({extended: false, limit: "16kb"}));
app.use(express.json({limit: "16kb"}));

app.get("/", (req, res) => {
    res.send("Hi!");
});

app.all("/render", async (req, res) => {
    const client = req.get("x-real-ip") || req.ip;
    const params = {...req.body, ...req.query};
    let url, options;
    try {
        url = await checkUrl(params.url);
        options = parseOptions(params.options);
    } catch (e) {
        if (e instanceof BadRequest) return res.status(400).json({error: e.message});
        throw e;
    }
    // The client may have left while the URL was being checked.
    if (res.destroyed) return;
    const redirect = Boolean(params.redirect) && !["false", "0"].includes(String(params.redirect));

    // Abort when the client goes away or the deadline passes. Both close the
    // render's browser context, which stops all of its work in Chrome.
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(new Error("Render timed out")), RENDER_TIMEOUT_MS);
    res.on("close", () => {
        if (!res.writableFinished) controller.abort(new Error("Client disconnected"));
    });

    const slot = acquireSlot(controller.signal);
    if (!slot) {
        clearTimeout(deadline);
        return res.status(429).json({error: "Too many renders in progress, try again later"});
    }
    try {
        await slot;
    } catch (e) {
        clearTimeout(deadline);
        if (!res.destroyed) res.status(504).json({error: "Render timed out"});
        return;
    }

    const start = Date.now();
    console.log(`Render ${url} from ${client}`);
    try {
        controller.signal.throwIfAborted();
        if (rendersBytes > RENDERS_MAX_BYTES) cleanup();
        const files = await renderer.render(url, {...options, timeoutMs: RENDER_TIMEOUT_MS}, RENDERS_DIR, controller.signal);
        for (const f of files) rendersBytes += f.bytes;
        console.log(`Rendered ${url} in ${Date.now() - start}ms`);
        const images = files.map((f) => PUBLIC_BASE_URL + f.name);
        if (redirect) return res.redirect(images[0]);
        res.json({
            url,
            image: images[0],
            images,
            options: {...options, sizes: options.sizes.map((s) => `${s.width}x${s.height}`)},
        });
    } catch (e) {
        console.warn(`Render of ${url} failed after ${Date.now() - start}ms: ${e.message}`);
        if (res.headersSent || res.destroyed) return;
        if (e instanceof renderer.UserError) return res.status(400).json({error: e.message});
        if (controller.signal.aborted) return res.status(504).json({error: "Render timed out"});
        res.status(502).json({error: "Render failed"});
    } finally {
        clearTimeout(deadline);
        releaseSlot();
    }
});

app.get("/renders/:file", (req, res) => {
    res.redirect(PUBLIC_BASE_URL + encodeURIComponent(req.params.file));
});

app.use((err, req, res, next) => {
    console.error(err);
    if (res.headersSent) return;
    res.status(err.status && err.status < 500 ? err.status : 500).json({error: "Internal error"});
});

// Bytes in RENDERS_DIR: recounted by cleanup(), increased after each render.
let rendersBytes = 0;

function cleanup() {
    const cutoff = Date.now() - RENDER_MAX_AGE_MS;
    const files = [];
    for (const name of fs.readdirSync(RENDERS_DIR)) {
        if (!/\.(png|jpg|webp)$/.test(name)) continue;
        const file = path.join(RENDERS_DIR, name);
        try {
            const st = fs.statSync(file);
            files.push({file, mtime: st.mtimeMs, size: st.size});
        } catch (e) {
            // Removed by someone else in the meantime.
        }
    }
    files.sort((a, b) => a.mtime - b.mtime);
    let total = files.reduce((sum, f) => sum + f.size, 0);
    let removed = 0;
    for (const f of files) {
        if (f.mtime >= cutoff && total <= RENDERS_MAX_BYTES * 0.8) break;
        try {
            fs.unlinkSync(f.file);
            total -= f.size;
            removed++;
        } catch (e) {
            // Removed by someone else in the meantime.
        }
    }
    rendersBytes = total;
    if (removed > 0) console.log(`Removed ${removed} old renders`);
}

cleanup();
setInterval(cleanup, 60 * 1000).unref();

const server = app.listen(PORT, () => {
    console.log(`Node ${process.version}, listening on *:${PORT}`);
});

function shutdown() {
    renderer.shutdown();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
