// SPDX-License-Identifier: AGPL-3.0-or-later
#include "fmp4.h"

#include <stdio.h>
#include <string.h>

/* ---- H.264 (ITU-T H.264 7.3.2.1.1, Annex B) ------------------------------------------------ */

/* the next 00 00 01 at or after i, or n; memchr finds the 01 */
static size_t start_code(const uint8_t *b, size_t n, size_t i) {
    while (i + 3 <= n) {
        const uint8_t *one = memchr(b + i + 2, 1, n - i - 2);
        if (!one) return n;
        size_t k = (size_t)(one - b);
        if (!b[k - 1] && !b[k - 2]) return k - 2;
        i = k - 1;
    }
    return n;
}

int h264_next_nal(const uint8_t *b, size_t n, size_t *at, const uint8_t **nal, size_t *len) {
    for (;;) {
        size_t i = start_code(b, n, *at);
        if (i >= n) { *at = n; return 0; }
        size_t s = i + 3, e = start_code(b, n, s);
        *at = e;
        while (e > s && !b[e - 1]) e--;             /* the next start code's fourth byte, or trailing_zero_8bits */
        if (e == s) continue;
        *nal = b + s;
        *len = e - s;
        return 1;
    }
}

typedef struct {
    const uint8_t *p;
    size_t n, bit;
    int bad;
} br_t;

static uint32_t bits(br_t *b, int k) {
    uint32_t v = 0;
    while (k-- > 0) {
        if (b->bit >= b->n * 8) { b->bad = 1; return 0; }
        v = v << 1 | (uint32_t)(b->p[b->bit >> 3] >> (7 - (b->bit & 7)) & 1);
        b->bit++;
    }
    return v;
}

static uint32_t ue(br_t *b) {
    int zeros = 0;
    while (!bits(b, 1)) {
        if (b->bad || ++zeros > 31) { b->bad = 1; return 0; }
    }
    return zeros ? (1u << zeros) - 1 + bits(b, zeros) : 0;
}

static int32_t se(br_t *b) {
    uint32_t k = ue(b);
    return k & 1 ? (int32_t)((k >> 1) + 1) : -(int32_t)(k >> 1);
}

static void scaling_list(br_t *b, int size) {
    int last = 8, next = 8;
    for (int j = 0; j < size && !b->bad; j++) {
        if (next) next = (int)((last + (int64_t)se(b) + 256) % 256);
        if (next) last = next;
    }
}

int h264_parse_sps(const uint8_t *nal, size_t n, h264_sps_t *s) {
    memset(s, 0, sizeof *s);
    if (n < 4 || (nal[0] & 31) != 7) return -1;
    uint8_t rbsp[96];                               /* up to the cropping: a few dozen bytes even with scaling lists */
    size_t m = 0;
    int zeros = 0;
    for (size_t i = 1; i < n && m < sizeof rbsp; i++) {
        if (zeros >= 2 && nal[i] == 3) { zeros = 0; continue; }   /* emulation prevention */
        zeros = nal[i] ? 0 : zeros + 1;
        rbsp[m++] = nal[i];
    }
    br_t b = { rbsp, m, 0, 0 };
    s->profile = (uint8_t)bits(&b, 8);
    s->compat = (uint8_t)bits(&b, 8);
    s->level = (uint8_t)bits(&b, 8);
    ue(&b);                                         /* seq_parameter_set_id */
    s->chroma_format = 1;
    int separate = 0;
    switch (s->profile) {
    case 100: case 110: case 122: case 244: case 44: case 83: case 86: case 118: case 128: case 138: case 139: case 134: case 135: {
        uint32_t cf = ue(&b);
        if (cf > 3) return -1;
        s->chroma_format = (uint8_t)cf;
        if (cf == 3) separate = (int)bits(&b, 1);
        uint32_t dl = ue(&b), dc = ue(&b);
        if (dl > 6 || dc > 6) return -1;
        s->depth_luma = (uint8_t)dl;
        s->depth_chroma = (uint8_t)dc;
        bits(&b, 1);                                /* qpprime_y_zero_transform_bypass_flag */
        if (bits(&b, 1))
            for (int i = 0; i < (cf != 3 ? 8 : 12); i++)
                if (bits(&b, 1)) scaling_list(&b, i < 6 ? 16 : 64);
        break;
    }
    default:
        break;
    }
    ue(&b);                                         /* log2_max_frame_num_minus4 */
    uint32_t poc = ue(&b);
    if (poc > 2) return -1;
    s->poc_type = (uint8_t)poc;
    if (poc == 0) {
        ue(&b);
    } else if (poc == 1) {
        bits(&b, 1);
        se(&b);
        se(&b);
        uint32_t cycle = ue(&b);
        if (cycle > 255) return -1;
        for (uint32_t i = 0; i < cycle && !b.bad; i++) se(&b);
    }
    ue(&b);                                         /* max_num_ref_frames */
    bits(&b, 1);
    uint64_t wmb = (uint64_t)ue(&b) + 1, hmu = (uint64_t)ue(&b) + 1;
    int frame_mbs_only = (int)bits(&b, 1);
    if (!frame_mbs_only) bits(&b, 1);
    bits(&b, 1);                                    /* direct_8x8_inference_flag */
    uint64_t cl = 0, cr = 0, ct = 0, cb = 0;
    if (bits(&b, 1)) { cl = ue(&b); cr = ue(&b); ct = ue(&b); cb = ue(&b); }
    if (b.bad || wmb > 512 || hmu > 512) return -1;
    int chroma = separate ? 0 : s->chroma_format;
    uint64_t ux = chroma ? (s->chroma_format == 3 ? 1 : 2) : 1;
    uint64_t uy = (chroma ? (s->chroma_format == 1 ? 2 : 1) : 1) * (uint64_t)(2 - frame_mbs_only);
    uint64_t w = wmb * 16, h = hmu * 16 * (uint64_t)(2 - frame_mbs_only);
    if ((cl + cr) * ux >= w || (ct + cb) * uy >= h) return -1;
    s->width = (int)(w - (cl + cr) * ux);
    s->height = (int)(h - (ct + cb) * uy);
    return 0;
}

void h264_codec(const h264_sps_t *s, char out[16]) {
    snprintf(out, 16, "avc1.%02x%02x%02x", s->profile, s->compat, s->level);
}

/* ---- boxes -------------------------------------------------------------------------------- */

typedef struct {
    uint8_t *p;
    size_t n, cap;
    int bad;
} bw_t;

static void put(bw_t *w, const void *d, size_t k) {
    if (w->bad || k > w->cap - w->n) { w->bad = 1; return; }
    memcpy(w->p + w->n, d, k);
    w->n += k;
}
static void u8(bw_t *w, uint32_t v) { uint8_t b = (uint8_t)v; put(w, &b, 1); }
static void u16(bw_t *w, uint32_t v) { uint8_t b[2] = { (uint8_t)(v >> 8), (uint8_t)v }; put(w, b, 2); }
static void u32(bw_t *w, uint32_t v) {
    uint8_t b[4] = { (uint8_t)(v >> 24), (uint8_t)(v >> 16), (uint8_t)(v >> 8), (uint8_t)v };
    put(w, b, 4);
}
static void u64(bw_t *w, uint64_t v) { u32(w, (uint32_t)(v >> 32)); u32(w, (uint32_t)v); }
static void zeros(bw_t *w, size_t k) { while (k--) u8(w, 0); }
static void set32(bw_t *w, size_t at, uint32_t v) {
    if (w->bad) return;
    w->p[at] = (uint8_t)(v >> 24); w->p[at + 1] = (uint8_t)(v >> 16); w->p[at + 2] = (uint8_t)(v >> 8); w->p[at + 3] = (uint8_t)v;
}
static size_t box(bw_t *w, const char *type) {
    size_t at = w->n;
    u32(w, 0);
    put(w, type, 4);
    return at;
}
static size_t full(bw_t *w, const char *type, uint32_t version, uint32_t flags) {
    size_t at = box(w, type);
    u32(w, version << 24 | flags);
    return at;
}
static void end(bw_t *w, size_t at) { set32(w, at, (uint32_t)(w->n - at)); }
static void matrix(bw_t *w) {
    static const uint32_t m[9] = { 0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000 };
    for (int i = 0; i < 9; i++) u32(w, m[i]);
}

/* ---- segments ----------------------------------------------------------------------------- */

int fmp4_params(fmp4_t *m, const uint8_t *au, size_t n) {
    const uint8_t *nal, *sps = NULL, *pps = NULL;
    size_t len, sl = 0, pl = 0, at = 0;
    while ((!sps || !pps) && h264_next_nal(au, n, &at, &nal, &len)) {
        int t = nal[0] & 31;
        if (t == 7 && !sps) { sps = nal; sl = len; }
        else if (t == 8 && !pps) { pps = nal; pl = len; }
        else if (t == 1 || t == 5) break;           /* parameter sets come before the picture */
    }
    if (!sps || !pps) return 0;
    if (sl > sizeof m->sps || pl > sizeof m->pps) return -1;
    if (sl == m->sps_n && pl == m->pps_n && !memcmp(sps, m->sps, sl) && !memcmp(pps, m->pps, pl)) return 0;
    h264_sps_t info;
    if (h264_parse_sps(sps, sl, &info) < 0) return -1;
    memcpy(m->sps, sps, sl);
    memcpy(m->pps, pps, pl);
    m->sps_n = sl;
    m->pps_n = pl;
    m->info = info;
    return 1;
}

size_t fmp4_init(const fmp4_t *m, uint8_t *out, size_t cap) {
    const h264_sps_t *s = &m->info;
    if (!m->sps_n || !m->pps_n) return 0;
    bw_t w = { out, 0, cap, 0 };
    size_t ftyp = box(&w, "ftyp");
    put(&w, "iso5", 4);
    u32(&w, 512);
    put(&w, "iso5iso6mp41", 12);
    end(&w, ftyp);
    size_t moov = box(&w, "moov");
    size_t mvhd = full(&w, "mvhd", 0, 0);
    u32(&w, 0); u32(&w, 0); u32(&w, 1000); u32(&w, 0);
    u32(&w, 0x10000); u16(&w, 0x100); zeros(&w, 10);
    matrix(&w);
    zeros(&w, 24);
    u32(&w, 2);                                     /* next_track_ID */
    end(&w, mvhd);
    size_t trak = box(&w, "trak");
    size_t tkhd = full(&w, "tkhd", 0, 3);           /* enabled, in the movie */
    u32(&w, 0); u32(&w, 0); u32(&w, 1); u32(&w, 0); u32(&w, 0);
    zeros(&w, 8);
    u16(&w, 0); u16(&w, 0); u16(&w, 0); u16(&w, 0);
    matrix(&w);
    u32(&w, (uint32_t)s->width << 16);
    u32(&w, (uint32_t)s->height << 16);
    end(&w, tkhd);
    size_t mdia = box(&w, "mdia");
    size_t mdhd = full(&w, "mdhd", 0, 0);
    u32(&w, 0); u32(&w, 0); u32(&w, 90000); u32(&w, 0);
    u16(&w, 0x55c4);                                /* "und" */
    u16(&w, 0);
    end(&w, mdhd);
    size_t hdlr = full(&w, "hdlr", 0, 0);
    u32(&w, 0);
    put(&w, "vide", 4);
    zeros(&w, 12);
    put(&w, "VideoHandler", 13);
    end(&w, hdlr);
    size_t minf = box(&w, "minf");
    size_t vmhd = full(&w, "vmhd", 0, 1);
    zeros(&w, 8);
    end(&w, vmhd);
    size_t dinf = box(&w, "dinf");
    size_t dref = full(&w, "dref", 0, 0);
    u32(&w, 1);
    end(&w, full(&w, "url ", 0, 1));                /* the media is in this file */
    end(&w, dref);
    end(&w, dinf);
    size_t stbl = box(&w, "stbl");
    size_t stsd = full(&w, "stsd", 0, 0);
    u32(&w, 1);
    size_t avc1 = box(&w, "avc1");
    zeros(&w, 6);
    u16(&w, 1);                                     /* data_reference_index */
    zeros(&w, 16);
    u16(&w, (uint32_t)s->width);
    u16(&w, (uint32_t)s->height);
    u32(&w, 0x480000); u32(&w, 0x480000);           /* 72 dpi */
    u32(&w, 0);
    u16(&w, 1);                                     /* frame_count */
    zeros(&w, 32);
    u16(&w, 0x18);
    u16(&w, 0xffff);
    size_t avcc = box(&w, "avcC");
    u8(&w, 1);
    u8(&w, m->sps[1]); u8(&w, m->sps[2]); u8(&w, m->sps[3]);
    u8(&w, 0xff);                                   /* 4-byte NAL unit lengths */
    u8(&w, 0xe1);
    u16(&w, (uint32_t)m->sps_n);
    put(&w, m->sps, m->sps_n);
    u8(&w, 1);
    u16(&w, (uint32_t)m->pps_n);
    put(&w, m->pps, m->pps_n);
    if (s->profile == 100 || s->profile == 110 || s->profile == 122 || s->profile == 144) {
        u8(&w, 0xfcu | s->chroma_format);
        u8(&w, 0xf8u | s->depth_luma);
        u8(&w, 0xf8u | s->depth_chroma);
        u8(&w, 0);
    }
    end(&w, avcc);
    end(&w, avc1);
    end(&w, stsd);
    static const char *const empty[] = { "stts", "stsc", "stco" };
    for (int i = 0; i < 3; i++) {
        size_t b = full(&w, empty[i], 0, 0);
        u32(&w, 0);
        end(&w, b);
        if (i == 1) {
            size_t stsz = full(&w, "stsz", 0, 0);
            u32(&w, 0); u32(&w, 0);
            end(&w, stsz);
        }
    }
    end(&w, stbl);
    end(&w, minf);
    end(&w, mdia);
    end(&w, trak);
    size_t mvex = box(&w, "mvex");
    size_t trex = full(&w, "trex", 0, 0);
    u32(&w, 1); u32(&w, 1); u32(&w, 0); u32(&w, 0); u32(&w, 0);
    end(&w, trex);
    end(&w, mvex);
    end(&w, moov);
    return w.bad ? 0 : w.n;
}

/* parameter sets (the init segment has them), access unit delimiters, end of sequence or stream, filler */
static int in_sample(int type) { return type != 7 && type != 8 && type != 9 && type != 10 && type != 11 && type != 12; }

size_t fmp4_fragment(fmp4_t *m, const uint8_t *au, size_t n, uint64_t pts_us, uint64_t hint_us, uint8_t *out, size_t cap,
                     int *key) {
    const uint8_t *nal;
    size_t at = 0, len, size = 0;
    int picture = 0;
    *key = 0;
    while (h264_next_nal(au, n, &at, &nal, &len)) {
        int t = nal[0] & 31;
        if (!in_sample(t)) continue;
        size += 4 + len;
        if (t == 1 || t == 5) picture = 1;
        if (t == 5) *key = 1;
    }
    if (!picture || size > UINT32_MAX - 8) return 0;
    uint64_t us = m->last_us && pts_us > m->last_us ? pts_us - m->last_us : hint_us;
    if (us < 1000) us = 1000;
    if (us > 1000000) us = 1000000;
    uint32_t duration = (uint32_t)((us * 9 + 50) / 100);   /* 90 kHz */
    bw_t w = { out, 0, cap, 0 };
    size_t moof = box(&w, "moof");
    size_t mfhd = full(&w, "mfhd", 0, 0);
    u32(&w, m->seq + 1);
    end(&w, mfhd);
    size_t traf = box(&w, "traf");
    size_t tfhd = full(&w, "tfhd", 0, 0x020000);   /* default-base-is-moof */
    u32(&w, 1);
    end(&w, tfhd);
    size_t tfdt = full(&w, "tfdt", 1, 0);
    u64(&w, m->dts);
    end(&w, tfdt);
    size_t trun = full(&w, "trun", 0, 0x000701);   /* data offset; duration, size and flags of each sample */
    u32(&w, 1);
    size_t offset = w.n;
    u32(&w, 0);
    u32(&w, duration);
    u32(&w, (uint32_t)size);
    u32(&w, *key ? 0x02000000u : 0x01010000u);     /* depends on no other / on others, not a sync sample */
    end(&w, trun);
    end(&w, traf);
    end(&w, moof);
    set32(&w, offset, (uint32_t)(w.n - moof + 8));
    u32(&w, (uint32_t)(8 + size));
    put(&w, "mdat", 4);
    for (at = 0; h264_next_nal(au, n, &at, &nal, &len);) {
        if (!in_sample(nal[0] & 31)) continue;
        u32(&w, (uint32_t)len);
        put(&w, nal, len);
    }
    if (w.bad) return 0;
    m->seq++;
    m->dts += duration;
    m->last_us = pts_us;
    return w.n;
}
