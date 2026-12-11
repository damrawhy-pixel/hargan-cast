// SPDX-License-Identifier: AGPL-3.0-only
//
// hargan-ps-core: PlayStation cloud sidecar.
//
// Control: one JSON object per line on stdin, one per line on stdout. Secrets
// (the NPSSO) only ever travel over stdin, never argv. Logs go to stderr.
// Media:   loopback WebSocket, see media_server.h.

#include "controller_io.h"
#include "console.h"
#include "crash_dump.h"
#include "display.h"
#include "curl_http.h"
#include "dualsense.h"
#include "haptics.h"
#include "media_server.h"
#include "microphone.h"
#include "priority.h"
#include "wifi.h"
#include "qos.h"
#include "pinger.h"
#include "nat.h"
#include "remap.h"

#include <chiaki/cloudcatalog.h>
#include <chiaki/cloudsession.h>
#include <chiaki/common.h>
#include <chiaki/log.h>
#include <chiaki/opusdecoder.h>
#include <chiaki/session.h>
#include <chiaki/base64.h>
#include <chiaki/remote/holepunch.h>

#include <curl/curl.h>
#include <json-c/json_object.h>
#include <json-c/json_tokener.h>

#include <winsock2.h>
#include <windows.h>
#include <process.h>

#include <fcntl.h>
#include <io.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef enum { CODEC_FAMILY_H264, CODEC_FAMILY_H265 } CodecFamily;

typedef struct
{
	int id;
	char *service, *game, *npsso, *country, *lang, *game_lang, *owned_ent, *owned_platform;
	char *datacenter, *prior_datacenters;
	bool foreign, attr_passed, hevc;
	bool native_dualsense, triggers, vibration, ps_chord, bt_haptics;
	int resolution, bitrate, haptic_strength, packet_loss_max;
	char *button_map;
	bool swap_sticks, invert_y;
	// A DualSense Edge's back buttons: "left,right" standard button indexes, -1 for none.
	char *edge_back;
	// Remote Play to the user's own console.
	char *host, *regist_key, *rp_key;
	// Outside the home: PSN's token, the console's PSN id (hex) and the account id (base64).
	char *psn_token, *psn_uid, *account_id;
	bool ps5, hdr;
	int fps;
} StreamRequest;

typedef struct
{
	int id;
	char *npsso, *locale, *cache_dir;
	bool force;
} CatalogRequest;

static CRITICAL_SECTION out_lock;
static ChiakiLog core_log;

static ChiakiSession session;
static ChiakiOpusDecoder opus;
static volatile LONG stream_busy;
static volatile LONG session_live;
static volatile LONG stop_requested;
static volatile LONG key_frame_needed;

static CRITICAL_SECTION input_lock;
static ChiakiControllerState renderer_state, dualsense_state;
static float haptic_gain = 1.0f;
static bool haptic_motor_on;
// Haptics went to a Bluetooth controller as report 0x32 (experimental), not rumble.
static bool bt_haptics_used;
#define HAPTIC_HOLD_MS 500
static volatile ULONGLONG last_haptic_tick;
static bool triggers_enabled = true;
static int trigger_intensity_bits, rumble_intensity_bits;
// The user's settings, applied on top of what the game asks for.
static float user_haptic_gain = 1.0f;
static bool user_triggers = true, user_vibration = true;
static bool use_native_dualsense;
// Remote Play takes the player's microphone; cloud streams do not.
static volatile LONG remote_session;
// The user's controller layout, for the DualSense read here; the page applies it to the others.
static PadLayout pad_layout;
static HANDLE quit_event;

static uint32_t audio_channels = 2;
static uint32_t audio_rate = 48000;
static bool audio_format_sent;
static CodecFamily stream_codec;
static uint8_t *video_header;
static size_t video_header_size;

static void on_log(ChiakiLogLevel level, const char *msg, void *user)
{
	EnterCriticalSection(&out_lock);
	fprintf(stderr, "[%c] %s\n", chiaki_log_level_char(level), msg);
	fflush(stderr);
	LeaveCriticalSection(&out_lock);
}

static void emit(json_object *o)
{
	const char *s = json_object_to_json_string_ext(o, JSON_C_TO_STRING_PLAIN);
	EnterCriticalSection(&out_lock);
	fputs(s, stdout);
	fputc('\n', stdout);
	fflush(stdout);
	LeaveCriticalSection(&out_lock);
	json_object_put(o);
}

static void emit_event(const char *name, const char *key, const char *value)
{
	json_object *o = json_object_new_object();
	json_object_object_add(o, "ev", json_object_new_string(name));
	if(key)
		json_object_object_add(o, key, json_object_new_string(value ? value : ""));
	emit(o);
}

static void emit_reply_error(int id, const char *message)
{
	json_object *o = json_object_new_object();
	json_object_object_add(o, "id", json_object_new_int(id));
	json_object_object_add(o, "ok", json_object_new_boolean(0));
	json_object_object_add(o, "error", json_object_new_string(message ? message : "Bilinmeyen hata"));
	emit(o);
}

static char *dup_field(json_object *cmd, const char *key)
{
	json_object *v;
	if(json_object_object_get_ex(cmd, key, &v) && json_object_is_type(v, json_type_string))
		return strdup(json_object_get_string(v));
	return strdup("");
}

static int int_field(json_object *cmd, const char *key, int fallback)
{
	json_object *v;
	return json_object_object_get_ex(cmd, key, &v) ? json_object_get_int(v) : fallback;
}

static bool bool_field(json_object *cmd, const char *key)
{
	json_object *v;
	return json_object_object_get_ex(cmd, key, &v) && json_object_get_boolean(v);
}

// --- HTTP via the app ------------------------------------------------------
//
// Every service request goes through Chromium's network stack in the main
// process: some networks and CDNs reject or stall libcurl's TLS handshake while
// the browser passes. Blocking from the caller's point of view, like libcurl.

#define HTTP_SLOTS 32
#define HTTP_DEFAULT_TIMEOUT_MS 30000
#define HTTP_REPLY_GRACE_MS 5000

typedef struct
{
	bool used;
	HANDLE done;
	CCHttpResponse *response;
	ChiakiErrorCode err;
} HttpSlot;

static CRITICAL_SECTION http_lock;
static HttpSlot http_slots[HTTP_SLOTS];

static ChiakiErrorCode http_via_app(ChiakiLog *log, const CCHttpRequest *request, CCHttpResponse *response)
{
	int rid = -1;
	EnterCriticalSection(&http_lock);
	for(int i = 0; i < HTTP_SLOTS; i++)
	{
		if(!http_slots[i].used)
		{
			rid = i;
			http_slots[i].used = true;
			http_slots[i].response = response;
			http_slots[i].err = CHIAKI_ERR_NETWORK;
			break;
		}
	}
	LeaveCriticalSection(&http_lock);
	if(rid < 0)
		return CHIAKI_ERR_OVERFLOW;

	long timeout = request->timeout_ms > 0 ? request->timeout_ms : HTTP_DEFAULT_TIMEOUT_MS;

	json_object *o = json_object_new_object();
	json_object_object_add(o, "ev", json_object_new_string("http"));
	json_object_object_add(o, "rid", json_object_new_int(rid));
	json_object_object_add(o, "method", json_object_new_string(request->method ? request->method : "GET"));
	json_object_object_add(o, "url", json_object_new_string(request->url));
	json_object_object_add(o, "follow", json_object_new_boolean(request->follow_redirects));
	json_object_object_add(o, "timeout", json_object_new_int((int)timeout));
	json_object *headers = json_object_new_array();
	for(size_t i = 0; i < request->header_count; i++)
		json_object_array_add(headers, json_object_new_string(request->headers[i]));
	json_object_object_add(o, "headers", headers);
	if(request->body)
		json_object_object_add(o, "body", json_object_new_string_len(request->body,
			(int)(request->body_len ? request->body_len : strlen(request->body))));
	emit(o);

	ResetEvent(http_slots[rid].done);
	ChiakiErrorCode err = WaitForSingleObject(http_slots[rid].done, (DWORD)timeout + HTTP_REPLY_GRACE_MS) == WAIT_OBJECT_0
		? http_slots[rid].err : CHIAKI_ERR_NETWORK;

	EnterCriticalSection(&http_lock);
	http_slots[rid].used = false;
	http_slots[rid].response = NULL;
	LeaveCriticalSection(&http_lock);

	if(err != CHIAKI_ERR_SUCCESS && log)
		CHIAKI_LOGE(log, "HTTP failed: %s", request->url);
	return err;
}

static char *string_field(json_object *cmd, const char *key, size_t *size_out)
{
	json_object *v;
	if(!json_object_object_get_ex(cmd, key, &v) || !json_object_is_type(v, json_type_string))
		return NULL;
	size_t size = (size_t)json_object_get_string_len(v);
	char *copy = malloc(size + 1);
	if(!copy)
		return NULL;
	memcpy(copy, json_object_get_string(v), size);
	copy[size] = 0;
	if(size_out)
		*size_out = size;
	return copy;
}

static void handle_http_reply(json_object *cmd)
{
	int rid = int_field(cmd, "rid", -1);
	if(rid < 0 || rid >= HTTP_SLOTS)
		return;
	EnterCriticalSection(&http_lock);
	HttpSlot *slot = &http_slots[rid];
	if(slot->used && slot->response)
	{
		if(int_field(cmd, "status", 0) > 0)
		{
			CCHttpResponse *r = slot->response;
			r->status_code = int_field(cmd, "status", 0);
			r->data = string_field(cmd, "body", &r->size);
			r->headers = string_field(cmd, "headers", &r->headers_size);
			r->redirect_url = string_field(cmd, "redirect", NULL);
			slot->err = CHIAKI_ERR_SUCCESS;
		}
		SetEvent(slot->done);
	}
	LeaveCriticalSection(&http_lock);
}

// --- catalog ---------------------------------------------------------------

static unsigned __stdcall catalog_thread(void *arg)
{
	CatalogRequest *req = arg;
	ChiakiCloudCatalogConfig cfg = { 0 };
	cfg.npsso = req->npsso;
	cfg.locale = req->locale;
	cfg.cache_dir = req->cache_dir;
	cfg.force_refresh = req->force;

	ChiakiCloudCatalogResult res;
	memset(&res, 0, sizeof(res));
	chiaki_cloudcatalog_fetch_unified(&cfg, &res, &core_log);
	if(res.json)
	{
		// The payload is already JSON; splice it in rather than reparsing megabytes.
		EnterCriticalSection(&out_lock);
		fprintf(stdout, "{\"id\":%d,\"ok\":true,\"catalog\":%s}\n", req->id, res.json);
		fflush(stdout);
		LeaveCriticalSection(&out_lock);
	}
	else
		emit_reply_error(req->id, res.error_message ? res.error_message : chiaki_error_string(res.err));

	chiaki_cloudcatalog_result_fini(&res);
	SecureZeroMemory(req->npsso, strlen(req->npsso));
	free(req->npsso);
	free(req->locale);
	free(req->cache_dir);
	free(req);
	return 0;
}

// --- media callbacks -------------------------------------------------------

typedef struct
{
	bool has_params, has_key, has_slice;
} NalScan;

// Walks start codes up to the first slice; anything after it is coded data.
static NalScan scan_nals(const uint8_t *b, size_t n, CodecFamily codec)
{
	NalScan r = { false, false, false };
	for(size_t i = 0; i + 4 < n; i++)
	{
		if(b[i] || b[i + 1] || b[i + 2] != 1)
			continue;
		uint8_t h = b[i + 3];
		if(codec == CODEC_FAMILY_H264)
		{
			uint8_t t = h & 0x1f;
			if(t == 7 || t == 8)
				r.has_params = true;
			else if(t >= 1 && t <= 5)
			{
				r.has_slice = true;
				r.has_key = t == 5;
				return r;
			}
		}
		else
		{
			uint8_t t = (h >> 1) & 0x3f;
			if(t >= 32 && t <= 34)
				r.has_params = true;
			else if(t <= 21)
			{
				r.has_slice = true;
				r.has_key = t >= 16;
				return r;
			}
		}
		i += 3;
	}
	return r;
}

static bool on_video(uint8_t *buf, size_t size, int32_t frames_lost, bool recovered, void *user)
{
	priority_boost_thread();
	NalScan nal = scan_nals(buf, size, stream_codec);

	// The protocol library hands over parameter sets as a standalone sample. WebCodecs needs
	// them in-band on every key chunk of an annex-b stream, so keep them around.
	if(nal.has_params && !nal.has_slice)
	{
		uint8_t *copy = malloc(size);
		if(!copy)
			return true;
		memcpy(copy, buf, size);
		free(video_header);
		video_header = copy;
		video_header_size = size;
		return true;
	}

	// Returning false reports a corrupt frame, which makes the server send a key frame.
	if(!nal.has_key && InterlockedExchange(&key_frame_needed, 0))
		return false;

	uint8_t head[5] = { (uint8_t)(nal.has_key ? 1 : 0) };
	memcpy(head + 1, &frames_lost, 4);

	if(nal.has_key && !nal.has_params && video_header)
	{
		uint8_t *joined = malloc(video_header_size + size);
		if(!joined)
			return false;
		memcpy(joined, video_header, video_header_size);
		memcpy(joined + video_header_size, buf, size);
		bool ok = media_server_send(MEDIA_VIDEO, head, sizeof(head), joined, video_header_size + size);
		free(joined);
		return ok;
	}
	return media_server_send(MEDIA_VIDEO, head, sizeof(head), buf, size);
}

static void on_audio_settings(uint32_t channels, uint32_t rate, void *user)
{
	audio_channels = channels;
	audio_rate = rate;
	audio_format_sent = false;
}

static void on_audio_frame(int16_t *buf, size_t samples, void *user)
{
	priority_boost_thread();
	// Audio can start before the renderer's socket connects, so the format is
	// announced from here until it actually got queued for a client.
	if(!audio_format_sent)
	{
		uint32_t head[2] = { audio_rate, audio_channels };
		audio_format_sent = media_server_send(MEDIA_AUDIO_FORMAT, (const uint8_t *)head, sizeof(head), NULL, 0);
	}
	media_server_send(MEDIA_AUDIO_PCM, NULL, 0, (const uint8_t *)buf, samples * audio_channels * sizeof(int16_t));
}

// Keyboard or other gamepads from the renderer and a physical DualSense can be
// active together, so every update sends the union of both.
static void publish_controller_state(void)
{
	if(!InterlockedCompareExchange(&session_live, 0, 0))
		return;
	ChiakiControllerState merged;
	chiaki_controller_state_or(&merged, &dualsense_state, &renderer_state);
	chiaki_session_set_controller_state(&session, &merged);
}

// --- the controller's own news: what the game sent it, its battery, its extra buttons

// What reached the controller during a stream, reported every few seconds with its
// battery, so a stream's log says whether haptics and triggers were really in play.
#define PAD_STATS_MS 5000
static volatile LONG pad_haptics, pad_triggers, pad_rumbles, pad_lights;
static ULONGLONG pad_stats_at;
static bool mute_was_down;
// A DualSense Edge's back buttons: the standard button each presses, or -1.
static int edge_back[2] = { -1, -1 };

static void reset_pad_stats(void)
{
	InterlockedExchange(&pad_haptics, 0);
	InterlockedExchange(&pad_triggers, 0);
	InterlockedExchange(&pad_rumbles, 0);
	InterlockedExchange(&pad_lights, 0);
	pad_stats_at = 0;
	mute_was_down = false;
}

static void parse_edge_back(const char *text)
{
	edge_back[0] = edge_back[1] = -1;
	if(!text || !*text)
		return;
	char *end;
	long left = strtol(text, &end, 10);
	if(*end != ',')
		return;
	long right = strtol(end + 1, &end, 10);
	if(*end != '\0')
		return;
	edge_back[0] = left >= 0 && left < REMAP_BUTTONS ? (int)left : -1;
	edge_back[1] = right >= 0 && right < REMAP_BUTTONS ? (int)right : -1;
}

static void emit_pad_stats(const DsInput *raw)
{
	json_object *o = json_object_new_object();
	json_object_object_add(o, "ev", json_object_new_string("padStats"));
	json_object_object_add(o, "haptics", json_object_new_int((int)InterlockedCompareExchange(&pad_haptics, 0, 0)));
	json_object_object_add(o, "triggers", json_object_new_int((int)InterlockedCompareExchange(&pad_triggers, 0, 0)));
	json_object_object_add(o, "rumbles", json_object_new_int((int)InterlockedCompareExchange(&pad_rumbles, 0, 0)));
	json_object_object_add(o, "lights", json_object_new_int((int)InterlockedCompareExchange(&pad_lights, 0, 0)));
	json_object_object_add(o, "audioHaptics", json_object_new_boolean(haptics_active() || bt_haptics_used));
	if(raw->battery != DS_BATTERY_UNKNOWN)
		json_object_object_add(o, "battery", json_object_new_int(raw->battery));
	json_object_object_add(o, "charging", json_object_new_boolean(raw->charging));
	emit(o);
}

static void on_dualsense_state(const ChiakiControllerState *state, const DsInput *raw)
{
	EnterCriticalSection(&input_lock);
	dualsense_state = *state;
	remap_apply(&pad_layout, &dualsense_state);
	if(raw->buttons[2] & DS_BUTTON2_EDGE_BACK_LEFT)
		remap_press(&dualsense_state, edge_back[0]);
	if(raw->buttons[2] & DS_BUTTON2_EDGE_BACK_RIGHT)
		remap_press(&dualsense_state, edge_back[1]);
	publish_controller_state();
	LeaveCriticalSection(&input_lock);

	// The mute button means nothing to the console; the app mutes its microphone
	// and answers with the light (micLed).
	bool mute_down = (raw->buttons[2] & DS_BUTTON2_MUTE) != 0;
	if(mute_down && !mute_was_down)
		emit_event("padButton", "button", "mute");
	mute_was_down = mute_down;

	ULONGLONG now = GetTickCount64();
	if(InterlockedCompareExchange(&session_live, 0, 0) && now - pad_stats_at >= PAD_STATS_MS)
	{
		pad_stats_at = now;
		emit_pad_stats(raw);
	}
}

// --- Xbox games on a DualSense: trigger rumble as trigger vibration ---------

static bool xbox_triggers;

// The core holds the controller only for its triggers; input stays with the browser.
static void on_bridge_state(const ChiakiControllerState *state, const DsInput *raw) {}
static void on_bridge_link(const char *transport) {}

/**
 * A DualSense "vibration" trigger effect (0x26) over the whole travel at a
 * strength from 0 (off) to 255, or the "off" effect (0x05) for 0.
 */
static uint8_t trigger_vibration(int strength, uint8_t params[10])
{
	memset(params, 0, 10);
	if(strength <= 0)
		return 0x05;
	uint32_t level = (uint32_t)(strength > 255 ? 255 : strength) * 7 / 255;
	uint32_t zones = 0, amplitudes = 0;
	for(int i = 0; i < 10; i++)
	{
		zones |= 1u << i;
		amplitudes |= level << (3 * i);
	}
	params[0] = (uint8_t)zones;
	params[1] = (uint8_t)(zones >> 8);
	params[2] = (uint8_t)amplitudes;
	params[3] = (uint8_t)(amplitudes >> 8);
	params[4] = (uint8_t)(amplitudes >> 16);
	params[5] = (uint8_t)(amplitudes >> 24);
	params[8] = 40; // Hz
	return 0x26;
}

static void on_dualsense_link(const char *transport)
{
	json_object *o = json_object_new_object();
	json_object_object_add(o, "ev", json_object_new_string("dualsense"));
	if(transport)
		json_object_object_add(o, "transport", json_object_new_string(transport));
	emit(o);

	if(!transport)
	{
		EnterCriticalSection(&input_lock);
		chiaki_controller_state_set_idle(&dualsense_state);
		publish_controller_state();
		LeaveCriticalSection(&input_lock);
	}
}

static void on_input(const uint8_t *buf, size_t size, void *user)
{
	// Report 2: the decoder lost sync and needs a clean key frame.
	if(size == 1 && buf[0] == 2)
	{
		InterlockedExchange(&key_frame_needed, 1);
		return;
	}
	if(size > 1 && buf[0] == MIC_REPORT)
	{
		if(InterlockedCompareExchange(&session_live, 0, 0) && InterlockedCompareExchange(&remote_session, 0, 0))
			mic_frame(&session, buf + 1, size - 1);
		return;
	}
	ChiakiControllerState state;
	if(!controller_report_decode(buf, size, &state))
		return;
	EnterCriticalSection(&input_lock);
	renderer_state = state;
	publish_controller_state();
	LeaveCriticalSection(&input_lock);
}

static void on_haptics(uint8_t *buf, size_t size, void *user)
{
	const int16_t *samples = (const int16_t *)buf;
	size_t frames = size / (2 * sizeof(int16_t));
	float gain = haptic_gain * user_haptic_gain;
	if(gain <= 0.0f)
		return;

	if(haptics_active())
	{
		// Consoles keep this stream running through silence, so only real signal counts.
		if(haptics_to_motor(samples, frames, 1.0f))
		{
			last_haptic_tick = GetTickCount64();
			InterlockedIncrement(&pad_haptics);
		}
		haptics_push(samples, frames, gain);
		return;
	}

	// Bluetooth with the experimental haptics report: the real effect, not rumble.
	if(dualsense_push_bt_haptics(samples, frames, gain))
	{
		bt_haptics_used = true;
		if(haptics_to_motor(samples, frames, 1.0f))
		{
			last_haptic_tick = GetTickCount64();
			InterlockedIncrement(&pad_haptics);
		}
		if(haptic_motor_on)
			dualsense_set_rumble(0, 0);
		haptic_motor_on = false;
		return;
	}
	bt_haptics_used = false;

	// No audio path, as on Bluetooth: approximate the effect with the motors.
	uint8_t level = haptics_to_motor(samples, frames, gain);
	if(level)
		InterlockedIncrement(&pad_haptics);
	if(level || haptic_motor_on)
		dualsense_set_rumble(level, level);
	haptic_motor_on = level != 0;
}

static void apply_intensity(void)
{
	dualsense_set_intensity((uint8_t)(trigger_intensity_bits | rumble_intensity_bits));
}

static void on_event(ChiakiEvent *event, void *user)
{
	switch(event->type)
	{
		case CHIAKI_EVENT_CONNECTED:
			emit_event("connected", NULL, NULL);
			if(qos_attach((uintptr_t)session.stream_connection.takion.sock))
				CHIAKI_LOGI(&core_log, "stream socket marked as audio/video (qWAVE)");
			else
				CHIAKI_LOGI(&core_log, "qWAVE flow not available; stream packets keep normal priority");
			break;
		case CHIAKI_EVENT_RUMBLE:
		{
			InterlockedIncrement(&pad_rumbles);
			if(!user_vibration)
				break;
			// A rumble report makes the controller drop the haptics on its audio path,
			// so games that send both keep the haptics. Rumble-only games are unaffected.
			if(!(haptics_active() || bt_haptics_used) || GetTickCount64() - last_haptic_tick > HAPTIC_HOLD_MS)
				dualsense_set_rumble(event->rumble.left, event->rumble.right);
			// The renderer only rumbles pads the core does not own itself.
			uint8_t head[2] = { event->rumble.left, event->rumble.right };
			media_server_send(MEDIA_RUMBLE, head, sizeof(head), NULL, 0);
			break;
		}
		case CHIAKI_EVENT_TRIGGER_EFFECTS:
			InterlockedIncrement(&pad_triggers);
			if(triggers_enabled && user_triggers)
				dualsense_set_triggers(event->trigger_effects.type_left, event->trigger_effects.left,
					event->trigger_effects.type_right, event->trigger_effects.right);
			break;
		case CHIAKI_EVENT_LED_COLOR:
			InterlockedIncrement(&pad_lights);
			dualsense_set_led(event->led_state);
			break;
		case CHIAKI_EVENT_PLAYER_INDEX:
			dualsense_set_player(event->player_index);
			break;
		case CHIAKI_EVENT_MOTION_RESET:
			dualsense_reset_motion();
			break;
		case CHIAKI_EVENT_HAPTIC_INTENSITY:
			switch(event->intensity)
			{
				case Off: haptic_gain = 0.0f; rumble_intensity_bits = 0x0f; break;
				case Weak: haptic_gain = 0.33f; rumble_intensity_bits = 0x03; break;
				case Medium: haptic_gain = 0.5f; rumble_intensity_bits = 0x02; break;
				default: haptic_gain = 1.0f; rumble_intensity_bits = 0x00; break;
			}
			apply_intensity();
			break;
		case CHIAKI_EVENT_TRIGGER_INTENSITY:
			triggers_enabled = event->intensity != Off;
			switch(event->intensity)
			{
				case Off: trigger_intensity_bits = 0xf0; break;
				case Weak: trigger_intensity_bits = 0x90; break;
				case Medium: trigger_intensity_bits = 0x60; break;
				default: trigger_intensity_bits = 0x00; break;
			}
			apply_intensity();
			break;
		case CHIAKI_EVENT_QUIT:
		{
			json_object *o = json_object_new_object();
			json_object_object_add(o, "ev", json_object_new_string("quit"));
			json_object_object_add(o, "reason", json_object_new_string(chiaki_quit_reason_string(event->quit.reason)));
			json_object_object_add(o, "detail", json_object_new_string(event->quit.reason_str ? event->quit.reason_str : ""));
			json_object_object_add(o, "error", json_object_new_boolean(chiaki_quit_reason_is_error(event->quit.reason)));
			emit(o);
			SetEvent(quit_event);
			break;
		}
		default:
			break;
	}
}

// --- streaming -------------------------------------------------------------

static void on_progress(const char *stage, void *user)
{
	emit_event("progress", "stage", stage);
}

static bool is_cancelled(void *user)
{
	return InterlockedCompareExchange(&stop_requested, 0, 0) != 0;
}

static void free_request(StreamRequest *r)
{
	SecureZeroMemory(r->npsso, strlen(r->npsso));
	free(r->service); free(r->game); free(r->npsso); free(r->country); free(r->lang);
	free(r->game_lang); free(r->owned_ent); free(r->owned_platform);
	free(r->datacenter); free(r->prior_datacenters); free(r->button_map); free(r->edge_back);
	if(r->rp_key)
		SecureZeroMemory(r->rp_key, strlen(r->rp_key));
	free(r->host); free(r->regist_key); free(r->rp_key);
	if(r->psn_token)
		SecureZeroMemory(r->psn_token, strlen(r->psn_token));
	free(r->psn_token); free(r->psn_uid); free(r->account_id);
	free(r);
}

static void video_profile_for(ChiakiConnectVideoProfile *p, int resolution, int bitrate, bool hevc, bool hdr, int fps)
{
	memset(p, 0, sizeof(*p));
	switch(resolution)
	{
		case 360: p->width = 640; p->height = 360; break;
		case 540: p->width = 960; p->height = 540; break;
		case 720: p->width = 1280; p->height = 720; break;
		case 1440: p->width = 2560; p->height = 1440; break;
		case 2160: p->width = 3840; p->height = 2160; break;
		default: p->width = 1920; p->height = 1080; break;
	}
	p->bitrate = (unsigned int)bitrate;
	p->max_fps = fps == 30 ? 30 : 60;
	p->codec = hdr ? CHIAKI_CODEC_H265_HDR : hevc ? CHIAKI_CODEC_H265 : CHIAKI_CODEC_H264;
}

// Runs a connected session until it quits: the part cloud streams and Remote Play
// share. Answers the stream request through `reply` either way.
static void run_session(StreamRequest *req, ChiakiConnectInfo *info, json_object *reply, uint64_t rtt_us)
{
	ChiakiErrorCode err;
	stream_codec = req->hevc ? CODEC_FAMILY_H265 : CODEC_FAMILY_H264;
	free(video_header);
	video_header = NULL;
	video_header_size = 0;

	err = chiaki_session_init(&session, info, &core_log);
	if(err != CHIAKI_ERR_SUCCESS)
	{
		json_object_object_add(reply, "ok", json_object_new_boolean(0));
		json_object_object_add(reply, "error", json_object_new_string(chiaki_error_string(err)));
		emit(reply);
		return;
	}

	chiaki_session_set_ps_chord(&session, req->ps_chord, 0);

	chiaki_opus_decoder_init(&opus, &core_log);
	chiaki_opus_decoder_set_cb(&opus, on_audio_settings, on_audio_frame, NULL);
	ChiakiAudioSink sink;
	chiaki_opus_decoder_get_sink(&opus, &sink);
	chiaki_session_set_audio_sink(&session, &sink);
	ChiakiAudioSink haptics_sink = { 0 };
	haptics_sink.frame_cb = on_haptics;
	chiaki_session_set_haptics_sink(&session, &haptics_sink);
	chiaki_session_set_video_sample_cb(&session, on_video, NULL);
	chiaki_session_set_event_cb(&session, on_event, NULL);

	ResetEvent(quit_event);
	priority_stream_begin();
	err = chiaki_session_start(&session);
	if(err != CHIAKI_ERR_SUCCESS)
	{
		json_object_object_add(reply, "ok", json_object_new_boolean(0));
		json_object_object_add(reply, "error", json_object_new_string(chiaki_error_string(err)));
		emit(reply);
		priority_stream_end();
		chiaki_opus_decoder_fini(&opus);
		chiaki_session_fini(&session);
		return;
	}

	chiaki_controller_state_set_idle(&renderer_state);
	chiaki_controller_state_set_idle(&dualsense_state);
	haptic_gain = 1.0f;
	haptic_motor_on = false;
	triggers_enabled = true;
	trigger_intensity_bits = rumble_intensity_bits = 0;
	user_haptic_gain = (float)req->haptic_strength / 100.0f;
	user_triggers = req->triggers;
	user_vibration = req->vibration;
	use_native_dualsense = req->native_dualsense;
	EnterCriticalSection(&input_lock);
	remap_identity(&pad_layout);
	remap_parse(&pad_layout, req->button_map);
	parse_edge_back(req->edge_back);
	reset_pad_stats();
	bt_haptics_used = false;
	pad_layout.swap_sticks = req->swap_sticks;
	pad_layout.invert_y = req->invert_y;
	LeaveCriticalSection(&input_lock);
	InterlockedExchange(&session_live, 1);
	if(use_native_dualsense)
	{
		haptics_start();
		dualsense_start(on_dualsense_state, on_dualsense_link);
		dualsense_set_bt_haptics(req->bt_haptics);
	}

	json_object_object_add(reply, "ok", json_object_new_boolean(1));
	json_object_object_add(reply, "codec", json_object_new_string(req->hevc ? "h265" : "h264"));
	json_object_object_add(reply, "width", json_object_new_int((int)info->video_profile.width));
	json_object_object_add(reply, "height", json_object_new_int((int)info->video_profile.height));
	json_object_object_add(reply, "rttMs", json_object_new_int((int)(rtt_us / 1000)));
	emit(reply);

	WaitForSingleObject(quit_event, INFINITE);

	if(use_native_dualsense)
	{
		dualsense_stop();
		haptics_stop();
	}
	InterlockedExchange(&session_live, 0);
	mic_close();
	chiaki_session_stop(&session);
	chiaki_session_join(&session);
	qos_detach();
	priority_stream_end();
	chiaki_opus_decoder_fini(&opus);
	chiaki_session_fini(&session);
	media_server_send(MEDIA_RESET, NULL, 0, NULL, 0);
}

static unsigned __stdcall stream_thread(void *arg)
{
	StreamRequest *req = arg;
	bool pscloud = strcmp(req->service, "pscloud") == 0;

	ChiakiCloudProvisionConfig cfg;
	memset(&cfg, 0, sizeof(cfg));
	cfg.service_type = req->service;
	cfg.game_identifier = req->game;
	cfg.npsso = req->npsso;
	cfg.store_country = req->country;
	cfg.store_lang = req->lang;
	cfg.game_language = req->game_lang;
	cfg.owned_entitlement_id = req->owned_ent;
	cfg.owned_platform = req->owned_platform;
	cfg.catalog_is_foreign = req->foreign;
	cfg.skip_account_attr_check = req->attr_passed;
	cfg.forced_datacenter = req->datacenter;
	cfg.prior_datacenters_json = req->prior_datacenters;
	cfg.resolution = req->resolution;
	cfg.bitrate_kbps = req->bitrate;
	cfg.progress = on_progress;
	cfg.is_cancelled = is_cancelled;
	cfg.hdr = pscloud && req->hdr;

	ChiakiCloudProvisionResult res;
	ChiakiErrorCode err = chiaki_cloud_provision_session(&cfg, &res, &core_log);
	// Sony may not take HDR for this game or account; SDR is asked for once more.
	if(err != CHIAKI_ERR_SUCCESS && cfg.hdr && !is_cancelled(NULL))
	{
		CHIAKI_LOGW(&core_log, "cloud HDR refused (%s), trying SDR", res.error_message ? res.error_message : chiaki_error_string(err));
		chiaki_cloud_provision_result_fini(&res);
		cfg.hdr = false;
		err = chiaki_cloud_provision_session(&cfg, &res, &core_log);
	}

	json_object *reply = json_object_new_object();
	json_object_object_add(reply, "id", json_object_new_int(req->id));
	if(res.datacenter_pings)
		json_object_object_add(reply, "datacenters", json_object_new_string(res.datacenter_pings));

	if(err != CHIAKI_ERR_SUCCESS)
	{
		json_object_object_add(reply, "ok", json_object_new_boolean(0));
		json_object_object_add(reply, "error", json_object_new_string(res.error_message ? res.error_message : chiaki_error_string(err)));
		emit(reply);
		goto done;
	}

	ChiakiConnectInfo info;
	memset(&info, 0, sizeof(info));
	info.ps5 = pscloud;
	info.host = res.server_ip;
	video_profile_for(&info.video_profile, req->resolution, req->bitrate, req->hevc, false, 60);
	info.video_profile_auto_downgrade = true;
	info.enable_dualsense = true;
	info.packet_loss_max = (double)req->packet_loss_max / 100.0;
	info.service_type = pscloud ? CHIAKI_SERVICE_TYPE_PSCLOUD : CHIAKI_SERVICE_TYPE_PSNOW;
	info.cloud_launch_spec = res.launch_spec;
	info.cloud_handshake_key = res.handshake_key;
	info.cloud_session_id = res.session_id;
	info.cloud_port = (uint16_t)res.server_port;
	info.cloud_psn_wrapper_type = res.psn_wrapper_type;
	info.cloud_mtu_in = res.mtu_in;
	info.cloud_mtu_out = res.mtu_out;
	info.cloud_rtt_us = res.rtt_us;

	run_session(req, &info, reply, res.rtt_us);

done:
	chiaki_cloud_provision_result_fini(&res);
	free_request(req);
	InterlockedExchange(&stop_requested, 0);
	InterlockedExchange(&stream_busy, 0);
	return 0;
}

// --- Remote Play with the user's own console ---------------------------------

// The network's share of the delay, a round trip to the console, for the stream's statistics.
static void on_console_rtt(double ms)
{
	json_object *o = json_object_new_object();
	json_object_object_add(o, "ev", json_object_new_string("rtt"));
	json_object_object_add(o, "ms", json_object_new_double((double)(int)(ms * 10.0 + 0.5) / 10.0));
	emit(o);
}

static unsigned __stdcall remote_thread(void *arg)
{
	StreamRequest *req = arg;
	json_object *reply = json_object_new_object();
	json_object_object_add(reply, "id", json_object_new_int(req->id));

	ChiakiConnectInfo info;
	memset(&info, 0, sizeof(info));
	info.ps5 = req->ps5;
	info.host = req->host;
	info.service_type = CHIAKI_SERVICE_TYPE_REMOTE_PLAY;
	uint8_t regist_key[CHIAKI_SESSION_AUTH_SIZE];
	if(!console_hex_decode(req->regist_key, regist_key, sizeof(regist_key)) || !console_hex_decode(req->rp_key, info.morning, sizeof(info.morning)))
	{
		json_object_object_add(reply, "ok", json_object_new_boolean(0));
		json_object_object_add(reply, "error", json_object_new_string("CONSOLE_KEYS"));
		emit(reply);
		goto done;
	}
	memcpy(info.regist_key, regist_key, sizeof(info.regist_key));
	// HDR needs HEVC; the page only asks for it where the screen and decoder can show it.
	req->hevc = req->hevc || req->hdr;
	video_profile_for(&info.video_profile, req->resolution, req->bitrate, req->hevc, req->hdr, req->fps);
	info.video_profile_auto_downgrade = true;
	info.enable_dualsense = true;
	info.packet_loss_max = (double)req->packet_loss_max / 100.0;

	// Outside the home PSN brokers the connection: both sides open their NAT toward
	// each other, and the session then runs over that path.
	char ps_addr[64] = { 0 };
	if(req->psn_uid && *req->psn_uid)
	{
		uint8_t uid[32];
		size_t account_size = sizeof(info.psn_account_id);
		if(!console_hex_decode(req->psn_uid, uid, sizeof(uid)) || !req->account_id
			|| chiaki_base64_decode(req->account_id, strlen(req->account_id), info.psn_account_id, &account_size) != CHIAKI_ERR_SUCCESS)
		{
			json_object_object_add(reply, "ok", json_object_new_boolean(0));
			json_object_object_add(reply, "error", json_object_new_string("CONSOLE_PSN"));
			emit(reply);
			goto done;
		}
		emit_event("progress", "stage", "Connecting through PSN");
		ChiakiHolepunchSession hp = chiaki_holepunch_session_init(req->psn_token, &core_log);
		ChiakiErrorCode err = hp ? CHIAKI_ERR_SUCCESS : CHIAKI_ERR_UNKNOWN;
		if(err == CHIAKI_ERR_SUCCESS)
		{
			chiaki_holepunch_upnp_discover(hp);
			err = chiaki_holepunch_session_create(hp);
		}
		if(err == CHIAKI_ERR_SUCCESS)
			err = chiaki_holepunch_session_start(hp, uid, req->ps5 ? CHIAKI_HOLEPUNCH_CONSOLE_TYPE_PS5 : CHIAKI_HOLEPUNCH_CONSOLE_TYPE_PS4);
		if(err == CHIAKI_ERR_SUCCESS)
			err = chiaki_holepunch_session_punch_hole(hp, CHIAKI_HOLEPUNCH_PORT_TYPE_CTRL);
		if(err != CHIAKI_ERR_SUCCESS || is_cancelled(NULL))
		{
			char detail[256] = { 0 };
			if(hp)
			{
				chiaki_holepunch_session_get_last_error(hp, detail, sizeof(detail));
				chiaki_holepunch_session_fini(hp);
			}
			CHIAKI_LOGE(&core_log, "psn connect failed: %s %s", chiaki_error_string(err), detail);
			json_object_object_add(reply, "ok", json_object_new_boolean(0));
			json_object_object_add(reply, "error", json_object_new_string("CONSOLE_PSN"));
			emit(reply);
			goto done;
		}
		chiaki_get_ps_selected_addr(hp, ps_addr);
		info.host = ps_addr;
		// The session owns it from here and ends it with itself.
		info.holepunch_session = hp;
	}
	else
		emit_event("progress", "stage", "Connecting to console");
	InterlockedExchange(&remote_session, 1);
	// At home only: through PSN the address is the far end of a punched hole, which may not answer pings.
	if(!ps_addr[0])
		pinger_start(req->host, on_console_rtt);
	run_session(req, &info, reply, 0);
	pinger_stop();
	InterlockedExchange(&remote_session, 0);

done:
	SecureZeroMemory(regist_key, sizeof(regist_key));
	SecureZeroMemory(info.morning, sizeof(info.morning));
	free_request(req);
	InterlockedExchange(&stop_requested, 0);
	InterlockedExchange(&stream_busy, 0);
	return 0;
}

typedef struct
{
	int id;
	char *action, *host, *account, *regist_key;
	bool ps5;
	uint32_t pin;
} ConsoleRequest;

// Finding, linking and waking consoles each block for seconds, so each gets a thread.
static unsigned __stdcall console_thread(void *arg)
{
	ConsoleRequest *r = arg;
	json_object *reply = json_object_new_object();
	json_object_object_add(reply, "id", json_object_new_int(r->id));
	if(strcmp(r->action, "discover") == 0)
	{
		json_object_object_add(reply, "ok", json_object_new_boolean(1));
		json_object_object_add(reply, "consoles", console_discover(&core_log, r->host, 2500));
	}
	else if(strcmp(r->action, "register") == 0)
	{
		const char *error = NULL;
		json_object *linked = console_register(&core_log, r->host, r->ps5, r->account, r->pin, &error);
		json_object_object_add(reply, "ok", json_object_new_boolean(linked != NULL));
		if(linked)
			json_object_object_add(reply, "console", linked);
		else
			json_object_object_add(reply, "error", json_object_new_string(error && strcmp(error, "account") == 0 ? "CONSOLE_ACCOUNT" : "CONSOLE_REGIST"));
	}
	else if(strcmp(r->action, "psnDevices") == 0)
	{
		json_object *devices = console_psn_devices(&core_log, r->account);
		json_object_object_add(reply, "ok", json_object_new_boolean(devices != NULL));
		if(devices)
			json_object_object_add(reply, "devices", devices);
		else
			json_object_object_add(reply, "error", json_object_new_string("CONSOLE_PSN"));
	}
	else if(strcmp(r->action, "nat") == 0)
	{
		json_object_object_add(reply, "ok", json_object_new_boolean(1));
		json_object_object_add(reply, "report", nat_test());
	}
	else if(strcmp(r->action, "wake") == 0)
	{
		bool woke = console_wake(&core_log, r->host, r->regist_key, r->ps5);
		json_object_object_add(reply, "ok", json_object_new_boolean(woke));
		if(!woke)
			json_object_object_add(reply, "error", json_object_new_string("CONSOLE_WAKE"));
	}
	else
	{
		json_object_object_add(reply, "ok", json_object_new_boolean(0));
		json_object_object_add(reply, "error", json_object_new_string("CONSOLE_ACTION"));
	}
	emit(reply);
	if(r->account)
		SecureZeroMemory(r->account, strlen(r->account));
	free(r->action); free(r->host); free(r->account); free(r->regist_key);
	free(r);
	return 0;
}

// --- haptic test ------------------------------------------------------------

#define TEST_OPEN_MS 1500
#define TEST_PACKET_MS 30
#define TEST_PACKET_FRAMES (HAPTIC_INPUT_RATE * TEST_PACKET_MS / 1000)
#define TEST_PACKETS 30
#define TEST_TONE_HZ 170.0
#define TEST_LEVEL 24000.0

typedef struct
{
	int id;
	float gain;
} HapticTest;

// A short tone that crosses from the left grip to the right one.
static unsigned __stdcall haptic_test_thread(void *arg)
{
	HapticTest *req = arg;
	haptics_start();
	for(int waited = 0; waited < TEST_OPEN_MS && !haptics_active(); waited += 20)
		Sleep(20);

	bool played = haptics_active();
	if(played)
	{
		int16_t packet[TEST_PACKET_FRAMES * 2];
		const double step = 2.0 * 3.14159265358979 * TEST_TONE_HZ / HAPTIC_INPUT_RATE;
		size_t frame = 0;
		for(int i = 0; i < TEST_PACKETS; i++)
		{
			bool right = i >= TEST_PACKETS / 2;
			for(int j = 0; j < TEST_PACKET_FRAMES; j++, frame++)
			{
				int16_t level = (int16_t)(sin((double)frame * step) * TEST_LEVEL);
				packet[j * 2] = right ? 0 : level;
				packet[j * 2 + 1] = right ? level : 0;
			}
			haptics_push(packet, TEST_PACKET_FRAMES, req->gain);
			Sleep(TEST_PACKET_MS);
		}
		Sleep(TEST_PACKET_MS * 3);
	}
	haptics_stop();

	json_object *reply = json_object_new_object();
	json_object_object_add(reply, "id", json_object_new_int(req->id));
	json_object_object_add(reply, "ok", json_object_new_boolean(1));
	json_object_object_add(reply, "played", json_object_new_boolean(played));
	emit(reply);
	free(req);
	InterlockedExchange(&stream_busy, 0);
	return 0;
}

#ifdef HARGAN_DIAG
// Test build only: replays a capture through the same media path a live session
// uses. File format: repeated [u32 little-endian size][sample], first sample being
// the parameter sets alone, exactly as the protocol library delivers them.
typedef struct
{
	char *path;
	bool hevc;
	// A bad network, for tests: share of non-key frames lost (%) and extra delay (up to, ms).
	int loss, jitter;
} DiagRequest;

static unsigned __stdcall diag_thread(void *arg)
{
	DiagRequest *req = arg;
	FILE *f = fopen(req->path, "rb");
	stream_codec = req->hevc ? CODEC_FAMILY_H265 : CODEC_FAMILY_H264;
	free(video_header);
	video_header = NULL;

	on_audio_settings(2, 48000, NULL);
	int16_t pcm[960];
	for(int i = 0; i < 960; i += 2)
		pcm[i] = pcm[i + 1] = (int16_t)((i % 96) * 300);

	int sent = 0, dropped = 0, lost = 0;
	// Fixed seed: the same losses on every run.
	uint32_t random = 0x9e3779b9u;
	uint32_t size;
	while(f && fread(&size, 4, 1, f) == 1)
	{
		uint8_t *buf = malloc(size);
		if(fread(buf, 1, size, f) != size)
			break;
		random ^= random << 13; random ^= random >> 17; random ^= random << 5;
		bool key = scan_nals(buf, size, stream_codec).has_key;
		if(!key && req->loss > 0 && (int)(random % 100) < req->loss)
		{
			// Gone on the way: the next frame that arrives says how many went missing.
			lost++;
			free(buf);
			Sleep(16);
			continue;
		}
		if(on_video(buf, size, lost, false, NULL))
			sent++;
		else
			dropped++;
		lost = 0;
		free(buf);
		on_audio_frame(pcm, 480, NULL);
		Sleep(16 + (req->jitter > 0 ? (DWORD)((random >> 8) % (uint32_t)req->jitter) : 0));
	}
	if(f)
		fclose(f);
	uint8_t rumble_head[2] = { 200, 100 };
	media_server_send(MEDIA_RUMBLE, rumble_head, 2, NULL, 0);
	Sleep(200);
	json_object *o = json_object_new_object();
	json_object_object_add(o, "ev", json_object_new_string("diag"));
	json_object_object_add(o, "sent", json_object_new_int(sent));
	json_object_object_add(o, "dropped", json_object_new_int(dropped));
	emit(o);
	media_server_send(MEDIA_RESET, NULL, 0, NULL, 0);
	free(req->path);
	free(req);
	return 0;
}
#endif

// --- commands --------------------------------------------------------------

static void handle_command(const char *line)
{
	json_object *cmd = json_tokener_parse(line);
	if(!cmd)
		return;
	json_object *jname;
	const char *name = json_object_object_get_ex(cmd, "cmd", &jname) ? json_object_get_string(jname) : "";
	int id = int_field(cmd, "id", 0);

	if(strcmp(name, "httpReply") == 0)
		handle_http_reply(cmd);
	else if(strcmp(name, "catalog") == 0)
	{
		CatalogRequest *r = calloc(1, sizeof(*r));
		r->id = id;
		r->npsso = dup_field(cmd, "npsso");
		r->locale = dup_field(cmd, "locale");
		r->cache_dir = dup_field(cmd, "cacheDir");
		r->force = bool_field(cmd, "force");
		CloseHandle((HANDLE)_beginthreadex(NULL, 0, catalog_thread, r, 0, NULL));
	}
	else if(strcmp(name, "stream") == 0)
	{
		if(InterlockedCompareExchange(&stream_busy, 1, 0) != 0)
			emit_reply_error(id, "Zaten aktif bir oturum var");
		else
		{
			StreamRequest *r = calloc(1, sizeof(*r));
			r->id = id;
			r->service = dup_field(cmd, "service");
			r->game = dup_field(cmd, "game");
			r->npsso = dup_field(cmd, "npsso");
			r->country = dup_field(cmd, "country");
			r->lang = dup_field(cmd, "lang");
			r->game_lang = dup_field(cmd, "gameLang");
			r->owned_ent = dup_field(cmd, "ownedEntitlement");
			r->owned_platform = dup_field(cmd, "ownedPlatform");
			r->datacenter = dup_field(cmd, "datacenter");
			r->prior_datacenters = dup_field(cmd, "priorDatacenters");
			r->foreign = bool_field(cmd, "foreign");
			r->attr_passed = bool_field(cmd, "attrPassed");
			r->hevc = bool_field(cmd, "hevc");
			r->hdr = bool_field(cmd, "hdr");
			r->resolution = int_field(cmd, "resolution", 1080);
			r->bitrate = int_field(cmd, "bitrate", 20000);
			r->native_dualsense = bool_field(cmd, "nativeDualSense");
			r->haptic_strength = int_field(cmd, "hapticStrength", 100);
			r->triggers = bool_field(cmd, "triggers");
			r->vibration = bool_field(cmd, "vibration");
			r->ps_chord = bool_field(cmd, "psChord");
			r->packet_loss_max = int_field(cmd, "packetLossMax", 5);
			r->button_map = dup_field(cmd, "buttonMap");
			r->edge_back = dup_field(cmd, "edgeBack");
			r->bt_haptics = bool_field(cmd, "btHaptics");
			r->swap_sticks = bool_field(cmd, "swapSticks");
			r->invert_y = bool_field(cmd, "invertY");
			CloseHandle((HANDLE)_beginthreadex(NULL, 0, stream_thread, r, 0, NULL));
		}
	}
	else if(strcmp(name, "console") == 0)
	{
		ConsoleRequest *r = calloc(1, sizeof(*r));
		r->id = id;
		r->action = dup_field(cmd, "action");
		r->host = dup_field(cmd, "host");
		r->account = dup_field(cmd, "accountId");
		r->regist_key = dup_field(cmd, "registKey");
		r->ps5 = bool_field(cmd, "ps5");
		r->pin = (uint32_t)int_field(cmd, "pin", 0);
		CloseHandle((HANDLE)_beginthreadex(NULL, 0, console_thread, r, 0, NULL));
	}
	else if(strcmp(name, "remoteStream") == 0)
	{
		if(InterlockedCompareExchange(&stream_busy, 1, 0) != 0)
			emit_reply_error(id, "Zaten aktif bir oturum var");
		else
		{
			StreamRequest *r = calloc(1, sizeof(*r));
			r->id = id;
			// Unused by Remote Play, but every request owns real strings.
			r->service = strdup(""); r->game = strdup(""); r->npsso = strdup(""); r->country = strdup(""); r->lang = strdup("");
			r->game_lang = strdup(""); r->owned_ent = strdup(""); r->owned_platform = strdup(""); r->datacenter = strdup(""); r->prior_datacenters = strdup("");
			r->host = dup_field(cmd, "host");
			r->regist_key = dup_field(cmd, "registKey");
			r->rp_key = dup_field(cmd, "rpKey");
			r->psn_token = dup_field(cmd, "psnToken");
			r->psn_uid = dup_field(cmd, "psnUid");
			r->account_id = dup_field(cmd, "accountId");
			r->ps5 = bool_field(cmd, "ps5");
			r->hevc = bool_field(cmd, "hevc");
			r->hdr = bool_field(cmd, "hdr");
			r->fps = int_field(cmd, "fps", 60);
			r->resolution = int_field(cmd, "resolution", 1080);
			r->bitrate = int_field(cmd, "bitrate", 15000);
			r->native_dualsense = bool_field(cmd, "nativeDualSense");
			r->haptic_strength = int_field(cmd, "hapticStrength", 100);
			r->triggers = bool_field(cmd, "triggers");
			r->vibration = bool_field(cmd, "vibration");
			r->ps_chord = bool_field(cmd, "psChord");
			r->packet_loss_max = int_field(cmd, "packetLossMax", 5);
			r->button_map = dup_field(cmd, "buttonMap");
			r->edge_back = dup_field(cmd, "edgeBack");
			r->bt_haptics = bool_field(cmd, "btHaptics");
			r->swap_sticks = bool_field(cmd, "swapSticks");
			r->invert_y = bool_field(cmd, "invertY");
			CloseHandle((HANDLE)_beginthreadex(NULL, 0, remote_thread, r, 0, NULL));
		}
	}
	else if(strcmp(name, "speakerRoute") == 0)
	{
		json_object *reply = json_object_new_object();
		json_object_object_add(reply, "id", json_object_new_int(id));
		json_object_object_add(reply, "ok", json_object_new_boolean(1));
		json_object_object_add(reply, "routed", json_object_new_boolean(dualsense_route_speaker()));
		emit(reply);
	}
	else if(strcmp(name, "micLed") == 0)
	{
		// The page's microphone state, shown under the controller's mute button.
		dualsense_set_mic_led(bool_field(cmd, "on"));
		json_object *reply = json_object_new_object();
		json_object_object_add(reply, "id", json_object_new_int(id));
		json_object_object_add(reply, "ok", json_object_new_boolean(1));
		emit(reply);
	}
	else if(strcmp(name, "hapticTest") == 0)
	{
		if(InterlockedCompareExchange(&stream_busy, 1, 0) != 0)
			emit_reply_error(id, "Aktif bir oturum varken denenemez");
		else
		{
			HapticTest *r = calloc(1, sizeof(*r));
			r->id = id;
			r->gain = (float)int_field(cmd, "strength", 100) / 100.0f;
			CloseHandle((HANDLE)_beginthreadex(NULL, 0, haptic_test_thread, r, 0, NULL));
		}
	}
	else if(strcmp(name, "dsTriggers") == 0)
	{
		// Xbox games: their trigger rumble played as DualSense trigger vibration.
		// The core opens the controller just for this when no PlayStation stream has it.
		json_object *reply = json_object_new_object();
		json_object_object_add(reply, "id", json_object_new_int(id));
		json_object_object_add(reply, "ok", json_object_new_boolean(1));
		if(!InterlockedCompareExchange(&session_live, 0, 0))
		{
			bool on = bool_field(cmd, "on");
			if(on && !xbox_triggers)
			{
				dualsense_start(on_bridge_state, on_bridge_link);
				xbox_triggers = true;
			}
			uint8_t left[10], right[10];
			uint8_t left_mode = trigger_vibration(int_field(cmd, "left", 0), left);
			uint8_t right_mode = trigger_vibration(int_field(cmd, "right", 0), right);
			if(xbox_triggers)
				dualsense_set_triggers(left_mode, left, right_mode, right);
			if(!on && xbox_triggers)
			{
				dualsense_stop();
				xbox_triggers = false;
			}
		}
		emit(reply);
	}
	else if(strcmp(name, "wifi") == 0)
	{
		json_object *reply = json_object_new_object();
		json_object_object_add(reply, "id", json_object_new_int(id));
		json_object_object_add(reply, "ok", json_object_new_boolean(1));
		json_object_object_add(reply, "adapters", json_object_new_int(wifi_quiet(bool_field(cmd, "quiet"))));
		emit(reply);
	}
	else if(strcmp(name, "display") == 0)
	{
		// The app's window handle travels as a decimal string: JSON numbers lose 64-bit precision.
		json_object *reply = json_object_new_object();
		json_object_object_add(reply, "id", json_object_new_int(id));
		json_object *jaction;
		const char *action = json_object_object_get_ex(cmd, "action", &jaction) ? json_object_get_string(jaction) : "";
		if(strcmp(action, "match") == 0)
		{
			char *hwnd_text = dup_field(cmd, "hwnd");
			HWND hwnd = (HWND)(uintptr_t)_strtoui64(hwnd_text ? hwnd_text : "0", NULL, 10);
			free(hwnd_text);
			int from = 0, to = 0;
			int result = display_match(hwnd, int_field(cmd, "fps", 60), &from, &to);
			json_object_object_add(reply, "ok", json_object_new_boolean(result >= 0));
			json_object_object_add(reply, "changed", json_object_new_boolean(result == 1));
			json_object_object_add(reply, "from", json_object_new_int(from));
			json_object_object_add(reply, "to", json_object_new_int(to));
			if(result < 0)
				json_object_object_add(reply, "error", json_object_new_string("display"));
		}
		else
		{
			display_restore();
			json_object_object_add(reply, "ok", json_object_new_boolean(1));
		}
		emit(reply);
	}
#ifdef HARGAN_DIAG
	else if(strcmp(name, "diag") == 0)
	{
		DiagRequest *r = calloc(1, sizeof(*r));
		r->path = dup_field(cmd, "file");
		r->hevc = bool_field(cmd, "hevc");
		r->loss = int_field(cmd, "loss", 0);
		r->jitter = int_field(cmd, "jitter", 0);
		CloseHandle((HANDLE)_beginthreadex(NULL, 0, diag_thread, r, 0, NULL));
	}
#endif
	else if(strcmp(name, "stop") == 0)
	{
		InterlockedExchange(&stop_requested, 1);
		SetEvent(quit_event);
	}

	json_object_put(cmd);
}

int main(void)
{
	crash_dump_install();
	_setmode(_fileno(stdin), _O_BINARY);
	_setmode(_fileno(stdout), _O_BINARY);
	InitializeCriticalSection(&out_lock);
	InitializeCriticalSection(&input_lock);
	quit_event = CreateEvent(NULL, TRUE, FALSE, NULL);
	remap_identity(&pad_layout);

	chiaki_log_init(&core_log, CHIAKI_LOG_INFO | CHIAKI_LOG_WARNING | CHIAKI_LOG_ERROR, on_log, NULL);
	mic_init(&core_log);
	if(chiaki_lib_init() != CHIAKI_ERR_SUCCESS)
		return 1;
	curl_global_init(CURL_GLOBAL_DEFAULT);

	InitializeCriticalSection(&http_lock);
	for(int i = 0; i < HTTP_SLOTS; i++)
		http_slots[i].done = CreateEvent(NULL, FALSE, FALSE, NULL);
	cc_http_set_transport(http_via_app);

	uint16_t port = 0;
	char token[33];
	if(!media_server_start(&port, token, sizeof(token)))
		return 2;
	media_server_set_input_cb(on_input, NULL);

	json_object *hello = json_object_new_object();
	json_object_object_add(hello, "ev", json_object_new_string("hello"));
	json_object_object_add(hello, "port", json_object_new_int(port));
	json_object_object_add(hello, "token", json_object_new_string(token));
	emit(hello);

	// Replies can carry whole catalog pages, so the line buffer has to grow.
	size_t capacity = 64 * 1024, used = 0;
	char *line = malloc(capacity);
	int c;
	while((c = getchar()) != EOF)
	{
		if(c != '\n')
		{
			if(used + 1 >= capacity)
			{
				capacity *= 2;
				char *grown = realloc(line, capacity);
				if(!grown)
					return 3;
				line = grown;
			}
			line[used++] = (char)c;
			continue;
		}
		line[used] = 0;
		handle_command(line);
		used = 0;
	}

	// stdin closes when the app exits; end a running session properly, then follow it.
	display_restore();
	wifi_quiet(false);
	InterlockedExchange(&stop_requested, 1);
	SetEvent(quit_event);
	for(int waited = 0; waited < 2000 && InterlockedCompareExchange(&stream_busy, 0, 0); waited += 50)
		Sleep(50);
	return 0;
}
