// SPDX-License-Identifier: AGPL-3.0-or-later
/* The radio RAM words the program writes through the hook (radio.c, CMD_W32_BATCH), and the values that may go
 * there: the hook writes nothing else, so a request can neither reach the transmitter nor the cores' code and
 * registers, whatever it says. One list for both sides: test/radio_writes_test.c checks every message radio.c builds
 * against it. All of it is the radio's RAM (Goggles 3, fw 01.00.1600), and a power cycle restores it.
 * Freestanding: the hook has no C library. */
#ifndef ANALOG_RADIO_WRITES_H
#define ANALOG_RADIO_WRITES_H
#include <stdint.h>

/* The O4 search's channels (radio_park): bandwidth code << 16 | channel, and for SCAN1_A channel << 16 | 1 */
#define RW_SCAN0_A       0x71286ab0u
#define RW_SCAN1_A       0x71286ab8u
#define RW_SCAN0_B       0x71286ac4u
#define RW_SCAN1_B       0x71286ac8u

/* The search's gain-control tables (radio.c, gain): two words each, of which only the gain bytes change:
 * the upper two of the first, the lowest of the second */
#define RW_GAIN_TABLES   5u
#define RW_GAIN_STEP     0x13cu
#define RW_GAIN(i)       (0x71277468u + RW_GAIN_STEP * (uint32_t)(i))

/* The receiver's DC correction by antenna and bandwidth: stock (quick estimate and slow tracking) or slow only */
#define RW_DC_WORDS      8u
#define RW_DC_STEP       0x1cu
#define RW_DC(i)         (0x7120ebd4u + RW_DC_STEP * (uint32_t)(i))
#define RW_DC_STOCK      0x01000100u
#define RW_DC_TRACK      0x00000100u

/* A branch of L1C's search, its stock instruction or the hold (hook.c), and the held search's state */
#define RW_SEARCH_WORD   0x7302a690u
#define RW_SEARCH_STOCK  0xe027e146u
#define RW_SEARCH_HOLD   0xe11ae11bu
#define RW_SEARCH_STATE  0x71248f40u

/* A 5 GHz channel the receiver may be tuned to (in 0.5 MHz above 4100 MHz): 5130.0 to 5249.0 and 5470.5 to 5969.5 MHz,
 * the analog FPV channels and the parking spot among them */
static inline int rw_valid_nf(uint32_t nf)
{
    return (nf >= 0x0810u && nf <= 0x0887u) || (nf >= 0x08ecu && nf <= 0x0adfu);
}

/* A gain table's first word (1), its second (2), or neither (0) */
static inline int rw_gain_word(uint32_t addr)
{
    const uint32_t off = addr - RW_GAIN(0), at = off % RW_GAIN_STEP;
    return off < RW_GAIN_TABLES * RW_GAIN_STEP && (at == 0u || at == 4u) ? 1 + (int)(at / 4u) : 0;
}

/* Whether the check needs the word's current value (a gain table's): the hook reads only these */
static inline int rw_needs_now(uint32_t addr)
{
    return rw_gain_word(addr) != 0;
}

/* 1 when value may be written to addr, whose word now holds `now` (read only where rw_needs_now) */
static inline int rw_allowed(uint32_t addr, uint32_t value, uint32_t now)
{
    const uint32_t hi = value >> 16, lo = value & 0xffffu, dc = addr - RW_DC(0);
    switch (addr) {
    case RW_SCAN0_A:
    case RW_SCAN0_B:
    case RW_SCAN1_B:      return (hi == 4u || hi == 5u) && rw_valid_nf(lo);
    case RW_SCAN1_A:      return lo == 1u && rw_valid_nf(hi);
    case RW_SEARCH_WORD:  return value == RW_SEARCH_STOCK || value == RW_SEARCH_HOLD;
    case RW_SEARCH_STATE: return value == 1u;
    default:              break;
    }
    switch (rw_gain_word(addr)) {
    case 1:  return lo == (now & 0xffffu);
    case 2:  return (value & ~0xffu) == (now & ~0xffu);
    default: break;
    }
    return dc < RW_DC_WORDS * RW_DC_STEP && dc % RW_DC_STEP == 0u && (value == RW_DC_STOCK || value == RW_DC_TRACK);
}

#endif
