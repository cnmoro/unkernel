/* SPDX-License-Identifier: MIT
 * Copyright (C) 2026 cnmoro */
#include <sys/ioctl.h>
#include <sys/soundcard.h>
#include <fcntl.h>
#include <unistd.h>
#include <stdint.h>
#include <stdio.h>
#include <errno.h>
int main(void) {
    int fd = open("/dev/dsp", O_WRONLY), format = AFMT_S16_LE, channels = 2, rate = 48000;
    if (fd < 0 || ioctl(fd, SNDCTL_DSP_SETFMT, &format) || ioctl(fd, SNDCTL_DSP_CHANNELS, &channels) || ioctl(fd, SNDCTL_DSP_SPEED, &rate)) {perror("audio setup"); return 1;}
    if (format != AFMT_S16_LE || channels != 2 || rate != 48000) return 2;
    int16_t samples[960];
    for (unsigned i = 0; i < 480; i++) {samples[i * 2] = (i % 48 < 24) ? 8000 : -8000; samples[i * 2 + 1] = -samples[i * 2];}
    for (unsigned n = 0; n < 100; n++) {
        size_t written = 0;
        while (written < sizeof(samples)) {
            ssize_t count = write(fd, (char *)samples + written, sizeof(samples) - written);
            if (count < 0 && errno == EINTR) continue;
            if (count <= 0) {perror("audio write"); return 3;}
            written += count;
        }
    }
    if (ioctl(fd, SNDCTL_DSP_SYNC, 0)) {perror("audio drain"); return 4;}
    close(fd); puts("NATIVE_GUEST_AUDIO_PASS"); return 0;
}
