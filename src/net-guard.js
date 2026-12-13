// Network guard: decides which addresses the renderer may connect to, and runs
// the local forward proxy that Chrome must send all its traffic through.
//
// Checking the URL before rendering is not enough: a page can redirect, load
// subresources or open WebSockets to internal hosts, and a hostname can resolve
// to a public address once and a private one later (DNS rebinding). The proxy
// resolves every hostname itself, checks the resulting address and connects to
// that exact address, so Chrome never picks the address on its own.

const dns = require("node:dns/promises");
const http = require("node:http");
const net = require("node:net");

const blocked = new net.BlockList();
// IPv4 ranges that are not on the public internet (RFC 6890 and friends).
for (const [addr, prefix] of [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10], // carrier-grade NAT
    ["127.0.0.0", 8],
    ["169.254.0.0", 16], // link-local, includes cloud metadata endpoints
    ["172.16.0.0", 12], // includes Docker's default bridge networks
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.88.99.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4], // multicast
    ["240.0.0.0", 4], // reserved and broadcast
]) {
    blocked.addSubnet(addr, prefix, "ipv4");
}
for (const [addr, prefix] of [
    ["::", 128],
    ["::1", 128],
    ["64:ff9b::", 96], // NAT64, can embed private IPv4 addresses
    ["100::", 64],
    ["2001:db8::", 32],
    ["fc00::", 7], // unique local
    ["fe80::", 10], // link-local
    ["ff00::", 8], // multicast
]) {
    blocked.addSubnet(addr, prefix, "ipv6");
}

// Extra addresses or CIDR ranges from BLOCKED_ADDRESSES (comma-separated), such
// as the host's own public IPs and other servers that trust it. Services on
// those (databases, admin panels) are reachable over public addresses too.
for (const entry of (process.env.BLOCKED_ADDRESSES || "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const [addr, prefix] = entry.split("/");
    const type = net.isIP(addr) === 6 ? "ipv6" : "ipv4";
    if (net.isIP(addr) === 0) throw new Error(`Invalid BLOCKED_ADDRESSES entry: ${entry}`);
    if (prefix === undefined) blocked.addAddress(addr, type);
    else blocked.addSubnet(addr, Number(prefix), type);
}

function isAllowedAddress(ip) {
    const family = net.isIP(ip);
    if (family === 0) return false;
    if (family === 6) {
        const lower = ip.toLowerCase();
        // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d) forms
        // reach IPv4 hosts, so check the embedded IPv4 address instead.
        const mapped = lower.match(/^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/);
        if (mapped) return isAllowedAddress(mapped[1]);
        if (lower.startsWith("::ffff:")) return false;
        return !blocked.check(ip, "ipv6");
    }
    return !blocked.check(ip, "ipv4");
}

class BlockedTargetError extends Error {
}

const DNS_TIMEOUT_MS = 5000;
// c-ares resolver: unlike dns.lookup() it does not occupy libuv's small thread
// pool, so hostnames whose DNS never answers can't stall file writes and other
// lookups. It also ignores /etc/hosts, which is fine here.
const resolver = new dns.Resolver({timeout: 2000, tries: 2});

async function lookupAll(host) {
    const [v4, v6] = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
    // IPv4 first: the container may have no IPv6 route.
    return [
        ...(v4.status === "fulfilled" ? v4.value : []),
        ...(v6.status === "fulfilled" ? v6.value : []),
    ].map((address) => ({address}));
}
// Upstream connections with no traffic for this long are closed.
const SOCKET_IDLE_MS = 60_000;

// Resolves a hostname and returns one address that is safe to connect to.
// Fails if any resolved address is blocked, so a hostname cannot mix public and
// private records to slip through.
async function resolveAllowed(hostname) {
    const host = hostname.replace(/^\[|\]$/g, "");
    let addresses;
    if (net.isIP(host)) {
        addresses = [{address: host}];
    } else {
        let timer;
        addresses = await Promise.race([
            lookupAll(host),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new BlockedTargetError(`${hostname} lookup timed out`)), DNS_TIMEOUT_MS);
            }),
        ]).finally(() => clearTimeout(timer));
    }
    if (addresses.length === 0) {
        throw new BlockedTargetError(`${hostname} does not resolve`);
    }
    for (const {address} of addresses) {
        if (!isAllowedAddress(address)) {
            throw new BlockedTargetError(`${hostname} resolves to a blocked address`);
        }
    }
    return addresses[0].address;
}

// Starts an HTTP forward proxy on 127.0.0.1 and resolves to its port. Chrome
// sends plain HTTP requests as absolute URLs and HTTPS and WebSocket traffic as
// CONNECT tunnels; both are checked with resolveAllowed() before connecting.
function startProxy() {
    const server = http.createServer(async (req, res) => {
        let target;
        try {
            target = new URL(req.url);
            if (target.protocol !== "http:") throw new BlockedTargetError("unsupported protocol");
        } catch (e) {
            res.writeHead(400).end();
            return;
        }
        let ip;
        try {
            ip = await resolveAllowed(target.hostname);
        } catch (e) {
            res.writeHead(403).end();
            return;
        }
        if (res.destroyed) return;
        const upstream = http.request({
            host: ip,
            port: target.port || 80,
            method: req.method,
            path: target.pathname + target.search,
            headers: {...req.headers, host: target.host},
            setHost: false,
        }, (upRes) => {
            // Node's client accepts status codes below 100, but writeHead()
            // throws on them, which would crash the process.
            if (upRes.statusCode < 100 || upRes.statusCode > 599) {
                upRes.destroy();
                res.writeHead(502).end();
                return;
            }
            res.writeHead(upRes.statusCode, upRes.rawHeaders);
            upRes.pipe(res);
        });
        upstream.setTimeout(SOCKET_IDLE_MS, () => upstream.destroy());
        upstream.on("error", () => res.destroy());
        // An upstream that closes mid-body emits "close" but not "error".
        upstream.on("close", () => {
            if (!res.writableFinished) res.destroy();
        });
        res.on("close", () => upstream.destroy());
        req.pipe(upstream);
    });

    server.on("connect", async (req, clientSocket, head) => {
        clientSocket.on("error", () => {});
        let hostname, port;
        try {
            // CONNECT targets are always host:port. The port is taken from the
            // raw string, because URL() drops a port equal to the default (80).
            const m = req.url.match(/^(.+):(\d{1,5})$/);
            if (!m) throw new Error("bad target");
            hostname = new URL(`http://${m[1]}`).hostname;
            port = Number(m[2]);
            if (port < 1 || port > 65535) throw new Error("bad port");
        } catch (e) {
            clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
            return;
        }
        let ip;
        try {
            ip = await resolveAllowed(hostname);
        } catch (e) {
            clientSocket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
            return;
        }
        if (clientSocket.destroyed) return;
        const upstream = net.connect(port, ip, () => {
            clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            if (head && head.length) upstream.write(head);
            upstream.pipe(clientSocket);
            clientSocket.pipe(upstream);
        });
        upstream.setTimeout(SOCKET_IDLE_MS, () => upstream.destroy());
        upstream.on("error", () => clientSocket.destroy());
        upstream.on("close", () => clientSocket.destroy());
        clientSocket.on("close", () => upstream.destroy());
    });

    return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            server.on("error", (e) => console.warn(`Proxy error: ${e.message}`));
            resolve(server.address().port);
        });
    });
}

module.exports = {isAllowedAddress, resolveAllowed, startProxy, BlockedTargetError};
