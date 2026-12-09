#include "pinger.h"

#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <iphlpapi.h>
#include <icmpapi.h>
#include <process.h>

#define PING_INTERVAL_MS 1000
#define PING_TIMEOUT_MS 1000

static HANDLE thread;
static HANDLE stop_event;
static IPAddr target;
static void (*report)(double ms);

static unsigned __stdcall ping_loop(void *arg)
{
	HANDLE icmp = IcmpCreateFile();
	if(icmp == INVALID_HANDLE_VALUE)
		return 0;
	char payload[32] = "hargan-cast";
	// Room for the reply, its payload and an ICMP error, as the API asks.
	char reply[sizeof(ICMP_ECHO_REPLY) + sizeof(payload) + 8 + 32];
	LARGE_INTEGER frequency;
	QueryPerformanceFrequency(&frequency);
	do
	{
		// The API rounds to whole milliseconds; on a home network every answer is "0" or "1",
		// so the time is taken around the call instead.
		LARGE_INTEGER sent, answered;
		QueryPerformanceCounter(&sent);
		DWORD replies = IcmpSendEcho(icmp, target, payload, sizeof(payload), NULL, reply, sizeof(reply), PING_TIMEOUT_MS);
		QueryPerformanceCounter(&answered);
		if(replies > 0 && ((ICMP_ECHO_REPLY *)reply)->Status == IP_SUCCESS)
			report((double)(answered.QuadPart - sent.QuadPart) * 1000.0 / (double)frequency.QuadPart);
	}
	while(WaitForSingleObject(stop_event, PING_INTERVAL_MS) == WAIT_TIMEOUT);
	IcmpCloseHandle(icmp);
	return 0;
}

void pinger_start(const char *host, void (*on_rtt)(double ms))
{
	pinger_stop();
	struct in_addr address;
	if(!host || !on_rtt || inet_pton(AF_INET, host, &address) != 1)
		return;
	target = address.s_addr;
	report = on_rtt;
	stop_event = CreateEventW(NULL, TRUE, FALSE, NULL);
	if(!stop_event)
		return;
	thread = (HANDLE)_beginthreadex(NULL, 0, ping_loop, NULL, 0, NULL);
	if(!thread)
	{
		CloseHandle(stop_event);
		stop_event = NULL;
	}
}

void pinger_stop(void)
{
	if(!thread)
		return;
	SetEvent(stop_event);
	WaitForSingleObject(thread, INFINITE);
	CloseHandle(thread);
	CloseHandle(stop_event);
	thread = stop_event = NULL;
}
