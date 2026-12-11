// SPDX-License-Identifier: AGPL-3.0-only
//
// Owns a physical DualSense for the length of a stream: reads it straight from
// HID, so input never passes through the renderer, and drives its rumble,
// adaptive triggers and lights.

#ifndef HARGAN_DUALSENSE_H
#define HARGAN_DUALSENSE_H

#include "dualsense_report.h"

#include <chiaki/controller.h>

#include <stdbool.h>
#include <stdint.h>

// raw is the report the state came from, for what the state has no room for:
// the battery, the mute button and a DualSense Edge's extra buttons.
typedef void (*DualSenseStateCallback)(const ChiakiControllerState *state, const DsInput *raw);
// transport is "usb", "bluetooth", or NULL once the controller is gone.
typedef void (*DualSenseLinkCallback)(const char *transport);

void dualsense_start(DualSenseStateCallback state_cb, DualSenseLinkCallback link_cb);
void dualsense_stop(void);

void dualsense_set_rumble(uint8_t left, uint8_t right);
void dualsense_set_triggers(uint8_t left_mode, const uint8_t *left, uint8_t right_mode, const uint8_t *right);
void dualsense_set_led(const uint8_t *rgb);
void dualsense_set_player(uint8_t player_index);
void dualsense_set_intensity(uint8_t intensity);
// The light under the mute button, which says whether the microphone is muted.
void dualsense_set_mic_led(bool on);

// Bluetooth haptics (experimental): sends the stream's haptics to a Bluetooth
// controller as report 0x32 instead of rumble. Off until enabled for a stream.
void dualsense_set_bt_haptics(bool enabled);
// Queues 3 kHz stereo haptics; false when they cannot go this way (USB, off, or
// the controller refused them), so the caller rumbles instead.
bool dualsense_push_bt_haptics(const int16_t *stereo, size_t frames, float gain);
void dualsense_reset_motion(void);

// Sends the sound of a wired controller to its speaker, stream or no stream.
// False when no wired DualSense is connected.
bool dualsense_route_speaker(void);

// Translates a parsed report; exposed for tests.
void dualsense_fill_state(const DsInput *in, ChiakiControllerState *state);

#endif
