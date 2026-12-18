// SPDX-License-Identifier: AGPL-3.0-or-later
/* The browser player's pure parts: SHA-1, base64 and the WebSocket accept key, request heads with the Host and
 * Origin checks, WebSocket frames (bridge/web.c); SPS parsing, Annex-B walking and the MP4 segments (bridge/fmp4.c). */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "fmp4.h"
#include "web.h"

static int fails;
#define CHECK(c) do { if (!(c)) { fails++; printf("FAIL line %d: %s\n", __LINE__, #c); } } while (0)

static void hex(const uint8_t *b, size_t n, char *out) { for (size_t i = 0; i < n; i++) sprintf(out + 2 * i, "%02x", b[i]); }

static size_t unhex(const char *s, uint8_t *out) {
    size_t n = 0;
    for (; s[0] && s[1]; s += 2) { unsigned v; sscanf(s, "%2x", &v); out[n++] = (uint8_t)v; }
    return n;
}

static uint32_t be32(const uint8_t *p) { return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3]; }

/* the box of type at the start of [p, end) at the path a/b/c, or NULL; boxes must tile their parent exactly */
static const uint8_t *find(const uint8_t *p, const uint8_t *end, const char *path, int *tiled) {
    char head[5] = { 0 };
    memcpy(head, path, 4);
    const uint8_t *hit = NULL;
    while (p < end) {
        if (end - p < 8) { *tiled = 0; return NULL; }
        uint32_t size = be32(p);
        if (size < 8 || size > (size_t)(end - p)) { *tiled = 0; return NULL; }
        if (!memcmp(p + 4, head, 4) && !hit) {
            if (!path[4]) hit = p;
            else {
                /* children start after the header; full boxes and sample entries have more before them */
                size_t skip = !memcmp(head, "stsd", 4) || !memcmp(head, "dref", 4) ? 16 : !memcmp(head, "avc1", 4) ? 86 : 8;
                hit = find(p + skip, p + size, path + 5, tiled);
            }
        }
        p += size;
    }
    return hit;
}

int main(void) {
    char out[64];
    uint8_t d[20];

    /* SHA-1 (FIPS 180 examples) and base64 (RFC 4648) */
    web_sha1("", 0, d); hex(d, 20, out); CHECK(!strcmp(out, "da39a3ee5e6b4b0d3255bfef95601890afd80709"));
    web_sha1("abc", 3, d); hex(d, 20, out); CHECK(!strcmp(out, "a9993e364706816aba3e25717850c26c9cd0d89d"));
    const char *two = "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq";
    web_sha1(two, strlen(two), d); hex(d, 20, out); CHECK(!strcmp(out, "84983e441c3bd26ebaae4aa1f95129e5e54670f1"));
    char *million = malloc(1000000);
    memset(million, 'a', 1000000);
    web_sha1(million, 1000000, d); hex(d, 20, out); CHECK(!strcmp(out, "34aa973cd4c4daa4f61eeb2bdbad27316534016f"));
    free(million);
    const char *b64[][2] = { { "", "" }, { "f", "Zg==" }, { "fo", "Zm8=" }, { "foo", "Zm9v" }, { "foobar", "Zm9vYmFy" } };
    for (int i = 0; i < 5; i++)
        CHECK(web_base64((const uint8_t *)b64[i][0], strlen(b64[i][0]), out, sizeof out) == strlen(b64[i][1]) && !strcmp(out, b64[i][1]));
    CHECK(web_base64((const uint8_t *)"foo", 3, out, 4) == 0);

    /* the handshake (RFC 6455 1.3) */
    char accept[29];
    CHECK(web_ws_accept("dGhlIHNhbXBsZSBub25jZQ==", accept) == 0 && !strcmp(accept, "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="));
    CHECK(web_ws_accept("dGhlIHNhbXBsZSBub25jZQ", accept) < 0 && web_ws_accept("dGhlIHNhbXBsZSBub25jZ!==", accept) < 0);

    /* request heads */
    web_req_t r;
    const char *live = "GET /live?x=1 HTTP/1.1\r\nHost: 192.168.4.1\r\nconnection: keep-alive, Upgrade\r\nUPGRADE: websocket\r\n"
                       "Origin: http://192.168.4.1\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n"
                       "User-Agent: a phone\r\n\r\nleft";
    CHECK(web_parse_request(live, strlen(live), &r) == 1);
    CHECK(!strcmp(r.method, "GET") && !strcmp(r.path, "/live") && !strcmp(r.host, "192.168.4.1") && r.head == strlen(live) - 4);
    CHECK(web_has_token(r.connection, "upgrade") && web_has_token(r.upgrade, "WebSocket") && !web_has_token(r.connection, "keep"));
    CHECK(!strcmp(r.ws_key, "dGhlIHNhbXBsZSBub25jZQ==") && !strcmp(r.ws_version, "13"));
    CHECK(web_parse_request(live, 40, &r) == 0);
    char big[TG_WEB_HEAD_MAX + 16];
    snprintf(big, sizeof big, "GET / HTTP/1.1\r\nX: ");
    memset(big + strlen(big), 'x', sizeof big - strlen(big) - 1);
    big[sizeof big - 1] = 0;
    CHECK(web_parse_request(big, strlen(big), &r) == -1);
    const char *bad[] = {
        "GET  / HTTP/1.1\r\n\r\n", "GET / HTTP/2\r\n\r\n", "GET x HTTP/1.1\r\n\r\n", "G(T / HTTP/1.1\r\n\r\n",
        "GET / HTTP/1.1\r\nno colon\r\n\r\n", "GET / HTTP/1.1\r\n folded: x\r\n\r\n", "GET / HTTP/1.1\r\nHost: a\r\nHost: b\r\n\r\n",
        "GET /a\x01 HTTP/1.1\r\n\r\n", "GET / HTTP/1.1\r\nHost: a\nb\r\n\r\n",
    };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) CHECK(web_parse_request(bad[i], strlen(bad[i]), &r) == -1);
    snprintf(big, sizeof big, "GET / HTTP/1.1\r\nHost: %0100d\r\n\r\n", 0);
    CHECK(web_parse_request(big, strlen(big), &r) == -1);      /* a Host longer than any address */
    CHECK(web_parse_request("GET / HTTP/1.0\r\n\r\n", 18, &r) == 1 && !r.host[0]);

    /* the browser on the goggles' network, not a name that resolves here or another site's page */
    const struct { const char *host, *origin; int port, ok; } same[] = {
        { "192.168.4.1", "", 80, 1 }, { "192.168.4.1:80", "http://192.168.4.1:80", 80, 1 }, { "192.168.4.1", "http://192.168.4.1", 80, 1 },
        { "192.168.4.1:8080", "http://192.168.4.1:8080", 8080, 1 }, { "evil.example", "", 80, 0 }, { "", "", 80, 0 },
        { "192.168.4.1", "http://evil.example", 80, 0 }, { "192.168.4.1", "https://192.168.4.1", 80, 0 }, { "192.168.4.10", "", 80, 0 },
        { "192.168.4.1:81", "", 80, 0 },
    };
    for (size_t i = 0; i < sizeof same / sizeof *same; i++) {
        memset(&r, 0, sizeof r);
        snprintf(r.host, sizeof r.host, "%s", same[i].host);
        snprintf(r.origin, sizeof r.origin, "%s", same[i].origin);
        CHECK(web_same_origin(&r, "192.168.4.1", same[i].port) == same[i].ok);
    }

    /* frames */
    uint8_t h[10];
    CHECK(web_ws_head(h, WS_BINARY, 0) == 2 && h[0] == 0x82 && h[1] == 0);
    CHECK(web_ws_head(h, WS_TEXT, 125) == 2 && h[0] == 0x81 && h[1] == 125);
    CHECK(web_ws_head(h, WS_BINARY, 126) == 4 && h[1] == 126 && h[2] == 0 && h[3] == 126);
    CHECK(web_ws_head(h, WS_BINARY, 65535) == 4 && h[2] == 0xff && h[3] == 0xff);
    CHECK(web_ws_head(h, WS_BINARY, 65536) == 10 && h[1] == 127 && h[7] == 1 && h[8] == 0 && h[9] == 0);
    uint8_t f[300];
    web_ws_frame_t fr;
    const uint8_t mask[4] = { 1, 2, 3, 4 };
    uint8_t hi[] = { 0x81, 0x82, 1, 2, 3, 4, 'h' ^ 1, 'i' ^ 2 };
    memcpy(f, hi, sizeof hi);
    CHECK(web_ws_parse(f, sizeof hi, 100, &fr) == 1 && fr.opcode == WS_TEXT && fr.fin && fr.len == 2 && fr.head == 6 && !memcmp(f + 6, "hi", 2));
    CHECK(web_ws_parse(hi, 5, 100, &fr) == 0);
    uint8_t closing[] = { 0x88, 0x82, 0, 0, 0, 0, 0x03, 0xe8 };
    CHECK(web_ws_parse(closing, sizeof closing, 100, &fr) == 1 && fr.opcode == WS_CLOSE && fr.len == 2 && closing[6] == 3);
    f[0] = 0x82; f[1] = 0x80 | 126; f[2] = 0; f[3] = 200;
    memcpy(f + 4, mask, 4);
    for (int i = 0; i < 200; i++) f[8 + i] = (uint8_t)('a' ^ mask[i & 3]);
    CHECK(web_ws_parse(f, 207, 1000, &fr) == 0);
    CHECK(web_ws_parse(f, 208, 1000, &fr) == 1 && fr.len == 200 && fr.head == 8 && f[8] == 'a' && f[207] == 'a');
    uint8_t unmasked[] = { 0x81, 0x02, 'h', 'i' }, rsv[] = { 0xc1, 0x80, 0, 0, 0, 0 }, longping[] = { 0x89, 0x80 | 126, 0, 126 },
            fragping[] = { 0x09, 0x80, 0, 0, 0, 0 }, op3[] = { 0x83, 0x80, 0, 0, 0, 0 };
    CHECK(web_ws_parse(unmasked, sizeof unmasked, 100, &fr) == -1 && web_ws_parse(rsv, sizeof rsv, 100, &fr) == -1);
    CHECK(web_ws_parse(longping, sizeof longping, 1000, &fr) == -1 && web_ws_parse(fragping, sizeof fragping, 100, &fr) == -1);
    CHECK(web_ws_parse(op3, sizeof op3, 100, &fr) == -1);
    f[0] = 0x82; f[1] = 0x80 | 126; f[2] = 0x10; f[3] = 0;
    CHECK(web_ws_parse(f, 8, 4000, &fr) == -1);                 /* more than fits the buffer */

    /* SPS: the goggles' liveview (High 5.2, 1920x1080 cropped from 1088, as far as the VUI flag), and x264's */
    uint8_t sps[96];
    h264_sps_t s;
    size_t n = unhex("67640034ac4d00f0044fcb", sps);
    CHECK(h264_parse_sps(sps, n, &s) == 0 && s.width == 1920 && s.height == 1080 && s.profile == 100 && s.level == 0x34 && s.poc_type == 2);
    h264_codec(&s, out);
    CHECK(!strcmp(out, "avc1.640034"));
    n = unhex("6764000dacb40a0cfcf80880000003008000001e078a1550", sps);    /* 320x180, with an emulation prevention byte */
    CHECK(h264_parse_sps(sps, n, &s) == 0 && s.width == 320 && s.height == 180 && s.chroma_format == 1);
    n = unhex("6742c034da01e0089f970110000003001000000780f1832a", sps);    /* constrained baseline 1920x1080 */
    CHECK(h264_parse_sps(sps, n, &s) == 0 && s.width == 1920 && s.height == 1080 && s.profile == 66);
    h264_codec(&s, out);
    CHECK(!strcmp(out, "avc1.42c034"));
    CHECK(h264_parse_sps(sps, 6, &s) == -1 && h264_parse_sps(sps + 1, n - 1, &s) == -1);

    /* Annex-B: 3- and 4-byte start codes, bytes before the first, trailing zeros, an empty unit */
    const uint8_t annexb[] = { 7, 7, 0, 0, 1, 0x09, 0xf0, 0, 0, 0, 1, 0x67, 1, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0x65, 9, 0, 0, 3, 1 };
    size_t at = 0, len;
    const uint8_t *nal;
    int types[8], k = 0;
    size_t lens[8];
    while (k < 8 && h264_next_nal(annexb, sizeof annexb, &at, &nal, &len)) { types[k] = nal[0] & 31; lens[k++] = len; }
    CHECK(k == 3 && types[0] == 9 && lens[0] == 2 && types[1] == 7 && lens[1] == 2 && types[2] == 5 && lens[2] == 6);

    /* segments: an IDR access unit with an AUD, SPS, PPS and SEI in front, then a P frame */
    uint8_t au[256], seg[4096];
    size_t an = 0;
    const char *idr_units[] = { "0910", "67640034ac4d00f0044fcb", "68ee3c80", "0605ffee", "65b8000003011000aa" };
    for (int i = 0; i < 5; i++) { memcpy(au + an, "\0\0\0\1", 4); an += 4; an += unhex(idr_units[i], au + an); }
    fmp4_t m;
    memset(&m, 0, sizeof m);
    CHECK(fmp4_init(&m, seg, sizeof seg) == 0);                /* no parameter sets yet */
    CHECK(fmp4_params(&m, au, an) == 1 && fmp4_params(&m, au, an) == 0 && m.info.width == 1920);
    size_t init = fmp4_init(&m, seg, sizeof seg);
    int tiled = 1;
    CHECK(init > 0 && !memcmp(seg + 4, "ftypiso5", 8));
    const uint8_t *avcc = find(seg, seg + init, "moov/trak/mdia/minf/stbl/stsd/avc1/avcC", &tiled);
    CHECK(tiled && avcc && avcc[8] == 1 && avcc[9] == 0x64 && avcc[11] == 0x34 && avcc[12] == 0xff && avcc[13] == 0xe1);
    CHECK(avcc && avcc[14] == 0 && avcc[15] == 11 && !memcmp(avcc + 16, "\x67\x64\x00\x34", 4) && avcc[27] == 1 && avcc[29] == 4);
    const uint8_t *tkhd = find(seg, seg + init, "moov/trak/tkhd", &tiled);
    CHECK(tkhd && be32(tkhd + 84) == 1920u << 16 && be32(tkhd + 88) == 1080u << 16);
    CHECK(find(seg, seg + init, "moov/mvex/trex", &tiled) && find(seg, seg + init, "moov/trak/mdia/minf/stbl/stsz", &tiled) && tiled);
    CHECK(fmp4_init(&m, seg, init - 1) == 0);

    int key;
    size_t fl = fmp4_fragment(&m, au, an, 5000000, 16667, seg, sizeof seg, &key);
    CHECK(fl > 0 && key && m.seq == 1 && m.dts == 1500);
    const uint8_t *moof = find(seg, seg + fl, "moof", &tiled), *mdat = find(seg, seg + fl, "mdat", &tiled);
    const uint8_t *tfdt = find(seg, seg + fl, "moof/traf/tfdt", &tiled), *trun = find(seg, seg + fl, "moof/traf/trun", &tiled);
    CHECK(tiled && moof == seg && mdat && tfdt && trun);
    CHECK(tfdt && tfdt[8] == 1 && be32(tfdt + 12) == 0 && be32(tfdt + 16) == 0);          /* version 1, the first at 0 */
    CHECK(trun && be32(trun + 12) == 1 && be32(trun + 16) == (uint32_t)(mdat - moof) + 8 && be32(trun + 20) == 1500);
    CHECK(trun && be32(trun + 24) == be32(mdat) - 8 && be32(trun + 28) == 0x02000000);
    /* the samples: the SEI and the slice, length-prefixed; no AUD, SPS or PPS */
    CHECK(mdat && be32(mdat) == 8 + 4 + 4 + 4 + 9 && be32(mdat + 8) == 4 && mdat[12] == 0x06 && be32(mdat + 16) == 9 && mdat[20] == 0x65);
    CHECK(mdat && !memcmp(mdat + 20, "\x65\xb8\x00\x00\x03\x01\x10\x00\xaa", 9));
    const uint8_t pframe[] = { 0, 0, 0, 1, 0x41, 0x9a, 0x01, 0x02 };
    fl = fmp4_fragment(&m, pframe, sizeof pframe, 5033333, 16667, seg, sizeof seg, &key);
    tfdt = find(seg, seg + fl, "moof/traf/tfdt", &tiled);
    trun = find(seg, seg + fl, "moof/traf/trun", &tiled);
    CHECK(fl && !key && tfdt && be32(tfdt + 16) == 1500 && trun && be32(trun + 20) == 3000 && be32(trun + 28) == 0x01010000);
    CHECK(m.seq == 2 && m.dts == 4500 && be32(find(seg, seg + fl, "moof/mfhd", &tiled) + 12) == 2);
    /* nothing to show, or no room: nothing counted */
    const uint8_t params[] = { 0, 0, 0, 1, 0x68, 0xee, 0x3c, 0x80 };
    CHECK(fmp4_fragment(&m, params, sizeof params, 5050000, 16667, seg, sizeof seg, &key) == 0);
    CHECK(fmp4_fragment(&m, pframe, sizeof pframe, 5050000, 16667, seg, 20, &key) == 0 && m.seq == 2 && m.dts == 4500);
    /* other parameter sets: a new init segment is due; an SPS this cannot read is refused */
    memcpy(au + an - 25, "\x68\xee\x3c\x81", 4);          /* the PPS: 4 bytes, then the SEI and the slice */
    CHECK(fmp4_params(&m, au, an) == 1);
    const uint8_t broken[] = { 0, 0, 0, 1, 0x67, 0x64, 0x00, 0x34, 0, 0, 0, 1, 0x68, 0xee };
    CHECK(fmp4_params(&m, broken, sizeof broken) == -1);

    if (fails) printf("%d failed\n", fails);
    else puts("web ok");
    return fails != 0;
}
