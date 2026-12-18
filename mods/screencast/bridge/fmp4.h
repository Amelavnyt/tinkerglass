// SPDX-License-Identifier: AGPL-3.0-or-later
/* The liveview's H.264 access units as fragmented MP4 (ISO/IEC 14496-12 and -15), what a browser's Media Source
 * Extensions take: an init segment from the SPS and PPS, then a fragment per access unit, its NAL units length-
 * prefixed. Nothing is decoded or encoded. The stream has no B-frames (pic_order_cnt_type 2 on the goggles), so a
 * frame's decode and presentation times are one. */
#ifndef TG_SCREENCAST_FMP4_H
#define TG_SCREENCAST_FMP4_H

#include <stddef.h>
#include <stdint.h>

typedef struct {
    int width, height;
    uint8_t profile, compat, level;
    uint8_t chroma_format;          /* chroma_format_idc */
    uint8_t depth_luma, depth_chroma;   /* bit_depth_*_minus8 */
    uint8_t poc_type;
} h264_sps_t;

/* The next NAL unit of an Annex-B buffer from *at: 1 with nal and len (trailing zero bytes left out), 0 at the end */
int h264_next_nal(const uint8_t *buf, size_t n, size_t *at, const uint8_t **nal, size_t *len);
/* An SPS NAL unit, its header byte first: 0, or -1 when it is not one this reads (truncated after the frame cropping
 * is enough) */
int h264_parse_sps(const uint8_t *nal, size_t n, h264_sps_t *s);
/* "avc1.PPCCLL": profile, constraint flags and level, as MediaSource.isTypeSupported takes them */
void h264_codec(const h264_sps_t *s, char out[16]);

typedef struct {
    uint8_t sps[128], pps[128];
    size_t sps_n, pps_n;
    h264_sps_t info;
    uint32_t seq;                   /* the last fragment's sequence number */
    uint64_t dts;                   /* the next fragment's decode time, 90 kHz */
    uint64_t last_us;               /* when the previous access unit came, 0 before the first */
} fmp4_t;

/* The SPS and PPS of an access unit: 1 the first or other ones (an init segment is due), 0 none or the same, -1 an
 * SPS this cannot read or parameter sets too long */
int fmp4_params(fmp4_t *m, const uint8_t *au, size_t n);
/* ftyp and moov for the parameter sets in m: the size, 0 when cap is too small */
size_t fmp4_init(const fmp4_t *m, uint8_t *out, size_t cap);
/* moof and mdat for one access unit that came at pts_us: the size; 0 when cap is too small or it has no picture
 * (nothing is counted then). Its duration is the time since the one before, so the timeline has no gaps and
 * follows the encoder's clock; the first one's is hint_us. key: it is an IDR picture. */
size_t fmp4_fragment(fmp4_t *m, const uint8_t *au, size_t n, uint64_t pts_us, uint64_t hint_us, uint8_t *out, size_t cap,
                     int *key);

#endif
