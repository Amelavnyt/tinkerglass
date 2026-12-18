// SPDX-License-Identifier: AGPL-3.0-or-later
/* The hook writes only what view/radio_writes.h allows (CMD_W32_BATCH): every message radio.c builds passes, in the
 * order the program sends them, against a radio RAM that holds what earlier ones wrote; what is not one of them is
 * refused. radio.c is included for its message builders; nothing here opens a device. */
#include "../view/radio.c"

static int fails;
#define CHECK(c, ...) do { if (!(c)) { fails++; printf("FAIL %s: ", #c); printf(__VA_ARGS__); puts(""); } } while (0)

/* the radio's RAM as the hook sees it: the words the program writes, stock until written */
#define WORDS 64
static struct { uint32_t addr, value; } g_ram[WORDS];
static unsigned g_n;

static uint32_t *ram(uint32_t addr) {
    for (unsigned i = 0; i < g_n; i++) if (g_ram[i].addr == addr) return &g_ram[i].value;
    if (g_n == WORDS) abort();
    g_ram[g_n].addr = addr;
    g_ram[g_n].value = 0xdeadbeefu;
    return &g_ram[g_n++].value;
}

static void stock(void) {
    g_n = 0;
    for (unsigned i = 0; i < GAIN_TABLES; i++) { *ram(GAIN[i].addr) = GAIN[i].a; *ram(GAIN[i].addr + 4) = GAIN[i].b; }
    for (unsigned i = 0; i < DC_WORDS; i++) *ram(DC[i]) = DC_STOCK | 1u;      /* before the search's second channel */
    *ram(SEARCH_WORD) = RW_SEARCH_HOLD;
    *ram(SEARCH_STATE) = 2u;
    *ram(RW_SCAN0_A) = SCAN_STOCK; *ram(RW_SCAN1_A) = 0x08560001u; *ram(RW_SCAN0_B) = SCAN_STOCK; *ram(RW_SCAN1_B) = 0x00050856u;
}

/* the hook's loop: every pair it is sent must be written */
static void send(const char *what, const uint32_t (*w)[2], uint32_t n) {
    for (uint32_t i = 0; i < n; i++) {
        const uint32_t a = w[i][0] & ~3u, v = w[i][1];
        const int ok = rw_allowed(a, v, rw_needs_now(a) ? *ram(a) : 0u);
        CHECK(ok, "%s: pair %u, 0x%08x = 0x%08x refused", what, i, a, v);
        if (ok) *ram(a) = v;
    }
}

int main(void) {
    gain_msg_t m;
    char what[64];
    stock();
    send("park", PARK_MSG.w, PARK_MSG.q.a[0]);
    CHECK(rw_valid_nf(PARK), "the parking channel is one the receiver may be tuned to");
    /* every gain, idle and gapless, up and down the range and back to the stock three */
    for (int pass = 0; pass < 2; pass++)
        for (int db = RADIO_GAIN_MIN; db <= RADIO_GAIN_MAX + 1; db++) {
            const int g = db > RADIO_GAIN_MAX ? RADIO_GAIN_NONE : pass ? RADIO_GAIN_MAX + RADIO_GAIN_MIN - db : db;
            gain_msg(&m, g);
            CHECK(m.q.a[0] == 2 * GAIN_TABLES + DC_WORDS + 1, "every word in one message");
            snprintf(what, sizeof what, "gain %d", g);
            send(what, (const uint32_t (*)[2])m.w, m.q.a[0]);
            m.w[m.q.a[0] - 1][0] = SEARCH_STATE;        /* as gain_set_gapless sends it */
            m.w[m.q.a[0] - 1][1] = 1u;
            snprintf(what, sizeof what, "gapless gain %d", g);
            send(what, (const uint32_t (*)[2])m.w, m.q.a[0]);
        }
    for (unsigned i = 0; i < GAIN_TABLES; i++)
        CHECK(*ram(GAIN[i].addr) == GAIN[i].a && *ram(GAIN[i].addr + 4) == GAIN[i].b, "table %u is stock again", i);

    /* refused: the transmitter, the cores' release registers, the hook's own code, anything unlisted */
    const uint32_t other[] = { 0x52080000u, 0x5209fffcu, 0x50013150u, 0x50013158u, 0x00000000u, 0x2000c000u, 0x7302f8a8u,
                               0x71286abcu, RW_DC(0) + 4u, RW_GAIN(0) + 8u, RW_GAIN(4) + 0x13cu, 0x71248f7cu };
    for (unsigned i = 0; i < sizeof other / sizeof *other; i++)
        CHECK(!rw_allowed(other[i], 0u, 0u) && !rw_allowed(other[i], 0x00040a00u, 0u) && !rw_needs_now(other[i]),
              "0x%08x is not the program's", other[i]);
    /* listed words, values the program never writes */
    CHECK(!rw_allowed(RW_GAIN(0), 0x0aec1901u, 0x0aec1900u), "a gain table's other bytes stay");
    CHECK(!rw_allowed(RW_GAIN(0) + 4, 0x07121e2du, 0x06121e2du), "a gain table's other bytes stay");
    CHECK(rw_allowed(RW_GAIN(0), 0xf6f61900u, 0x0aec1900u) && rw_allowed(RW_GAIN(0) + 4, 0x06121ef6u, 0x06121e2du), "its gains change");
    CHECK(!rw_allowed(RW_DC(3), 0xffffffffu, 0u) && !rw_allowed(RW_DC(3), 0x01000101u, 0u), "DC: stock or slow only");
    CHECK(!rw_allowed(RW_SEARCH_WORD, 0x46c046c0u, 0u) && !rw_allowed(RW_SEARCH_WORD, 0u, 0u), "the search branch: stock or hold only");
    CHECK(rw_allowed(RW_SEARCH_WORD, RW_SEARCH_HOLD, 0u), "the hold");
    CHECK(!rw_allowed(RW_SEARCH_STATE, 2u, 0u) && !rw_allowed(RW_SEARCH_STATE, 0u, 0u), "the search state: 1 only");
    CHECK(!rw_allowed(RW_SCAN0_A, 0x00040100u, 0u) && !rw_allowed(RW_SCAN0_A, 0x00070a00u, 0u) &&
          !rw_allowed(RW_SCAN1_A, 0x0a000002u, 0u) && !rw_allowed(RW_SCAN1_A, 0x01000001u, 0u),
          "a scan slot: a receive channel and a known bandwidth only");
    CHECK(rw_allowed(RW_SCAN0_A, SCAN_STOCK, 0u) && rw_allowed(RW_SCAN1_A, 0x08560001u, 0u) && rw_allowed(RW_SCAN1_B, 0x00050856u, 0u),
          "the stock channels");
    /* the current word is read for the gain tables alone */
    unsigned reads = 0;
    for (uint32_t a = 0x71200000u; a < 0x71300000u; a += 4) reads += (unsigned)rw_needs_now(a);
    CHECK(reads == 2 * GAIN_TABLES, "%u words read", reads);

    if (fails) printf("%d failed\n", fails);
    return fails != 0;
}
