// SPDX-License-Identifier: AGPL-3.0-or-later
/* The browser player's transport: an HTTP request head, the WebSocket handshake (RFC 6455: SHA-1 and base64 of the
 * client's key) and WebSocket frames. Pure functions over buffers, so the host tests check them without a socket. */
#ifndef TG_SCREENCAST_WEB_H
#define TG_SCREENCAST_WEB_H

#include <stddef.h>
#include <stdint.h>

#include "tg_screencast_contract.h"

void web_sha1(const void *data, size_t n, uint8_t out[20]);
/* base64 of n bytes, NUL-terminated: its length, or 0 when it does not fit in cap */
size_t web_base64(const uint8_t *in, size_t n, char *out, size_t cap);
/* Sec-WebSocket-Accept for a Sec-WebSocket-Key (24 base64 characters): 0, or -1 for a key that is not one */
int web_ws_accept(const char *key, char out[29]);

typedef struct {
    char method[8];
    char path[128];                 /* without the query */
    char host[80], origin[96];
    char upgrade[64], connection[96];
    char ws_key[32], ws_version[8];
    size_t head;                    /* bytes of the head, its blank line included */
} web_req_t;
/* A request head at the start of buf: 1 complete (in *r), 0 not yet, -1 malformed or longer than TG_WEB_HEAD_MAX.
 * A header this does not keep is skipped; one it keeps that does not fit its field makes the request malformed. */
int web_parse_request(const char *buf, size_t n, web_req_t *r);
/* A comma-separated header value names token (case-insensitive), as Connection: keep-alive, Upgrade */
int web_has_token(const char *list, const char *token);
/* The request is for this listener as a browser on the network sees it: Host is ip (and :port), so a name that
 * resolves here (DNS rebinding) is not; Origin, when there is one, is http:// and that Host, so another site's
 * page cannot open the stream through a browser that is on the goggles' network. */
int web_same_origin(const web_req_t *r, const char *ip, int port);

enum { WS_CONT = 0, WS_TEXT = 1, WS_BINARY = 2, WS_CLOSE = 8, WS_PING = 9, WS_PONG = 10 };
/* A server frame's head (FIN set, not masked) for a payload of len bytes: its size, 2, 4 or 10 */
size_t web_ws_head(uint8_t out[10], int opcode, uint64_t len);
typedef struct {
    int fin, opcode;
    uint64_t len;
    size_t head;                    /* the payload starts here */
} web_ws_frame_t;
/* A client frame at the start of buf: 1 complete, its payload unmasked in place; 0 not yet; -1 not one a client may
 * send (not masked, reserved bits, a long or fragmented control frame, a payload over max) */
int web_ws_parse(uint8_t *buf, size_t n, size_t max, web_ws_frame_t *f);

#endif
