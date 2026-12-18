// SPDX-License-Identifier: AGPL-3.0-or-later
#include "web.h"

#include <stdio.h>
#include <string.h>
#include <strings.h>

/* ---- SHA-1 (FIPS 180-4), for the WebSocket handshake only ---------------------------------- */

static uint32_t rol(uint32_t x, int n) { return x << n | x >> (32 - n); }

static void sha1_block(uint32_t h[5], const uint8_t *p) {
    uint32_t w[80];
    for (int i = 0; i < 16; i++) w[i] = (uint32_t)p[4 * i] << 24 | (uint32_t)p[4 * i + 1] << 16 | (uint32_t)p[4 * i + 2] << 8 | p[4 * i + 3];
    for (int i = 16; i < 80; i++) w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
    for (int i = 0; i < 80; i++) {
        uint32_t f, k;
        if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999u; }
        else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1u; }
        else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdcu; }
        else { f = b ^ c ^ d; k = 0xca62c1d6u; }
        uint32_t t = rol(a, 5) + f + e + k + w[i];
        e = d; d = c; c = rol(b, 30); b = a; a = t;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e;
}

void web_sha1(const void *data, size_t n, uint8_t out[20]) {
    uint32_t h[5] = { 0x67452301u, 0xefcdab89u, 0x98badcfeu, 0x10325476u, 0xc3d2e1f0u };
    const uint8_t *p = data;
    size_t left = n;
    for (; left >= 64; p += 64, left -= 64) sha1_block(h, p);
    uint8_t tail[128] = { 0 };
    memcpy(tail, p, left);
    tail[left] = 0x80;
    size_t len = left < 56 ? 64 : 128;
    uint64_t bits = (uint64_t)n * 8;
    for (int i = 0; i < 8; i++) tail[len - 1 - i] = (uint8_t)(bits >> (8 * i));
    sha1_block(h, tail);
    if (len == 128) sha1_block(h, tail + 64);
    for (int i = 0; i < 5; i++) {
        out[4 * i] = (uint8_t)(h[i] >> 24);
        out[4 * i + 1] = (uint8_t)(h[i] >> 16);
        out[4 * i + 2] = (uint8_t)(h[i] >> 8);
        out[4 * i + 3] = (uint8_t)h[i];
    }
}

size_t web_base64(const uint8_t *in, size_t n, char *out, size_t cap) {
    static const char A[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    size_t len = (n + 2) / 3 * 4;
    if (len + 1 > cap) return 0;
    size_t o = 0;
    for (size_t i = 0; i < n; i += 3) {
        uint32_t v = (uint32_t)in[i] << 16 | (i + 1 < n ? (uint32_t)in[i + 1] << 8 : 0) | (i + 2 < n ? in[i + 2] : 0);
        out[o++] = A[v >> 18 & 63];
        out[o++] = A[v >> 12 & 63];
        out[o++] = i + 1 < n ? A[v >> 6 & 63] : '=';
        out[o++] = i + 2 < n ? A[v & 63] : '=';
    }
    out[o] = 0;
    return o;
}

int web_ws_accept(const char *key, char out[29]) {
    /* the key is 16 random bytes in base64: 22 characters and "==" */
    if (strlen(key) != 24 || strcmp(key + 22, "==")) return -1;
    for (int i = 0; i < 22; i++)
        if (!strchr("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/", key[i])) return -1;
    char cat[24 + 36 + 1];
    snprintf(cat, sizeof cat, "%s258EAFA5-E914-47DA-95CA-C5AB0DC85B11", key);
    uint8_t d[20];
    web_sha1(cat, strlen(cat), d);
    return web_base64(d, sizeof d, out, 29) == 28 ? 0 : -1;
}

/* ---- the request head ---------------------------------------------------------------------- */

/* value into a field of n bytes: 0, or -1 when it does not fit */
static int keep(char *field, size_t n, const char *v, size_t len) {
    if (len >= n) return -1;
    memcpy(field, v, len);
    field[len] = 0;
    return 0;
}

static int tchar(char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || (c && strchr("!#$%&'*+-.^_`|~", c));
}

int web_parse_request(const char *buf, size_t n, web_req_t *r) {
    memset(r, 0, sizeof *r);
    size_t end = 0;
    for (size_t i = 0; i + 3 < n && i + 4 <= TG_WEB_HEAD_MAX; i++)
        if (!memcmp(buf + i, "\r\n\r\n", 4)) { end = i + 4; break; }
    if (!end) return n >= TG_WEB_HEAD_MAX ? -1 : 0;
    r->head = end;
    const char *p = buf, *eol = memchr(p, '\r', end);
    /* the request line: method, target, version */
    const char *sp = memchr(p, ' ', (size_t)(eol - p));
    if (!sp || sp == p || keep(r->method, sizeof r->method, p, (size_t)(sp - p))) return -1;
    for (const char *c = p; c < sp; c++) if (!tchar(*c)) return -1;
    const char *t = sp + 1, *sp2 = memchr(t, ' ', (size_t)(eol - t));
    if (!sp2 || *t != '/') return -1;
    size_t tl = (size_t)(sp2 - t);
    const char *q = memchr(t, '?', tl);
    if (keep(r->path, sizeof r->path, t, q ? (size_t)(q - t) : tl)) return -1;
    for (const char *c = t; c < sp2; c++) if ((unsigned char)*c <= ' ' || *c == 0x7f) return -1;
    size_t vl = (size_t)(eol - sp2 - 1);
    if (vl != 8 || (memcmp(sp2 + 1, "HTTP/1.1", 8) && memcmp(sp2 + 1, "HTTP/1.0", 8))) return -1;
    /* the headers */
    for (p = eol + 2; p < buf + end - 2; p = eol + 2) {
        eol = memchr(p, '\r', (size_t)(buf + end - p));
        if (!eol || eol[1] != '\n') return -1;
        const char *colon = memchr(p, ':', (size_t)(eol - p));
        if (!colon || colon == p) return -1;           /* no name, or a folded line */
        for (const char *c = p; c < colon; c++) if (!tchar(*c)) return -1;
        const char *v = colon + 1, *ve = eol;
        while (v < ve && (*v == ' ' || *v == '\t')) v++;
        while (ve > v && (ve[-1] == ' ' || ve[-1] == '\t')) ve--;
        for (const char *c = v; c < ve; c++) if ((unsigned char)*c < ' ' && *c != '\t') return -1;
        size_t nl = (size_t)(colon - p), len = (size_t)(ve - v);
        struct { const char *name; char *field; size_t n; } known[] = {
            { "host", r->host, sizeof r->host }, { "origin", r->origin, sizeof r->origin },
            { "upgrade", r->upgrade, sizeof r->upgrade }, { "connection", r->connection, sizeof r->connection },
            { "sec-websocket-key", r->ws_key, sizeof r->ws_key }, { "sec-websocket-version", r->ws_version, sizeof r->ws_version },
        };
        for (size_t k = 0; k < sizeof known / sizeof *known; k++) {
            if (strlen(known[k].name) != nl || strncasecmp(p, known[k].name, nl)) continue;
            if (known[k].field[0] || keep(known[k].field, known[k].n, v, len)) return -1;   /* twice, or too long */
        }
    }
    return 1;
}

int web_has_token(const char *list, const char *token) {
    size_t tl = strlen(token);
    for (const char *p = list; *p;) {
        while (*p == ' ' || *p == '\t' || *p == ',') p++;
        const char *e = p;
        while (*e && *e != ',') e++;
        const char *t = e;
        while (t > p && (t[-1] == ' ' || t[-1] == '\t')) t--;
        if ((size_t)(t - p) == tl && !strncasecmp(p, token, tl)) return 1;
        p = e;
    }
    return 0;
}

int web_same_origin(const web_req_t *r, const char *ip, int port) {
    char bare[64], with[64], origin[96];
    snprintf(bare, sizeof bare, "%s", ip);
    snprintf(with, sizeof with, "%s:%d", ip, port);
    if (strcmp(r->host, bare) && strcmp(r->host, with)) return 0;
    snprintf(origin, sizeof origin, "http://%s", r->host);
    return !r->origin[0] || !strcmp(r->origin, origin);
}

/* ---- frames ------------------------------------------------------------------------------- */

size_t web_ws_head(uint8_t out[10], int opcode, uint64_t len) {
    out[0] = (uint8_t)(0x80 | (opcode & 15));
    if (len < 126) { out[1] = (uint8_t)len; return 2; }
    if (len < 65536) { out[1] = 126; out[2] = (uint8_t)(len >> 8); out[3] = (uint8_t)len; return 4; }
    out[1] = 127;
    for (int i = 0; i < 8; i++) out[2 + i] = (uint8_t)(len >> (56 - 8 * i));
    return 10;
}

int web_ws_parse(uint8_t *buf, size_t n, size_t max, web_ws_frame_t *f) {
    if (n < 2) return 0;
    f->fin = buf[0] >> 7;
    f->opcode = buf[0] & 15;
    if (buf[0] & 0x70 || !(buf[1] & 0x80)) return -1;      /* no extensions; a client masks every frame */
    if ((f->opcode >= 3 && f->opcode <= 7) || f->opcode > 10) return -1;
    uint64_t len = buf[1] & 0x7f;
    size_t at = 2;
    if (len == 126) {
        if (n < 4) return 0;
        len = (uint64_t)buf[2] << 8 | buf[3];
        at = 4;
    } else if (len == 127) {
        if (n < 10) return 0;
        len = 0;
        for (int i = 0; i < 8; i++) len = len << 8 | buf[2 + i];
        at = 10;
    }
    if (f->opcode >= WS_CLOSE && (len > 125 || !f->fin)) return -1;
    if (len > max) return -1;
    if (n < at + 4 || n - at - 4 < len) return 0;
    const uint8_t *mask = buf + at;
    at += 4;
    for (uint64_t i = 0; i < len; i++) buf[at + i] ^= mask[i & 3];
    f->len = len;
    f->head = at;
    return 1;
}
