// SPDX-License-Identifier: AGPL-3.0-or-later
/* The goggles' temperature for radio.log: the hottest of the kernel's thermal zones, with its name. Read on later.h's
 * thread (a sensor may answer over a bus), and only read: never DJI's temperature scripts, which write sensor registers
 * (AGENTS.md). The battery pack's comes from its own report (hud.c). */
#ifndef ANALOG_THERMAL_H
#define ANALOG_THERMAL_H
#include <dirent.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define THERMAL_DIR  "/sys/class/thermal"
#define THERMAL_NONE (-1000000)

/* The hottest zone under dir in millidegrees, its type in `type`; THERMAL_NONE when no zone reads (an off sensor's
 * error, or a value no sensor here can have) */
static int thermal_hottest(const char *dir, char *type, size_t n)
{
    DIR *d = opendir(dir);
    int best = THERMAL_NONE;
    if (n) type[0] = 0;
    if (!d) return best;
    for (struct dirent *e; (e = readdir(d)) != NULL;) {
        if (strncmp(e->d_name, "thermal_zone", 12) || !e->d_name[12]) continue;
        char p[512], v[32];
        snprintf(p, sizeof p, "%s/%s/temp", dir, e->d_name);
        FILE *f = fopen(p, "re");
        if (!f) continue;
        const int got = fgets(v, sizeof v, f) != NULL;
        fclose(f);
        char *end = v;
        const long mc = got ? strtol(v, &end, 10) : 0;
        if (!got || end == v || mc <= -40000 || mc >= 200000 || mc <= best) continue;
        best = (int)mc;
        if (!n) continue;
        type[0] = 0;
        snprintf(p, sizeof p, "%s/%s/type", dir, e->d_name);
        f = fopen(p, "re");
        if (f && fgets(type, (int)n, f)) type[strcspn(type, "\n")] = 0;
        if (f) fclose(f);
    }
    closedir(d);
    return best;
}

#endif
