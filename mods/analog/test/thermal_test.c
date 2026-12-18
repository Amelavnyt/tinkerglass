// SPDX-License-Identifier: AGPL-3.0-or-later
/* radio.log's goggles temperature: the hottest zone that reads, with its name (view/thermal.h) */
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>
#include "../view/thermal.h"

static int fails;
#define CHECK(c) do { if (!(c)) { fails++; printf("FAIL line %d: %s\n", __LINE__, #c); } } while (0)

static char g_dir[64];

static void zone(const char *name, const char *type, const char *temp) {
    char p[256];
    snprintf(p, sizeof p, "%s/%s", g_dir, name);
    mkdir(p, 0755);
    if (type) { snprintf(p, sizeof p, "%s/%s/type", g_dir, name); FILE *f = fopen(p, "w"); fputs(type, f); fclose(f); }
    if (temp) { snprintf(p, sizeof p, "%s/%s/temp", g_dir, name); FILE *f = fopen(p, "w"); fputs(temp, f); fclose(f); }
}

int main(void) {
    char type[32];
    snprintf(g_dir, sizeof g_dir, "/tmp/tg-thermal-XXXXXX");
    if (!mkdtemp(g_dir)) return 1;
    CHECK(thermal_hottest("/nonexistent/thermal", type, sizeof type) == THERMAL_NONE && !type[0]);
    CHECK(thermal_hottest(g_dir, type, sizeof type) == THERMAL_NONE);
    zone("thermal_zone0", "soc-thermal\n", "52100\n");
    zone("thermal_zone1", "battery\n", "31000\n");
    zone("thermal_zone10", "broken\n", "not a number\n");
    zone("thermal_zone2", "absurd\n", "250000\n");          /* no sensor here reads 250 C */
    zone("thermal_zone3", "off\n", NULL);                    /* no temp: not read */
    zone("cooling_device0", "fan\n", "99000\n");             /* not a zone */
    zone("thermal_zone", "no number\n", "98000\n");          /* not a zone either */
    CHECK(thermal_hottest(g_dir, type, sizeof type) == 52100 && !strcmp(type, "soc-thermal"));
    zone("thermal_zone4", "a-very-long-zone-type-name-indeed-and-more\n", "60500\n");
    CHECK(thermal_hottest(g_dir, type, 8) == 60500 && !strcmp(type, "a-very-"));   /* cut to the buffer */
    zone("thermal_zone5", NULL, "70000\n");
    CHECK(thermal_hottest(g_dir, type, sizeof type) == 70000 && !type[0]);         /* no type: an empty name */
    CHECK(thermal_hottest(g_dir, NULL, 0) == 70000);
    char cmd[128];
    snprintf(cmd, sizeof cmd, "rm -rf %s", g_dir);
    if (system(cmd) != 0) fails++;
    if (fails) printf("%d failed\n", fails);
    return fails != 0;
}
